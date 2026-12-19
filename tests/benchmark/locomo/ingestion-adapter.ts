import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { LlmClient, LlmMessage } from "@chorus-bot/llm";
import {
  CacheSafeForkConsolidator,
  estimateCanvasTokens,
  MemoryDatabase,
  MemorySidecar,
  type CanvasEditOutcome,
  type WorkingCanvasLimitsInput,
} from "@chorus-bot/plugin-memory";
import { CostLedger } from "./cost-ledger.js";
import type {
  ConsolidateMode,
  ConversationIngestionSummary,
  LocomoConversationSample,
  LocomoSession,
  LocomoTurn,
  V2CanvasIngestionStats,
} from "./types.js";

/** 默认每个冷库连续小窗包含的轮次数；尾部不足 MIN_TAIL_WINDOW_TURNS 轮并入前窗。 */
export const DEFAULT_COLD_WINDOW_SIZE = 6;
export const MIN_TAIL_WINDOW_TURNS = 2;
export const DEFAULT_EMBED_BATCH_SIZE = 16;

/** V2.2 `--consolidate epoch_fork` 默认物理分块阈值：每 Epoch 至多 6000 估算 Token 或 5 个 Session。 */
export const DEFAULT_EPOCH_FORK_MAX_TOKENS = 6_000;
export const DEFAULT_EPOCH_FORK_MAX_SESSIONS = 5;

