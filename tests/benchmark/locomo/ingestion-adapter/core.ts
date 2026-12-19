import { createHash } from "node:crypto";
import path from "node:path";
import type { LlmClient } from "@chorus-bot/llm";
import { estimateCanvasTokens, type MemoryDatabase } from "@chorus-bot/plugin-memory";
import type { CostLedger } from "../cost-ledger.js";
import type {
  ConsolidateMode,
  LocomoConversationSample,
  LocomoSession,
  LocomoTurn,
} from "../types.js";

/** 默认每个冷库连续小窗包含的轮次数；尾部不足 MIN_TAIL_WINDOW_TURNS 轮并入前窗。 */
export const DEFAULT_COLD_WINDOW_SIZE = 6;
export const MIN_TAIL_WINDOW_TURNS = 2;
export const DEFAULT_EMBED_BATCH_SIZE = 16;

/** V2.2 `--consolidate epoch_fork` 默认物理分块阈值：每 Epoch 至多 6000 估算 Token 或 5 个 Session。 */
export const DEFAULT_EPOCH_FORK_MAX_TOKENS = 6_000;
export const DEFAULT_EPOCH_FORK_MAX_SESSIONS = 5;

export const LOCOMO_EPOCH_FORK_STATIC_PERSONA = [
  "You are the shared talker and working-memory consolidator for Chorus Bot.",
  "Always preserve exact names, dates, places, numbers, and chronological updates grounded strictly in the verbatim conversation history.",
  "Never fabricate details not present in the conversation.",
].join("\n\n");

/**
 * 将按时间升序排列的 LoCoMo Session 连续归并成若干 Epoch（纯物理阈值：Token 上限或 Session 数上限，加末次边界）。
 * 每个 Epoch 至少包含 1 个 Session，保证完整原文零截断。
 */
