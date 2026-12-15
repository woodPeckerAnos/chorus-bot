import { randomUUID } from "node:crypto";
import type {
  MemoryAnnotationView,
  MemoryRecallPayload,
  RecalledMemoryNode,
} from "@chorus-bot/contracts";
import { dotProduct, type LlmClient } from "@chorus-bot/llm";
import type { MemoryDatabase } from "./memory-db.js";
import { computeLiteralScore, verifyEvidenceAttribution } from "./text.js";

const RRF_K = 60;
const DEFAULT_EMBED_TIMEOUT_MS = 1_000;
const MIN_SEMANTIC_SCORE = 0.2;

export type MemoryEmbeddingClient = Pick<LlmClient, "embed" | "isEmbeddingConfigured">;

interface MemoryNodeRow {
  readonly node_id: string;
  readonly session_id: string;
  readonly content: string;
  readonly evidence_quote: string;
  readonly context_brief: string | null;
  readonly evidence_turn_ids_json: string;
  readonly embedding_model: string | null;
  readonly embedding_dim: number | null;
  readonly embedding_blob: Uint8Array | null;
  readonly created_seq: number;
  readonly event_time: string | null;
  readonly created_at: string;
}

interface AnnotationRow {
  readonly annotation_id: string;
  readonly session_id: string;
  readonly target_node_id: string;
  readonly note: string;
  readonly source_turn_id: string;
  readonly created_seq: number;
  readonly created_at: string;
}

export interface ArchiveNodeInput {
  readonly sessionId: string;
  readonly content: string;
  readonly evidenceQuote: string;
  readonly ownUtterance: string;
  readonly turnId: string;
  readonly createdSeq: number;
  readonly contextBrief?: string;
  readonly eventTime?: string;
  readonly corroboratesNodeId?: string;
  readonly nodeId?: string;
  readonly signal?: AbortSignal;
}

export type ArchiveNodeResult =
  | { readonly accepted: false; readonly reason: "empty_content" | "evidence_mismatch" }
  | { readonly accepted: true; readonly nodeId: string; readonly corroborated: boolean };

export interface RecallMemoryInput {
  readonly sessionId: string;
  readonly query: string;
  readonly topK?: number;
  readonly maxCreatedSeq?: number;
  readonly signal?: AbortSignal;
}

export interface MemoryColdStoreOptions {
  readonly embedClient?: MemoryEmbeddingClient;
  readonly embedTimeoutMs?: number;
  readonly now?: () => Date;
  readonly onEmbeddingError?: (error: unknown) => void;
}