const LOCOMO_EPOCH_FORK_STATIC_PERSONA = [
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
  const maxSessions = Math.max(1, Math.floor(options?.maxSessions ?? DEFAULT_EPOCH_FORK_MAX_SESSIONS));
  const epochs: LocomoSession[][] = [];
  let current: LocomoSession[] = [];
  let currentTokens = 0;

  for (const session of sessions) {
    const sessionTokens = estimateCanvasTokens(formatLocomoSessionBlock(session));
    const wouldExceed =
      current.length > 0
      && (current.length >= maxSessions || currentTokens + sessionTokens > maxTokens);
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
const LOCOMO_INGESTION_META_SCHEMA_SQL = `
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
export function extractDiaIdsFromContextBrief(contextBrief?: string, content?: string): readonly string[] {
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

function float32ToBlob(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength).slice();
}

function sha256(text: string): string {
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

export interface IngestConversationOptions {
  readonly sample: LocomoConversationSample;
  /** SQLite 路径或 `:memory:`（单测可直接传 `:memory:` 或已有连接）。 */
  readonly dbPath: string;
  readonly llmClient: LlmClient;
  readonly ledger: CostLedger;
  readonly llmModelName: string;
  readonly fallbackEmbedModelName: string;
  /** 是否执行 Run B 自由画布整理（若仅跑 Run A，可跳过离线画布整理以省成本）。 */
  readonly buildWorkingCanvas: boolean;
  readonly consolidateMode?: ConsolidateMode;
  readonly windowSize?: number;
  readonly turnConsolidateInterval?: number;
  readonly embedBatchSize?: number;
  readonly embedTimeoutMs?: number;
  readonly canvasLimits?: WorkingCanvasLimitsInput;
  /** 为 true 时检查 `locomo_ingestion_meta`，已完成的冷库/画布直接跳过。 */
  readonly resume?: boolean;
}

interface MetaRow {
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

function readMetaRow(db: MemoryDatabase, sampleId: string): MetaRow | undefined {
  return db.prepare(`
    SELECT sample_id, session_id, consolidate_mode, window_size, cold_window_count,
           cold_ingested, canvas_ingested, llm_model, embed_model, embed_dim,
           ingest_elapsed_ms, cold_embed_calls, cold_embed_tokens,
           sidecar_prompt_tokens, sidecar_completion_tokens, v2_canvas_stats_json
    FROM locomo_ingestion_meta
    WHERE sample_id = ?
  `).get(sampleId) as unknown as MetaRow | undefined;
}

/**
 * 批量在 SQLite 事务之外调用在线 Embedding，确保绝不持锁等待网络。
 * 失败时自动平滑降级（返回 null），由上层落盘无向量节点并在检索时走字面降级。
 */
async function embedWindowsOutsideTransaction(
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
    windows.length === 0
    || llmClient.embed === undefined
    || !(llmClient.isEmbeddingConfigured?.() ?? false)
  ) {
    return { vectors: windows.map(() => null), model: "none", dimensions: 0 };
  }

  const vectors: (Float32Array | null)[] = new Array<Float32Array | null>(windows.length).fill(null);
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

/**
 * 将单段 LoCoMo 长对话摄入至独立 SQLite 缓存库（共享冷库底表 + 可选 Run B 自由画布整理）。
 *
 * 主链路关键不变量：
 * 1. Run A 与 Run B 共享同一份冷库底表（`memory_nodes`），严格控制变量；
 * 2. 全部 `llm.embed()` 请求均在 SQLite 事务之外执行；
 * 3. 历史时间注入：每窗与每次画布整理均使用当前 Session 解析后的 ISO `eventTime`；
 * 4. 断点续跑（`--resume`）：检查 `locomo_ingestion_meta`，已完成阶段直接跳过，绝不重复写入。
 */
export async function ingestLocomoConversation(
  options: IngestConversationOptions,
): Promise<{
  readonly db: MemoryDatabase;
  readonly summary: ConversationIngestionSummary;
}> {
  const { sample } = options;
  const sessionId = `locomo:${sample.sampleId}`;
  const consolidateMode: ConsolidateMode = options.consolidateMode ?? "session";
  const windowSize = options.windowSize ?? DEFAULT_COLD_WINDOW_SIZE;
  const embedBatchSize = options.embedBatchSize ?? DEFAULT_EMBED_BATCH_SIZE;
  const embedTimeoutMs = options.embedTimeoutMs ?? 15_000;
  const resume = options.resume ?? false;

  if (options.dbPath !== ":memory:") {
    mkdirSync(path.dirname(path.resolve(options.dbPath)), { recursive: true });
  }

  const db = new MemoryDatabase(options.dbPath);
  db.exec(LOCOMO_INGESTION_META_SCHEMA_SQL);

  const existingMeta = readMetaRow(db, sample.sampleId);
  const allWindows: ColdWindowChunk[] = [];
  for (const session of sample.sessions) {
    allWindows.push(...buildColdWindowsForSession(sample.sampleId, session, windowSize));
  }

  const t0 = performance.now();
  let coldIngestedFromCache = false;
  let canvasIngestedFromCache = false;
  let embedModel = existingMeta?.embed_model ?? options.fallbackEmbedModelName;
  let embedDim = existingMeta?.embed_dim ?? 0;
  let coldEmbedCalls = existingMeta?.cold_embed_calls ?? 0;
  let coldEmbedTokens = existingMeta?.cold_embed_tokens ?? 0;
  let sidecarPromptTokens = existingMeta?.sidecar_prompt_tokens ?? 0;
  let sidecarCachedPromptTokens = 0;
  let sidecarCompletionTokens = existingMeta?.sidecar_completion_tokens ?? 0;
  let v2CanvasStats: V2CanvasIngestionStats | undefined =
    existingMeta?.v2_canvas_stats_json != null
      ? (JSON.parse(existingMeta.v2_canvas_stats_json) as V2CanvasIngestionStats)
      : undefined;

  // =========================================================================
  // 阶段 1：共享 Substrate 冷库底表写入（事务外批量 Embedding + 事务内一次性落盘）
  // =========================================================================
  if (resume && existingMeta?.cold_ingested === 1) {
    coldIngestedFromCache = true;
  } else {
    // 非 resume 重跑时先清理当前会话旧冷库节点，避免主键冲突或重复脏数据。
    db.transaction(() => {
      db.prepare("DELETE FROM memory_annotations WHERE session_id = ?").run(sessionId);
      db.prepare("DELETE FROM memory_nodes WHERE session_id = ?").run(sessionId);
    });

    const embedBefore = options.ledger.snapshotStageTotals("ingest_embed");
    const embedded = await embedWindowsOutsideTransaction(
      options.llmClient,
      options.ledger,
      allWindows,
      embedBatchSize,
      embedTimeoutMs,
    );
    const embedAfter = options.ledger.snapshotStageTotals("ingest_embed");
    coldEmbedCalls = embedAfter.calls - embedBefore.calls;
    coldEmbedTokens = embedAfter.totalTokens - embedBefore.totalTokens;
    if (embedded.model !== "none") {
      embedModel = embedded.model;
      embedDim = embedded.dimensions;
    }

    // 事务内仅做纯同步 SQLite 写入，绝不发起任何异步请求。
    db.transaction(() => {
      const insertStmt = db.prepare(`
        INSERT INTO memory_nodes (
          node_id, session_id, content, evidence_quote, context_brief,
          evidence_turn_ids_json, embedding_model, embedding_dim, embedding_blob,
          created_seq, event_time, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (let i = 0; i < allWindows.length; i += 1) {
        const win = allWindows[i]!;
        const vec = embedded.vectors[i] ?? null;
        insertStmt.run(
          win.nodeId,
          sessionId,
          win.content,
          win.evidenceQuote,
          win.contextBrief,
          JSON.stringify(win.diaIds),
          vec !== null ? embedModel : null,
          vec !== null ? embedDim : null,
          vec !== null ? float32ToBlob(vec) : null,
          i + 1,
          win.isoDateTime,
          win.isoDateTime,
        );
      }
    });
  }

  // =========================================================================
  // 阶段 2：Run B 自由有界画布整理（复用生产 MemorySidecar，零生产修改）
  // =========================================================================
  if (options.buildWorkingCanvas) {
    if (resume && existingMeta?.canvas_ingested === 1 && v2CanvasStats !== undefined) {
      canvasIngestedFromCache = true;
    } else {
      // 重置该对话的历史画布快照、章节归档与轮次表，保证干净可复现。
      db.transaction(() => {
        db.prepare("DELETE FROM working_canvas_snapshots WHERE session_id = ?").run(sessionId);
        db.prepare("DELETE FROM working_canvas_chapters WHERE session_id = ?").run(sessionId);
        db.prepare("DELETE FROM memory_turns WHERE session_id = ?").run(sessionId);
        db.prepare("DELETE FROM memory_pragmatics WHERE session_id = ?").run(sessionId);
        db.prepare("DELETE FROM miss_recall_audits WHERE session_id = ?").run(sessionId);
      });

      const warnings: string[] = [];
      let currentClock = new Date(sample.sessions[0]!.isoDateTime);

      // 消除 LoCoMo 适配器冷库双写污染：
      // 阶段 1 已将带完整 dia_ids 与 eventTime 的无损原始窗口写入共享 `memory_nodes` 底表，
      // 因此阶段 2 的 Session 整理仅将变化应用于自由画布（canvasEdits）与既有节点非破坏性备注（annotateNodes），
      // 拦截并置空 `archiveNodes`，绝不再往共享冷库重复写入无溯源 dia_id 的摘要副本。
      const canvasOnlyLlmClient: LlmClient = {
        ...(options.llmClient.isEmbeddingConfigured !== undefined
          ? { isEmbeddingConfigured: () => options.llmClient.isEmbeddingConfigured!() }
          : {}),
        ...(options.llmClient.embed !== undefined
          ? { embed: (req) => options.llmClient.embed!(req) }
          : {}),
        planToolCalls: (req) => options.llmClient.planToolCalls(req),
        streamChat: (req) => options.llmClient.streamChat(req),
        generateStructured: async (req) => {
          const parsed = await options.llmClient.generateStructured(req);
          if (
            req.schemaName === "chorus_autonomous_memory_plan"
            && typeof parsed === "object"
            && parsed !== null
            && !Array.isArray(parsed)
          ) {
            return {
              ...(parsed as Record<string, unknown>),
              archiveNodes: [],
            } as typeof parsed;
          }
          return parsed;
        },
      };

      const sidecar = new MemorySidecar({
        database: db.raw,
        llmClient: canvasOnlyLlmClient,
        embedTimeoutMs,
        now: () => currentClock,
        ...(options.canvasLimits !== undefined ? { canvasLimits: options.canvasLimits } : {}),
        onCanvasWarning: (warning) => {
          warnings.push(warning);
        },
        onExtractionError: (error) => {
          warnings.push(`extraction_error: ${error instanceof Error ? error.message : String(error)}`);
        },
      });

      const sidecarBefore = options.ledger.snapshotStageTotals("ingest_sidecar");
      let totalConsolidations = 0;
      let sha256StableCount = 0;
      let sha256ChangedCount = 0;
      let appliedCount = 0;
      let intentionalNoOpCount = 0;
      let hardLimitRollbackCount = 0;
      let replaceMissCount = 0;
      let schemaFallbackCount = 0;
      let archivedBySidecarCount = 0;
      let annotatedBySidecarCount = 0;
      const turnInterval = Math.max(1, Math.floor(options.turnConsolidateInterval ?? DEFAULT_COLD_WINDOW_SIZE));
      let canvasTelemetryOverride: ReturnType<MemorySidecar["getCanvasTelemetry"]> | undefined;

      if (consolidateMode === "epoch_fork") {
        // =====================================================================
        // V2.2 同模型 Cache-Safe Fork 整段 Epoch 全局整理：
        // 将每段对话按连续 Epoch（默认每 6000 估算 Token 或每 5 个 Session，加末次边界）
        // 直接以完整 Epoch 原文送入同模型（talker_chat），复用 V2.1.3a 的
        // WorkingCanvasManager（seal_and_fork / forkCarryOverMaxTokens / 三口径 [meter]），
        // 严禁写入 archiveNodes（共享同一份阶段 1 无损冷库）。
        // =====================================================================
        const forkConsolidator = new CacheSafeForkConsolidator({
          llmClient: options.llmClient,
          canvasManager: sidecar.canvasManager,
          coldStore: sidecar.coldStore,
          database: db,
          now: () => currentClock,
          onCanvasWarning: (warning) => {
            warnings.push(warning);
          },
          onExtractionError: (error) => {
            warnings.push(`extraction_error: ${error instanceof Error ? error.message : String(error)}`);
          },
        });

        const epochs = groupSessionsIntoEpochs(sample.sessions);
        for (let epochIdx = 0; epochIdx < epochs.length; epochIdx += 1) {
          const epochSessions = epochs[epochIdx]!;
          const lastSession = epochSessions[epochSessions.length - 1]!;
          currentClock = new Date(lastSession.isoDateTime);

          const prevHash = sidecar.canvasManager.getCurrentSnapshot(sessionId)?.sha256Hash ?? sha256("");
          const epochMessages: LlmMessage[] = epochSessions.map((session) => ({
            role: "user",
            content: formatLocomoSessionBlock(session),
          }));

          const forkRes = await options.ledger.withStage("ingest_sidecar", async () => {
            return await forkConsolidator.consolidate({
              sessionId,
              stablePrefix: {
                cacheableSystemPrefix: LOCOMO_EPOCH_FORK_STATIC_PERSONA,
                messages: epochMessages,
              },
              triggerSeq: epochIdx + 1,
              triggerReason: "locomo_epoch_fork",
              disableArchiveNodes: true,
            });
          });

          totalConsolidations += 1;
          const nextHash = sidecar.canvasManager.getCurrentSnapshot(sessionId)?.sha256Hash ?? sha256("");
          if (nextHash === prevHash) {
            sha256StableCount += 1;
          } else {
            sha256ChangedCount += 1;
          }

          archivedBySidecarCount += forkRes.archivedNodeIds.length;
          annotatedBySidecarCount += forkRes.annotatedNodeIds.length;

          const outcome = forkRes.canvasOutcome;
          if (outcome === "applied") appliedCount += 1;
          else if (outcome === "intentionalNoOp") intentionalNoOpCount += 1;
          else if (outcome === "hardLimitRollback") hardLimitRollbackCount += 1;
          else if (outcome === "replaceMiss") replaceMissCount += 1;
          else if (outcome === "schemaFallback") schemaFallbackCount += 1;
        }
        canvasTelemetryOverride = forkConsolidator.getCanvasTelemetry(sessionId);
      } else {
        for (const session of sample.sessions) {
          // 历史时间注入：每次整理前将可控时钟拨至当前 Session 的 ISO eventTime。
          currentClock = new Date(session.isoDateTime);

          const chunksToConsolidate: readonly (readonly LocomoTurn[])[] =
            consolidateMode === "session"
              ? [session.turns]
              : chunkTurns(session.turns, turnInterval);

          for (const chunk of chunksToConsolidate) {
            if (chunk.length === 0) continue;
            const prevHash = sidecar.canvasManager.getCurrentSnapshot(sessionId)?.sha256Hash ?? sha256("");

            // 仅如实附带当前会话的客观日期时间戳与双人完整原话（保持英文中性，不强加模板或中文偏置）。
            const userPayload = [
              `Session Timestamp: ${session.isoDate} (${session.isoDateTime})`,
              `Session: ${session.sessionId} (${sample.speakerA} & ${sample.speakerB})`,
              ...chunk.map(formatLocomoTurn),
            ].join("\n");

            const commitResult = await options.ledger.withStage("ingest_sidecar", async () => {
              return await sidecar.onTurnCommitted({
                sessionId,
                userText: userPayload,
                actualBotSpokenText: "",
              });
            });

            totalConsolidations += 1;
            const nextHash = sidecar.canvasManager.getCurrentSnapshot(sessionId)?.sha256Hash ?? sha256("");
            if (nextHash === prevHash) {
              sha256StableCount += 1;
            } else {
              sha256ChangedCount += 1;
            }

            const memPatch = commitResult["memory"] as {
              readonly archivedNodeIds?: readonly string[];
              readonly annotatedNodeIds?: readonly string[];
              readonly canvasOutcome?: CanvasEditOutcome;
            } | undefined;
            archivedBySidecarCount += memPatch?.archivedNodeIds?.length ?? 0;
            annotatedBySidecarCount += memPatch?.annotatedNodeIds?.length ?? 0;

            // 按互斥分类累加 5 类编辑归因计数；双组安全阀重试/翻页计数直接读取 sidecar.getCanvasTelemetry 权威口径。
            const outcome = memPatch?.canvasOutcome ?? (nextHash === prevHash ? "intentionalNoOp" : "applied");
            if (outcome === "applied") appliedCount += 1;
            else if (outcome === "intentionalNoOp") intentionalNoOpCount += 1;
            else if (outcome === "hardLimitRollback") hardLimitRollbackCount += 1;
            else if (outcome === "replaceMiss") replaceMissCount += 1;
            else if (outcome === "schemaFallback") schemaFallbackCount += 1;
          }
        }
      }

      const sidecarAfter = options.ledger.snapshotStageTotals("ingest_sidecar");
      sidecarPromptTokens = sidecarAfter.promptTokens - sidecarBefore.promptTokens;
      sidecarCachedPromptTokens = sidecarAfter.cachedPromptTokens - sidecarBefore.cachedPromptTokens;
      sidecarCompletionTokens = sidecarAfter.completionTokens - sidecarBefore.completionTokens;

      // 从不可变快照表直接审计画布 COMPACT 次数、安全阀硬越界次数与最终 Token/字符规模。
      const snapshotRows = db.prepare(`
        SELECT canvas_version, sha256_hash, content_markdown, char_count, hard_limit_chars, trigger_reason
        FROM working_canvas_snapshots
        WHERE session_id = ?
        ORDER BY canvas_version ASC
      `).all(sessionId) as unknown as readonly {
        readonly canvas_version: number;
        readonly sha256_hash: string;
        readonly content_markdown: string;
        readonly char_count: number;
        readonly hard_limit_chars: number;
        readonly trigger_reason: string;
      }[];

      const hardLimitTokens = sidecar.canvasManager.limits.hardLimitTokens;
      const compactCount = snapshotRows.filter(
        (row) => row.trigger_reason === "COMPACT" || row.trigger_reason.includes("compacted"),
      ).length;
      const hardLimitBreaches = snapshotRows.filter(
        (row) => estimateCanvasTokens(row.content_markdown) > hardLimitTokens,
      ).length;
      const finalSnapshot = sidecar.canvasManager.getCurrentSnapshot(sessionId);
      const finalCanvasTokens = finalSnapshot === undefined
        ? 0
        : (finalSnapshot.estimatedTokens ?? estimateCanvasTokens(finalSnapshot.contentMarkdown));
      const canvasTelemetry = canvasTelemetryOverride ?? sidecar.getCanvasTelemetry(sessionId);

      v2CanvasStats = Object.freeze({
        consolidateMode,
        totalConsolidations,
        compactCount,
        hardLimitBreaches,
        finalCanvasVersion: finalSnapshot?.canvasVersion ?? 0,
        finalCanvasChars: finalSnapshot?.charCount ?? 0,
        finalCanvasTokens,
        finalCanvasSha256: finalSnapshot?.sha256Hash ?? sha256(""),
        sha256StableCount,
        sha256ChangedCount,
        sha256StableRatio: totalConsolidations > 0
          ? Math.round((sha256StableCount / totalConsolidations) * 10_000) / 10_000
          : 0,
        appliedCount,
        intentionalNoOpCount,
        hardLimitRollbackCount,
        replaceMissCount,
        schemaFallbackCount,
        inPlaceShrinkRetryTriggered: canvasTelemetry.inPlaceShrinkRetryTriggered,
        inPlaceShrinkRetryRescued: canvasTelemetry.inPlaceShrinkRetryRescued,
        safetyValveForkTriggered: canvasTelemetry.safetyValveForkTriggered,
        safetyValveForkRescued: canvasTelemetry.safetyValveForkRescued,
        safetyValveRetryCount: canvasTelemetry.inPlaceShrinkRetryTriggered,
        safetyValveRescuedCount: canvasTelemetry.inPlaceShrinkRetryRescued,
        chapterCount: canvasTelemetry.chapterCount,
        voluntaryForkCount: canvasTelemetry.voluntaryForkCount,
        safetyValveForkCount: canvasTelemetry.safetyValveForkRescued,
        archivedBySidecarCount,
        annotatedBySidecarCount,
        warnings: Object.freeze(warnings),
      });

      // 注意：MemorySidecar 借用外部 db.raw，dispose() 不会关闭 db 连接。
      sidecar.dispose();
    }
  }

  const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
  const totalElapsedMs =
    coldIngestedFromCache && (!options.buildWorkingCanvas || canvasIngestedFromCache)
      ? (existingMeta?.ingest_elapsed_ms ?? elapsedMs)
      : elapsedMs;

  // 落盘建库断点元数据，供下次 `--resume` 跳过已完成阶段。
  db.transaction(() => {
    db.prepare(`
      INSERT INTO locomo_ingestion_meta (
        sample_id, session_id, consolidate_mode, window_size, cold_window_count,
        cold_ingested, canvas_ingested, llm_model, embed_model, embed_dim,
        ingest_elapsed_ms, cold_embed_calls, cold_embed_tokens,
        sidecar_prompt_tokens, sidecar_completion_tokens, v2_canvas_stats_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(sample_id) DO UPDATE SET
        consolidate_mode = excluded.consolidate_mode,
        window_size = excluded.window_size,
        cold_window_count = excluded.cold_window_count,
        cold_ingested = excluded.cold_ingested,
        canvas_ingested = MAX(locomo_ingestion_meta.canvas_ingested, excluded.canvas_ingested),
        llm_model = excluded.llm_model,
        embed_model = excluded.embed_model,
        embed_dim = excluded.embed_dim,
        ingest_elapsed_ms = excluded.ingest_elapsed_ms,
        cold_embed_calls = excluded.cold_embed_calls,
        cold_embed_tokens = excluded.cold_embed_tokens,
        sidecar_prompt_tokens = excluded.sidecar_prompt_tokens,
        sidecar_completion_tokens = excluded.sidecar_completion_tokens,
        v2_canvas_stats_json = COALESCE(excluded.v2_canvas_stats_json, locomo_ingestion_meta.v2_canvas_stats_json),
        updated_at = excluded.updated_at
    `).run(
      sample.sampleId,
      sessionId,
      consolidateMode,
      windowSize,
      allWindows.length,
      1,
      options.buildWorkingCanvas ? 1 : (existingMeta?.canvas_ingested ?? 0),
      options.llmModelName,
      embedModel,
      embedDim,
      totalElapsedMs,
      coldEmbedCalls,
      coldEmbedTokens,
      sidecarPromptTokens,
      sidecarCompletionTokens,
      v2CanvasStats !== undefined ? JSON.stringify(v2CanvasStats) : null,
      new Date().toISOString(),
    );
  });

  return {
    db,
    summary: Object.freeze({
      sampleId: sample.sampleId,
      sessionId,
      dbPath: options.dbPath,
      consolidateMode,
      windowSize,
      coldWindowCount: allWindows.length,
      coldIngestedFromCache,
      canvasIngestedFromCache,
      llmModel: options.llmModelName,
      embedModel,
      embedDimensions: embedDim,
      ingestElapsedMs: totalElapsedMs,
      coldEmbedCalls,
      coldEmbedTokens,
      sidecarTokens: Object.freeze({
        promptTokens: sidecarPromptTokens,
        ...(sidecarCachedPromptTokens > 0 ? { cachedPromptTokens: sidecarCachedPromptTokens } : {}),
        completionTokens: sidecarCompletionTokens,
        totalTokens: sidecarPromptTokens + sidecarCompletionTokens,
      }),
      ...(v2CanvasStats !== undefined ? { v2CanvasStats } : {}),
    }),
  };
}

function chunkTurns(turns: readonly LocomoTurn[], size: number): readonly (readonly LocomoTurn[])[] {
  const chunks: LocomoTurn[][] = [];
  for (let i = 0; i < turns.length; i += size) {
    chunks.push([...turns.slice(i, i + size)]);
  }
  return chunks;
}