export function groupSessionsIntoEpochs(
  sessions: readonly LocomoSession[],
  options?: {
    readonly maxTokens?: number;
    readonly maxSessions?: number;
  },
): readonly (readonly LocomoSession[])[] {
  const maxTokens = Math.max(500, Math.floor(options?.maxTokens ?? DEFAULT_EPOCH_FORK_MAX_TOKENS));
  const maxSessions = Math.max(
    1,
    Math.floor(options?.maxSessions ?? DEFAULT_EPOCH_FORK_MAX_SESSIONS),
  );
  const epochs: LocomoSession[][] = [];
  let current: LocomoSession[] = [];
  let currentTokens = 0;

  for (const session of sessions) {
    const sessionTokens = estimateCanvasTokens(formatLocomoSessionBlock(session));
    const wouldExceed =
      current.length > 0 &&
      (current.length >= maxSessions || currentTokens + sessionTokens > maxTokens);
    if (wouldExceed) {
      epochs.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(session);
    currentTokens += sessionTokens;
  }
  if (current.length > 0) {
    epochs.push(current);
  }
  return epochs;
}

/**
 * 仅在 LoCoMo benchmark 缓存 SQLite 中创建的断点元数据表（零生产 schema 污染）。
 */
export const LOCOMO_INGESTION_META_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS locomo_ingestion_meta (
    sample_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    consolidate_mode TEXT NOT NULL,
    window_size INTEGER NOT NULL,
    cold_window_count INTEGER NOT NULL,
    cold_ingested INTEGER NOT NULL DEFAULT 0,
    canvas_ingested INTEGER NOT NULL DEFAULT 0,
    llm_model TEXT NOT NULL,
    embed_model TEXT NOT NULL,
    embed_dim INTEGER NOT NULL DEFAULT 0,
    ingest_elapsed_ms REAL NOT NULL DEFAULT 0,
    cold_embed_calls INTEGER NOT NULL DEFAULT 0,
    cold_embed_tokens INTEGER NOT NULL DEFAULT 0,
    sidecar_prompt_tokens INTEGER NOT NULL DEFAULT 0,
    sidecar_completion_tokens INTEGER NOT NULL DEFAULT 0,
    v2_canvas_stats_json TEXT,
    updated_at TEXT NOT NULL
  );
`;

/**
 * 双人发言与视觉描述标准化格式化。
 *
 * 格式：`[<dia_id> | <speaker>] <text>`；
 * 若存在 `blip_caption`，末尾安全拼接 ` (shared a photo: <blip_caption>)`。
 * 严禁使用 `[引用]` 等前缀，避免触发 `preprocessForMemory` 的引用剥离逻辑。
 */
export function formatLocomoTurn(turn: LocomoTurn): string {
  const base = `[${turn.diaId} | ${turn.speaker}] ${turn.text}`.trim();
  if (turn.blipCaption !== undefined && turn.blipCaption.trim().length > 0) {
    return `${base} (shared a photo: ${turn.blipCaption.trim()})`;
  }
  return base;
}

/** 格式化完整 Session 文本（供 Full-Context Run 0 与按 Session 整理复用）。 */
export function formatLocomoSessionBlock(session: LocomoSession): string {
  const header = `=== ${session.sessionId} | Date: ${session.isoDate} (${session.rawDateTime || session.isoDateTime}) ===`;
  const lines = session.turns.map(formatLocomoTurn);
  return [header, ...lines].join("\n");
}

/** 格式化整段对话的全文（严格不含预生成摘要，仅含时间头、双人发言与 blip_caption）。 */
export function formatFullConversationTranscript(sample: LocomoConversationSample): string {
  return sample.sessions.map(formatLocomoSessionBlock).join("\n\n");
}

export interface ColdWindowChunk {
  readonly windowIndex: number;
  readonly nodeId: string;
  readonly sessionId: string;
  readonly isoDateTime: string;
  readonly isoDate: string;
  readonly diaIds: readonly string[];
  readonly contextBrief: string;
  readonly content: string;
  readonly evidenceQuote: string;
}

/**
 * 将单个 Session 切分为带时间头的连续小窗（默认每 6 轮一窗，末尾不足 2 轮并入前窗）。
 * `context_brief` 精确记录 `sessionId`、日期与全部 `dia_id`，供 Evidence Recall@K 探针使用。
 */
export function buildColdWindowsForSession(
  sampleId: string,
  session: LocomoSession,
  windowSize: number = DEFAULT_COLD_WINDOW_SIZE,
): readonly ColdWindowChunk[] {
  const effectiveWindow = Math.max(2, Math.floor(windowSize));
  const rawGroups: LocomoTurn[][] = [];

  for (let i = 0; i < session.turns.length; i += effectiveWindow) {
    rawGroups.push([...session.turns.slice(i, i + effectiveWindow)]);
  }

  // 尾部不足 MIN_TAIL_WINDOW_TURNS 轮并入前一窗口，减少碎片噪声节点。
  if (rawGroups.length >= 2) {
    const last = rawGroups[rawGroups.length - 1]!;
    if (last.length < MIN_TAIL_WINDOW_TURNS) {
      rawGroups[rawGroups.length - 2]!.push(...last);
      rawGroups.pop();
    }
  }

  return rawGroups.map((turns, idx) => {
    const diaIds = turns.map((t) => t.diaId);
    const firstDia = diaIds[0] ?? `${session.sessionId}:0`;
    const lastDia = diaIds[diaIds.length - 1] ?? firstDia;
    const rangeLabel = firstDia === lastDia ? firstDia : `${firstDia}..${lastDia}`;
    const contextBrief = `${session.sessionId} | ${session.isoDate} | dia_ids: ${rangeLabel} [${diaIds.join(", ")}]`;
    const formattedLines = turns.map(formatLocomoTurn);
    const content = `[${session.sessionId} | ${session.isoDate}]\n${formattedLines.join("\n")}`;
    const evidenceQuote = formattedLines[0] ?? content;
    const nodeId = `cold_${sampleId}_${session.sessionId}_w${idx + 1}`;
    return Object.freeze({
      windowIndex: idx,
      nodeId,
      sessionId: session.sessionId,
      isoDateTime: session.isoDateTime,
      isoDate: session.isoDate,
      diaIds: Object.freeze(diaIds),
      contextBrief,
      content,
      evidenceQuote,
    });
  });
}

/** 从冷库节点的 `context_brief`（以及可选正文）中精确提取 `dia_id` 列表，供检索探针使用。 */
export function extractDiaIdsFromContextBrief(
  contextBrief?: string,
  content?: string,
): readonly string[] {
  const found = new Set<string>();
  if (contextBrief !== undefined && contextBrief.length > 0) {
    // 优先解析方括号内的显式列表：[D3:1, D3:2, ...]
    const bracketMatch = /\[([^\]]+)\]\s*$/.exec(contextBrief);
    if (bracketMatch?.[1] !== undefined) {
      for (const part of bracketMatch[1].split(",")) {
        const id = part.trim();
        if (id.length > 0) found.add(id);
      }
    }
    // 兼容匹配标准 dia_id 形态（如 D3:1）
    for (const match of contextBrief.matchAll(/\bD\d+:\d+\b/g)) {
      found.add(match[0]);
    }
  }
  if (found.size === 0 && content !== undefined && content.length > 0) {
    for (const match of content.matchAll(/\[([A-Za-z]\d+:\d+)\s*\|/g)) {
      if (match[1] !== undefined) found.add(match[1]);
    }
  }
  return Object.freeze([...found]);
}

export function float32ToBlob(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength).slice();
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** 构造每对话独立缓存 SQLite 路径：`tests/benchmark/locomo/.cache/<runTag>/<sample_id>.db`。 */
export function resolveConversationCacheDbPath(
  cacheRootDir: string,
  runTag: string,
  sampleId: string,
): string {
  const safeTag = runTag.replace(/[^a-zA-Z0-9._-]/g, "_");
  const safeSample = sampleId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(cacheRootDir, safeTag, `${safeSample}.db`);
}

export interface MetaRow {
  readonly sample_id: string;
  readonly session_id: string;
  readonly consolidate_mode: ConsolidateMode;
  readonly window_size: number;
  readonly cold_window_count: number;
  readonly cold_ingested: number;
  readonly canvas_ingested: number;
  readonly llm_model: string;
  readonly embed_model: string;
  readonly embed_dim: number;
  readonly ingest_elapsed_ms: number;
  readonly cold_embed_calls: number;
  readonly cold_embed_tokens: number;
  readonly sidecar_prompt_tokens: number;
  readonly sidecar_completion_tokens: number;
  readonly v2_canvas_stats_json: string | null;
}

export function readMetaRow(db: MemoryDatabase, sampleId: string): MetaRow | undefined {
  return db
    .prepare(`
    SELECT sample_id, session_id, consolidate_mode, window_size, cold_window_count,
           cold_ingested, canvas_ingested, llm_model, embed_model, embed_dim,
           ingest_elapsed_ms, cold_embed_calls, cold_embed_tokens,
           sidecar_prompt_tokens, sidecar_completion_tokens, v2_canvas_stats_json
    FROM locomo_ingestion_meta
    WHERE sample_id = ?
  `)
    .get(sampleId) as unknown as MetaRow | undefined;
}

/**
 * 批量在 SQLite 事务之外调用在线 Embedding，确保绝不持锁等待网络。
 * 失败时自动平滑降级（返回 null），由上层落盘无向量节点并在检索时走字面降级。
 */
export async function embedWindowsOutsideTransaction(
  llmClient: LlmClient,
  ledger: CostLedger,
  windows: readonly ColdWindowChunk[],
  batchSize: number,
  timeoutMs: number,
): Promise<{
  readonly vectors: readonly (Float32Array | null)[];
  readonly model: string;
  readonly dimensions: number;
}> {
  if (
    windows.length === 0 ||
    llmClient.embed === undefined ||
    !(llmClient.isEmbeddingConfigured?.() ?? false)
  ) {
    return { vectors: windows.map(() => null), model: "none", dimensions: 0 };
  }

  const vectors: (Float32Array | null)[] = new Array<Float32Array | null>(windows.length).fill(
    null,
  );
  let resolvedModel = "none";
  let resolvedDim = 0;

  for (let offset = 0; offset < windows.length; offset += batchSize) {
    const slice = windows.slice(offset, offset + batchSize);
    const inputs = slice.map((w) => `${w.contextBrief}\n${w.content}`);
    try {
      const response = await ledger.withStage("ingest_embed", async () => {
        return await llmClient.embed!({
          profile: "memory_embed",
          input: inputs,
          timeoutMs,
        });
      });
      if (response.model.trim().length > 0) {
        resolvedModel = response.model.trim();
      }
      if (response.dimensions > 0) {
        resolvedDim = response.dimensions;
      }
      for (let i = 0; i < slice.length; i += 1) {
        vectors[offset + i] = response.embeddings[i] ?? null;
      }
    } catch {
      // 批处理异常时逐条兜底重试，单条仍失败则保持 null 平滑降级。
      for (let i = 0; i < slice.length; i += 1) {
        try {
          const single = await ledger.withStage("ingest_embed", async () => {
            return await llmClient.embed!({
              profile: "memory_embed",
              input: inputs[i]!,
              timeoutMs,
            });
          });
          if (single.model.trim().length > 0) resolvedModel = single.model.trim();
          if (single.dimensions > 0) resolvedDim = single.dimensions;
          vectors[offset + i] = single.embeddings[0] ?? null;
        } catch {
          vectors[offset + i] = null;
        }
      }
    }
  }

  return { vectors, model: resolvedModel, dimensions: resolvedDim };
}