function parseTurnIds(json: string): string[] {
  try {
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

function float32ToBlob(vector: Float32Array): Uint8Array {
  // 拷贝紧凑字节切片，避免共享底层 ArrayBuffer 偏移污染 SQLite BLOB。
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength).slice();
}

function blobToFloat32(blob: Uint8Array | null, expectedDim: number | null): Float32Array | null {
  if (blob === null || expectedDim === null || expectedDim <= 0) return null;
  if (blob.byteLength !== expectedDim * Float32Array.BYTES_PER_ELEMENT) return null;
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}

function toAnnotationView(row: AnnotationRow): MemoryAnnotationView {
  return Object.freeze({
    annotationId: row.annotation_id,
    note: row.note,
    sourceTurnId: row.source_turn_id,
    createdSeq: Number(row.created_seq),
    createdAt: row.created_at,
  });
}

/**
 * Substrate 无先验不可变冷库底座。
 *
 * 核心不变量：
 * 1. 所有在线 Embedding 请求均在 SQLite 事务之外执行，失败/超时自动降级，绝不锁库；
 * 2. 节点记录 `embedding_model` 与 `embedding_dim`，检索仅比对同模型同维度向量；
 * 3. `recall()` 严格只读（反回音室）：绝不修改 `evidence_turn_ids_json` 或增加节点权重；
 * 4. 演进/澄清全部通过 `memory_annotations` 追加自由备注，原节点 `content` 永不篡改。
 */
export class MemoryColdStore {
  readonly #db: MemoryDatabase;
  readonly #embedClient: MemoryEmbeddingClient | undefined;
  readonly #embedTimeoutMs: number;
  readonly #now: () => Date;
  readonly #onEmbeddingError: ((error: unknown) => void) | undefined;

  public constructor(db: MemoryDatabase, options: MemoryColdStoreOptions = {}) {
    this.#db = db;
    this.#embedClient = options.embedClient;
    this.#embedTimeoutMs = options.embedTimeoutMs ?? DEFAULT_EMBED_TIMEOUT_MS;
    this.#now = options.now ?? (() => new Date());
    this.#onEmbeddingError = options.onEmbeddingError;
  }

  /**
   * 归档新节点或为已有节点去重追加新证据 turnId。
   * 归属校验（evidenceQuote 源自 ownUtterance）位于一切写盘与向量化之前。
   */
  public async archiveNode(input: ArchiveNodeInput): Promise<ArchiveNodeResult> {
    const content = input.content.trim();
    if (content.length === 0) {
      return { accepted: false, reason: "empty_content" };
    }
    if (!verifyEvidenceAttribution(input.evidenceQuote, input.ownUtterance)) {
      return { accepted: false, reason: "evidence_mismatch" };
    }

    // 若指向已有节点，仅做证据去重追加（不覆写原节点内容，也不需要重新计算向量）。
    if (input.corroboratesNodeId !== undefined && input.corroboratesNodeId.trim().length > 0) {
      const targetId = input.corroboratesNodeId.trim();
      const updated = this.#db.transaction(() => {
        const existing = this.#db.prepare(`
          SELECT evidence_turn_ids_json
          FROM memory_nodes
          WHERE node_id = ? AND session_id = ?
        `).get(targetId, input.sessionId) as { evidence_turn_ids_json?: string } | undefined;
        if (existing?.evidence_turn_ids_json === undefined) return false;

        const turnIds = new Set(parseTurnIds(existing.evidence_turn_ids_json));
        turnIds.add(input.turnId);
        this.#db.prepare(`
          UPDATE memory_nodes
          SET evidence_turn_ids_json = ?
          WHERE node_id = ? AND session_id = ?
        `).run(JSON.stringify([...turnIds]), targetId, input.sessionId);
        return true;
      });
      if (updated) {
        return { accepted: true, nodeId: targetId, corroborated: true };
      }
    }

    // 关键边界：在线 Embedding 请求必须在 SQLite 事务之外执行。
    const embedInput = [content, input.contextBrief?.trim() ?? "", input.evidenceQuote.trim()]
      .filter((part) => part.length > 0)
      .join("\n");
    const embedded = await this.#tryEmbed(embedInput, input.signal);

    const nodeId = input.nodeId?.trim() || `node_${randomUUID()}`;
    const createdAt = this.#now().toISOString();

    this.#db.transaction(() => {
      this.#db.prepare(`
        INSERT INTO memory_nodes (
          node_id, session_id, content, evidence_quote, context_brief,
          evidence_turn_ids_json, embedding_model, embedding_dim, embedding_blob,
          created_seq, event_time, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        nodeId,
        input.sessionId,
        content,
        input.evidenceQuote.trim(),
        input.contextBrief?.trim() || null,
        JSON.stringify([input.turnId]),
        embedded?.model ?? null,
        embedded?.dimensions ?? null,
        embedded !== null ? float32ToBlob(embedded.vector) : null,
        input.createdSeq,
        input.eventTime?.trim() || null,
        createdAt,
      );
    });

    return { accepted: true, nodeId, corroborated: false };
  }

  /** 为既有冷库节点追加非破坏性自由备注，原节点 content 保持零篡改。 */
  public addAnnotation(input: {
    readonly sessionId: string;
    readonly targetNodeId: string;
    readonly note: string;
    readonly sourceTurnId: string;
    readonly createdSeq: number;
    readonly annotationId?: string;
  }): MemoryAnnotationView | null {
    const note = input.note.trim();
    if (note.length === 0) return null;

    const annotationId = input.annotationId?.trim() || `ann_${randomUUID()}`;
    const createdAt = this.#now().toISOString();

    return this.#db.transaction(() => {
      const exists = this.#db.prepare(`
        SELECT 1 AS found FROM memory_nodes WHERE node_id = ? AND session_id = ?
      `).get(input.targetNodeId, input.sessionId) as { found?: number } | undefined;
      if (exists?.found !== 1) return null;

      this.#db.prepare(`
        INSERT INTO memory_annotations (
          annotation_id, session_id, target_node_id, note, source_turn_id, created_seq, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        annotationId,
        input.sessionId,
        input.targetNodeId,
        note,
        input.sourceTurnId,
        input.createdSeq,
        createdAt,
      );

      return Object.freeze({
        annotationId,
        note,
        sourceTurnId: input.sourceTurnId,
        createdSeq: input.createdSeq,
        createdAt,
      });
    });
  }

  /** 按 nodeId 列表批量读取节点及其全部按序备注（只读）。 */
  public getNodesByIds(
    sessionId: string,
    nodeIds: readonly string[],
  ): readonly RecalledMemoryNode[] {
    if (nodeIds.length === 0) return [];
    const results: RecalledMemoryNode[] = [];
    for (const nodeId of nodeIds) {
      const row = this.#db.prepare(`
        SELECT node_id, session_id, content, evidence_quote, context_brief,
               evidence_turn_ids_json, embedding_model, embedding_dim, embedding_blob,
               created_seq, event_time, created_at
        FROM memory_nodes
        WHERE session_id = ? AND node_id = ?
      `).get(sessionId, nodeId) as unknown as MemoryNodeRow | undefined;
      if (row === undefined) continue;
      const annotations = this.#listAnnotations(row.node_id);
      results.push(this.#toRecalledNode(row, annotations, 1));
    }
    return Object.freeze(results);
  }

  /**
   * 显式冷库检索（严格只读，绝不更新 evidence_turn_ids_json 或任何权重）。
   *
   * - 在线模式（hybrid_online）：同模型同维度点积语义排序 + 零依赖字面排序，经 RRF (1/(60+rank)) 融合；
   * - 降级模式（literal_fallback）：Embedding 未配置、超时或网络失败时自动平滑走零依赖字面排序。
   */
  public async recall(input: RecallMemoryInput): Promise<MemoryRecallPayload> {
    const query = input.query.trim();
    const topK = Math.max(1, Math.min(20, Math.floor(input.topK ?? 3)));
    if (query.length === 0 || input.sessionId.trim().length === 0) {
      return Object.freeze({ query, mode: "literal_fallback", nodes: [] });
    }

    // 在线 Embedding 请求始终发生在读取数据库之前，且完全在事务之外。
    const queryEmbedded = await this.#tryEmbed(query, input.signal);
    const mode: MemoryRecallPayload["mode"] = queryEmbedded !== null
      ? "hybrid_online"
      : "literal_fallback";

    const rows = input.maxCreatedSeq === undefined
      ? (this.#db.prepare(`
          SELECT node_id, session_id, content, evidence_quote, context_brief,
                 evidence_turn_ids_json, embedding_model, embedding_dim, embedding_blob,
                 created_seq, event_time, created_at
          FROM memory_nodes
          WHERE session_id = ?
          ORDER BY created_seq DESC
        `).all(input.sessionId) as unknown as readonly MemoryNodeRow[])
      : (this.#db.prepare(`
          SELECT node_id, session_id, content, evidence_quote, context_brief,
                 evidence_turn_ids_json, embedding_model, embedding_dim, embedding_blob,
                 created_seq, event_time, created_at
          FROM memory_nodes
          WHERE session_id = ? AND created_seq <= ?
          ORDER BY created_seq DESC
        `).all(input.sessionId, input.maxCreatedSeq) as unknown as readonly MemoryNodeRow[]);

    if (rows.length === 0) {
      return Object.freeze({ query, mode, nodes: [] });
    }

    const candidates = rows.map((row) => {
      const annotations = this.#listAnnotations(row.node_id);
      const searchableText = [
        row.content,
        row.evidence_quote,
        row.context_brief ?? "",
        ...annotations.map((ann) => ann.note),
      ].join("\n");
      const literalScore = computeLiteralScore(query, searchableText);

      let semanticScore: number | null = null;
      if (
        queryEmbedded !== null
        && row.embedding_model === queryEmbedded.model
        && row.embedding_dim === queryEmbedded.dimensions
      ) {
        const nodeVector = blobToFloat32(row.embedding_blob, row.embedding_dim);
        if (nodeVector !== null) {
          semanticScore = dotProduct(queryEmbedded.vector, nodeVector);
        }
      }

      return { row, annotations, literalScore, semanticScore };
    });

    if (mode === "literal_fallback") {
      const matched = candidates
        .filter((item) => item.literalScore > 0)
        .sort((left, right) =>
          right.literalScore - left.literalScore
          || Number(right.row.created_seq) - Number(left.row.created_seq),
        )
        .slice(0, topK)
        .map((item) => this.#toRecalledNode(item.row, item.annotations, item.literalScore));
      return Object.freeze({ query, mode, nodes: Object.freeze(matched) });
    }

    // hybrid_online：分别按语义分与字面分排名，再通过 RRF 1/(60 + rank) 融合。
    const semanticRanked = candidates
      .filter((item) => item.semanticScore !== null && item.semanticScore >= MIN_SEMANTIC_SCORE)
      .sort((left, right) => (right.semanticScore ?? 0) - (left.semanticScore ?? 0));
    const semanticRanks = new Map<string, number>();
    semanticRanked.forEach((item, index) => {
      semanticRanks.set(item.row.node_id, index + 1);
    });

    const literalRanked = candidates
      .filter((item) => item.literalScore > 0)
      .sort((left, right) => right.literalScore - left.literalScore);
    const literalRanks = new Map<string, number>();
    literalRanked.forEach((item, index) => {
      literalRanks.set(item.row.node_id, index + 1);
    });

    const fused = candidates
      .map((item) => {
        const sRank = semanticRanks.get(item.row.node_id);
        const lRank = literalRanks.get(item.row.node_id);
        const rrf = (sRank === undefined ? 0 : 1 / (RRF_K + sRank))
          + (lRank === undefined ? 0 : 1 / (RRF_K + lRank));
        return { ...item, rrf };
      })
      .filter((item) => item.rrf > 0)
      .sort((left, right) =>
        right.rrf - left.rrf
        || (right.semanticScore ?? -1) - (left.semanticScore ?? -1)
        || Number(right.row.created_seq) - Number(left.row.created_seq),
      )
      .slice(0, topK)
      .map((item) => this.#toRecalledNode(item.row, item.annotations, item.rrf));

    return Object.freeze({ query, mode, nodes: Object.freeze(fused) });
  }

  #listAnnotations(nodeId: string): readonly MemoryAnnotationView[] {
    const rows = this.#db.prepare(`
      SELECT annotation_id, session_id, target_node_id, note, source_turn_id, created_seq, created_at
      FROM memory_annotations
      WHERE target_node_id = ?
      ORDER BY created_seq ASC, rowid ASC
    `).all(nodeId) as unknown as readonly AnnotationRow[];
    return Object.freeze(rows.map(toAnnotationView));
  }

  #toRecalledNode(
    row: MemoryNodeRow,
    annotations: readonly MemoryAnnotationView[],
    score: number,
  ): RecalledMemoryNode {
    const turnIds = parseTurnIds(row.evidence_turn_ids_json);
    return Object.freeze({
      nodeId: row.node_id,
      content: row.content,
      evidenceQuote: row.evidence_quote,
      ...(row.context_brief !== null ? { contextBrief: row.context_brief } : {}),
      evidenceCount: turnIds.length,
      ...(row.event_time !== null ? { eventTime: row.event_time } : {}),
      createdSeq: Number(row.created_seq),
      score: Math.round(score * 100_000) / 100_000,
      annotations,
    });
  }

  async #tryEmbed(
    text: string,
    signal: AbortSignal | undefined,
  ): Promise<{ readonly vector: Float32Array; readonly model: string; readonly dimensions: number } | null> {
    if (
      this.#embedClient === undefined
      || this.#embedClient.embed === undefined
      || !(this.#embedClient.isEmbeddingConfigured?.() ?? false)
    ) {
      return null;
    }
    if (signal?.aborted === true) {
      return null;
    }
    try {
      const response = await this.#embedClient.embed({
        profile: "memory_embed",
        input: text,
        timeoutMs: this.#embedTimeoutMs,
        ...(signal !== undefined ? { signal } : {}),
      });
      const vector = response.embeddings[0];
      if (vector === undefined || response.dimensions <= 0) {
        return null;
      }
      return {
        vector,
        model: response.model,
        dimensions: response.dimensions,
      };
    } catch (error) {
      try {
        this.#onEmbeddingError?.(error);
      } catch {
        // 观测回调异常不能阻断平滑降级。
      }
      return null;
    }
  }
}
