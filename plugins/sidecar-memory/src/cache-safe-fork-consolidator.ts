import type { z } from "zod";
import {
  estimateCanvasTokens,
  type WorkingCanvasChapter,
  type WorkingCanvasProjection,
} from "@chorus-bot/contracts";
import {
  computeCacheHitRate,
  type LlmClient,
  type LlmMessage,
  type LlmToolDefinition,
  type LlmUsage,
} from "@chorus-bot/llm";
import type { MemoryColdStore } from "./memory-cold-store.js";
import type { MemoryDatabase } from "./memory-db.js";
import {
  AutonomousMemoryPlanSchema,
  CompactionPlanSchema,
  DEFAULT_MAX_IN_PLACE_SHRINK_RETRIES,
  ForkHandoffPlanSchema,
  formatCanvasMeterLine,
  formatForkReceipt,
  PlannerOutputDecodeSchema,
  RECENT_ARCHIVED_CHAPTERS_CONTEXT_LIMIT,
  selectRecentArchivedChapters,
  type AutonomousMemoryPlan,
} from "./memory-sidecar.js";
import type { CanvasEditOutcome, CanvasSessionTelemetry } from "./types.js";
import {
  DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS,
  renderArchivedChaptersIndex,
  type WorkingCanvasLimits,
  type WorkingCanvasManager,
} from "./working-canvas-manager.js";

/**
 * 与 `@chorus-bot/speech` 中 `TalkerStablePrefix` 结构完全同构的 Wire 层稳定前缀契约。
 *
 * 通过结构化类型解耦，保持 `plugins/sidecar-memory` 不反向依赖 `@chorus-bot/speech`
 * （满足 `pnpm check:deps` 架构红线），同时保证父 `Talker` 与 Fork 整理在 Wire 层的
 * `persona → priorityDirectives → committed recentTurns` 与 `tools` 100% 逐字节一致。
 */
export interface ForkStablePrefix {
  readonly cacheableSystemPrefix: string;
  readonly prioritySystemContext?: string;
  readonly messages: readonly LlmMessage[];
  readonly tools?: readonly LlmToolDefinition[];
}

/**
 * 大跨度 Epoch 翻页 `seal_and_fork` 默认最大轻装精简重试次数（V2.2a）。
 * 首轮与第 1 次轻装重试仍严格校验 `<= forkCarryOverMaxTokens (1000)`；
 * 仅在第 2 次（末次）轻装重试返回时启用物理兜底起步线 `epochForkCarryOverFallbackTokens (默认 softLimitTokens = 1200)`。
 */
export const DEFAULT_EPOCH_FORK_MAX_RETRIES = 2;

export interface CacheSafeForkConsolidatorOptions {
  /** 与父 Talker 共享的 LlmClient（必须支持 `streamChat` 并配置 `talker_chat` 档位）。 */
  readonly llmClient: Pick<LlmClient, "streamChat">;
  /** 直接复用 V2.1.3a 的 WorkingCanvasManager（含 seal_and_fork、forkCarryOverMaxTokens 与章节隔离）。 */
  readonly canvasManager: WorkingCanvasManager;
  /** 直接复用 V2.1.3a 的 MemoryColdStore（支持 archiveNodes / annotateNodes）。 */
  readonly coldStore: MemoryColdStore;
  /** 可选数据库句柄，用于统计 `memory_nodes` 真实节点数注入 `[meter]`。 */
  readonly database?: MemoryDatabase;
  /** 安全阀原地收缩重试上限（默认 1，与 V2.1.3a 保持一致）。 */
  readonly maxInPlaceShrinkRetries?: number;
  /** 大跨度 Epoch 翻页 `seal_and_fork` 轻装精简最大重试次数（默认 2）。 */
  readonly maxForkRetries?: number;
  /**
   * Epoch 场景专属的可选物理兜底起步线（默认等于 `canvasManager.limits.softLimitTokens`，即 1200 tokens）：
   * 仅在第 2 次（末次）轻装重试返回时生效，仍确保新页距 `hardLimitTokens = 2000` 至少留出 800 tokens 净成长空间；
   * 若仍超过此兜底线或任何路径超过 `hardLimitTokens`，依然严格 Fail-Closed 回滚。
   */
  readonly epochForkCarryOverFallbackTokens?: number;
  /** 可注入时钟，便于确定性单测与历史时间回放。 */
  readonly now?: () => Date;
  /** 停机或上游取消信号（例如 `EffectScope.signal`）。 */
  readonly signal?: AbortSignal;
  /** 可选单次 Fork 内部 LLM 调用的用量观察钩子（含真实 `cachedPromptTokens`）。 */
  readonly onUsage?: (usage: LlmUsage) => void;
  /** 模型输出解析或调用失败时的观测回调（不会阻断 Fail-Closed 回退）。 */
  readonly onExtractionError?: (error: unknown) => void;
  /** 画布编辑被拒或安全阀回滚时的告警回调。 */
  readonly onCanvasWarning?: (warning: string) => void;
}

export interface ForkConsolidateInput {
  readonly sessionId: string;
  /** 来自 `buildTalkerStablePrefix` 的完整稳定前缀（包含刚提交完本轮回复后的 recentTurns）。 */
  readonly stablePrefix: ForkStablePrefix;
  /** 触发本次整理的逻辑序号（用于画布快照 `trigger_seq` 与冷库备注 `created_seq`）。 */
  readonly triggerSeq: number;
  /** 触发原因标签（默认 `"epoch_fork_consolidation"`）。 */
  readonly triggerReason?: string;
  /**
   * 用于 `archiveNodes` 归属校验的用户原文集合。
   * 缺省时自动从 `stablePrefix.messages` 中提取全部 `role === "user"` 消息拼接。
   */
  readonly userUtteranceSource?: string;
  /**
   * 是否禁止本次 Fork 向冷库追加 `archiveNodes`（默认 `false`）。
   * LoCoMo 基准中共享冷库已由无损原始窗口建库，设为 `true` 可防止摘要副本污染冷库。
   */
  readonly disableArchiveNodes?: boolean;
  /** 单次调用级中止信号（与构造期 `signal` 合并，任一中止均立即 Fail-Closed）。 */
  readonly signal?: AbortSignal;
}

export interface ForkAccumulatedUsage {
  readonly calls: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly cachedPromptTokens: number;
  readonly cacheHitRate?: number;
}

export interface ForkConsolidationResult {
  /** 是否成功完成本轮整理且无异常中断（`applied` 或合法 `intentionalNoOp` 均为 true；中止/解析失败/硬回滚为 false）。 */
  readonly ok: boolean;
  readonly sessionId: string;
  readonly canvasVersion: number;
  readonly canvasUpdated: boolean;
  readonly canvasCompacted: boolean;
  readonly canvasForked: boolean;
  readonly voluntaryForked: boolean;
  readonly safetyValveForked: boolean;
  readonly chapterCount: number;
  readonly canvasOutcome: CanvasEditOutcome;
  readonly archivedNodeIds: readonly string[];
  readonly annotatedNodeIds: readonly string[];
  readonly inPlaceShrinkRetryTriggered: number;
  readonly inPlaceShrinkRetryRescued: number;
  readonly safetyValveForkTriggered: number;
  readonly safetyValveForkRescued: number;
  readonly receipt: string;
  readonly usage: ForkAccumulatedUsage;
  readonly workingCanvas?: WorkingCanvasProjection;
}

interface MutableForkSessionTelemetry {
  totalTurns: number;
  applied: number;
  compactApplied: number;
  intentionalNoOp: number;
  hardLimitRollback: number;
  replaceMiss: number;
  schemaFallback: number;
  inPlaceShrinkRetryTriggered: number;
  inPlaceShrinkRetryRescued: number;
  safetyValveForkTriggered: number;
  safetyValveForkRescued: number;
  voluntaryForkCount: number;
}

/**
 * 确定性提取回复末尾的显式 JSON 对象并做 Zod 校验。
 *
 * 设计要点：
 * - Fork 整理禁止使用会隐式改写系统提示的 `response_format` / `json_schema`；
 * - 因此模型可能先输出极短说明再附带末尾 JSON 代码块或裸 JSON 对象；
 * - 本函数优先尝试完整文本，再按**从末尾向前**顺序扫描 Markdown JSON 代码块与配对 `{...}` 块，
 *   确保在存在前置示例或说明时确定性地命中末尾最终 JSON 契约块。
 */
export function extractTrailingJsonWithSchema<T extends z.ZodTypeAny>(
  text: string,
  schema: T,
): z.infer<T> {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string): void => {
    const trimmed = raw.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      candidates.push(trimmed);
    }
  };

  // 1. 若整个响应本身就是合法 JSON，优先直接解析。
  const trimmedAll = text.trim();
  if (trimmedAll.startsWith("{") && trimmedAll.endsWith("}")) {
    add(trimmedAll);
  }

  // 2. 收集全部 fenced code block，按从末尾向前的顺序优先校验。
  const fencedBlocks: string[] = [];
  const fencePattern = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (const match of text.matchAll(fencePattern)) {
    if (match[1] !== undefined) {
      fencedBlocks.push(match[1]);
    }
  }
  for (let i = fencedBlocks.length - 1; i >= 0; i -= 1) {
    add(fencedBlocks[i]!);
  }

  // 3. 扫描所有顶层配对 `{...}` 对象，按从末尾向前的顺序优先校验。
  const balancedObjects: string[] = [];
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (start < 0) {
      if (ch === "{") {
        start = i;
        depth = 1;
        inString = false;
        escaped = false;
      }
      continue;
    }
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        balancedObjects.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  for (let i = balancedObjects.length - 1; i >= 0; i -= 1) {
    add(balancedObjects[i]!);
  }

  let lastError: unknown;
  for (const candidate of candidates) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(candidate) as unknown;
    } catch (error) {
      lastError = error;
      continue;
    }
    const result = schema.safeParse(parsedJson);
    if (result.success) {
      return result.data as z.infer<T>;
    }
    lastError = result.error;
  }

  throw new Error(
    `CacheSafeForkConsolidator failed to extract valid JSON contract from trailing response: ${
      lastError instanceof Error ? lastError.message : String(lastError ?? "no JSON object found")
    }`,
  );
}

/**
 * 构造挂载在完整稳定前缀**最末尾**的单条 `user` 整理消息。
 *
 * 严格遵循 Freehand 原则与 V2.1.3a/V2.2b 架构：
 * - 不修改任何 `system` 消息或历史消息，保证上游 Prompt Prefix-Cache 100% 命中父 Talker 热前缀；
 * - 不含任何语义删减规则清单或分类枚举，仅提供客观三口径 `[meter]`、当前活跃页本体、
 *   最近至多 6 条只读 `Archived Chapters` 目录、冷库节点数与显式 JSON 字段契约；
 * - V2.2b 修复两处确定性偏置：① 明确 `seal_and_fork` 封存的是当前活跃页承载的全部既有内容（及本次收尾进展），
 *   `chapterSummary` 必须覆盖从上一封存章终点（创建 `Ch.1` 时从当前活跃页最早日期/对话算起）至本次封存的完整连续时间跨度，
 *   消除 Epoch 1 错位蒸发；② 消除“每 Epoch 必翻页”偏置（活跃页空间充裕时优先原地维护）；
 *   ③ 显式透出 `chapterSummary` 客观预算（1–2 句完整短句，建议 `<= 110 tokens`，含精确起止日期与核心事件锚点）。
 */
export function buildForkConsolidationUserMessage(input: {
  readonly meterLine: string;
  readonly nowIso: string;
  readonly activePageMarkdown: string;
  readonly activePageTokens: number;
  readonly activePageChars: number;
  readonly archivedIndexTokens: number;
  readonly totalProjectionTokens: number;
  readonly archivedChapters: readonly WorkingCanvasChapter[];
  readonly coldStoreNodeCount: number;
  readonly lastEditReceipt: string;
  readonly limits: WorkingCanvasLimits;
  readonly overSoftLimit: boolean;
  readonly disableArchiveNodes: boolean;
}): string {
  const recentChapters = selectRecentArchivedChapters(
    input.archivedChapters,
    RECENT_ARCHIVED_CHAPTERS_CONTEXT_LIMIT,
  );
  const instructions = [
    "[INTERNAL MEMORY CONSOLIDATION — CACHE-SAFE FORK]",
    "You are performing an isolated background memory consolidation pass over the full conversation epoch shown above.",
    "Do NOT reply to the user as a chat turn. Your output is NEVER shown to the user and NEVER enters recentTurns.",
    "Review the entire conversation history above holistically together with the current Active Working Canvas below, and maintain durable memory cleanly in the same language as the conversation.",
    input.meterLine,
    `Workspace & chapter archive architecture: the entire conversation epoch shown above has formally ended, and all verbatim timestamped turns have already been losslessly persisted into the immutable cold store (${input.coldStoreNodeCount} nodes, retrievable via memory_recall). If the current Active Working Canvas still has ample headroom (for example, well below the soft pressure watermark of ${input.limits.softLimitTokens} tokens), prefer maintaining it directly in place with \`replace\` / \`append\` / \`rewrite\` — you do NOT need to invoke \`seal_and_fork\` on every epoch; only call \`seal_and_fork\` when the page becomes crowded or a stage naturally concludes and needs fresh headroom. When you invoke \`seal_and_fork\`, it losslessly seals ALL existing content currently on the Active Working Canvas together with the developments being wrapped up now into \`working_canvas_chapters\` and pins its \`chapterSummary\` automatically in the read-only \`Archived Chapters\` index at the top of the canvas, then opens a clean new page. Therefore, \`chapterSummary\` MUST cover the complete continuous time span from the end of the latest entry in \`archivedChapters\` (or, if no chapter is archived yet and you are creating Ch.1, starting from the earliest date/conversation recorded on the current Active Working Canvas) up through this seal — NEVER summarize only the newly arrived epoch while omitting earlier history already on the active page. Keep \`chapterSummary\` to 1–2 complete, concise sentences (recommended <= ${DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS} tokens, with exact start/end dates and core event anchors) so it avoids truncation. Because sealed history is preserved in full in the chapter archive and cold store, developments from the sealed span can be absorbed into \`chapterSummary\` while keeping \`carryOverMarkdown\` as a light fresh start carrying only concise current core state and open threads (physical start ceiling: ${input.limits.forkCarryOverMaxTokens} tokens).`,
    `Objective limits: active page comfortable target ${input.limits.targetTokens} tokens | soft pressure watermark ${input.limits.softLimitTokens} tokens | physical safety valve ${input.limits.hardLimitTokens} tokens | new-page fork start limit ${input.limits.forkCarryOverMaxTokens} tokens | chapterSummary recommended <= ${DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS} tokens (1–2 complete concise sentences with exact start/end dates and core event anchors).`,
    ...(input.overSoftLimit
      ? [
          `[Capacity Meter Notice] The active working canvas page is above the soft pressure watermark (${input.limits.softLimitTokens} tokens). You may reorganize in place with \`rewrite\` or losslessly seal this page and start a light new page (<= ${input.limits.forkCarryOverMaxTokens} tokens) with \`seal_and_fork\`.`,
        ]
      : []),
    input.disableArchiveNodes
      ? "Note: verbatim cold-store archival is handled separately for this run; leave `archiveNodes` as `[]` and focus on `canvasEdits` and `annotateNodes`."
      : "Never fabricate facts: every `archiveNodes[i].evidenceQuote` must be a verbatim contiguous substring of a user message above.",
    "Output ONLY one valid JSON object at the end of your response matching this exact schema (do NOT rename keys):",
    `\`\`\`json\n{"canvasEdits":[{"op":"append","newText":"..."} | {"op":"replace","oldText":"exact substring from currentCanvas.markdown","newText":"..."} | {"op":"rewrite","content":"full reorganized active-page markdown"} | {"op":"seal_and_fork","chapterSummary":"1-2 complete concise sentences (recommended <= ${DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS} tokens) with exact start/end dates and core event anchors covering the full continuous span from the end of the last archived chapter (or earliest date on currentCanvas for Ch.1) through this seal","carryOverMarkdown":"light fresh active-page start (<= fork_start_limit tokens)"}],"referencedNodeIdsToAdd":[],"archiveNodes":[],"annotateNodes":[{"targetNodeId":"existingNodeId","note":"evolution/clarification note"}]}\n\`\`\``,
    "Current memory state payload:",
    JSON.stringify({
      meter: input.meterLine,
      sessionTimestamp: input.nowIso,
      coldStoreNodeCount: input.coldStoreNodeCount,
      archivedChapterCount: input.archivedChapters.length,
      archivedIndexTokens: input.archivedIndexTokens,
      totalProjectionTokens: input.totalProjectionTokens,
      lastEditReceipt: input.lastEditReceipt,
      ...(recentChapters.length > 0 ? { archivedChapters: recentChapters } : {}),
      currentCanvas: {
        pageNumber: input.archivedChapters.length + 1,
        markdown: input.activePageMarkdown,
        activePageTokens: input.activePageTokens,
        charCount: input.activePageChars,
        remainingSafetyValveTokens: Math.max(0, input.limits.hardLimitTokens - input.activePageTokens),
        targetTokens: input.limits.targetTokens,
        softLimitTokens: input.limits.softLimitTokens,
        hardLimitTokens: input.limits.hardLimitTokens,
        forkCarryOverMaxTokens: input.limits.forkCarryOverMaxTokens,
        overSoftLimit: input.overSoftLimit,
      },
    }),
  ];
  return instructions.join("\n\n");
}

/**
 * 合并构造期信号与单次调用信号；任一中止即触发合并信号中止，便于 Fail-Closed 优雅退出。
 */
function combineAbortSignals(
  parentSignal: AbortSignal | undefined,
  callSignal: AbortSignal | undefined,
): { readonly signal?: AbortSignal; readonly cleanup: () => void } {
  if (parentSignal === undefined && callSignal === undefined) {
    return { cleanup: () => undefined };
  }
  if (parentSignal === undefined) {
    return { signal: callSignal!, cleanup: () => undefined };
  }
  if (callSignal === undefined) {
    return { signal: parentSignal, cleanup: () => undefined };
  }
  const controller = new AbortController();
  const onAbort = (source: AbortSignal): void => {
    if (!controller.signal.aborted) {
      controller.abort(source.reason);
    }
  };
  if (parentSignal.aborted) {
    onAbort(parentSignal);
    return { signal: controller.signal, cleanup: () => undefined };
  }
  if (callSignal.aborted) {
    onAbort(callSignal);
    return { signal: controller.signal, cleanup: () => undefined };
  }
  const onParentAbort = (): void => onAbort(parentSignal);
  const onCallAbort = (): void => onAbort(callSignal);
  parentSignal.addEventListener("abort", onParentAbort, { once: true });
  callSignal.addEventListener("abort", onCallAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      parentSignal.removeEventListener("abort", onParentAbort);
      callSignal.removeEventListener("abort", onCallAbort);
    },
  };
}

/**
 * 同模型 Cache-Safe Fork 全局记忆整理器（V2.2）。
 *
 * 核心不变量：
 * 1. **Wire 层缓存 100% 对齐：** 使用与主 Talker 完全相同的 `talker_chat` 档位、`disableReasoning: true`、
 *    字节一致的 `cacheableSystemPrefix`、`prioritySystemContext`、已提交 `recentTurns` 与 `tools`；
 *    绝不使用会隐式改写系统提示的 `response_format` / `json_schema`；
 * 2. **完整复用 V2.1.3a 画布底座：** 复用 `WorkingCanvasManager`（`seal_and_fork`、`forkCarryOverMaxTokens`、
 *    同源防重守卫、三口径 `[meter]`、最多 1 次轻装重试、双组安全阀遥测与 `working_canvas_chapters` 隔离）与 `MemoryColdStore`；
 * 3. **零污染与 Fail-Closed：** 仅操作画布与冷库，永不写 `BOT_SPOKE`、永不进入 `recentTurns`；
 *    异常/中断/校验失败时零脏写 SQLite。
 */
export class CacheSafeForkConsolidator {
  readonly #llmClient: Pick<LlmClient, "streamChat">;
  readonly #canvasManager: WorkingCanvasManager;
  readonly #coldStore: MemoryColdStore;
  readonly #database: MemoryDatabase | undefined;
  readonly #maxInPlaceShrinkRetries: number;
  readonly #maxForkRetries: number;
  readonly #epochForkCarryOverFallbackTokens: number;
  readonly #now: () => Date;
  readonly #parentSignal: AbortSignal | undefined;
  readonly #onUsage: CacheSafeForkConsolidatorOptions["onUsage"];
  readonly #onExtractionError: CacheSafeForkConsolidatorOptions["onExtractionError"];
  readonly #onCanvasWarning: CacheSafeForkConsolidatorOptions["onCanvasWarning"];

  readonly #lastEditReceipt = new Map<string, string>();
  readonly #sessionTelemetry = new Map<string, MutableForkSessionTelemetry>();

  public constructor(options: CacheSafeForkConsolidatorOptions) {
    this.#llmClient = options.llmClient;
    this.#canvasManager = options.canvasManager;
    this.#coldStore = options.coldStore;
    this.#database = options.database;
    this.#maxInPlaceShrinkRetries = Math.max(
      0,
      Math.floor(options.maxInPlaceShrinkRetries ?? DEFAULT_MAX_IN_PLACE_SHRINK_RETRIES),
    );
    this.#maxForkRetries = Math.max(
      0,
      Math.floor(options.maxForkRetries ?? DEFAULT_EPOCH_FORK_MAX_RETRIES),
    );
    const canvasLimits = options.canvasManager.limits;
    const rawFallback = options.epochForkCarryOverFallbackTokens ?? canvasLimits.softLimitTokens;
    // 物理兜底起步线严格钳制在 [forkCarryOverMaxTokens, hardLimitTokens] 之间，永不突破物理安全阀。
    this.#epochForkCarryOverFallbackTokens = Math.min(
      canvasLimits.hardLimitTokens,
      Math.max(canvasLimits.forkCarryOverMaxTokens, Math.floor(rawFallback)),
    );
    this.#now = options.now ?? (() => new Date());
    this.#parentSignal = options.signal;
    this.#onUsage = options.onUsage;
    this.#onExtractionError = options.onExtractionError;
    this.#onCanvasWarning = options.onCanvasWarning;
  }

  /** 读取指定会话的 Fork 整理累计画布遥测（口径与 V2.1.3a `MemorySidecar.getCanvasTelemetry` 完全一致）。 */
  public getCanvasTelemetry(sessionId: string): CanvasSessionTelemetry {
    const chapterCount = this.#canvasManager.getChapterCount(sessionId);
    const stats = this.#sessionTelemetry.get(sessionId);
    if (stats === undefined) {
      return Object.freeze({
        totalTurns: 0,
        applied: 0,
        compactApplied: 0,
        intentionalNoOp: 0,
        hardLimitRollback: 0,
        replaceMiss: 0,
        schemaFallback: 0,
        inPlaceShrinkRetryTriggered: 0,
        inPlaceShrinkRetryRescued: 0,
        safetyValveForkTriggered: 0,
        safetyValveForkRescued: 0,
        safetyValveRetryCount: 0,
        safetyValveRescuedCount: 0,
        chapterCount,
        voluntaryForkCount: 0,
        safetyValveForkCount: 0,
      });
    }
    return Object.freeze({
      totalTurns: stats.totalTurns,
      applied: stats.applied,
      compactApplied: stats.compactApplied,
      intentionalNoOp: stats.intentionalNoOp,
      hardLimitRollback: stats.hardLimitRollback,
      replaceMiss: stats.replaceMiss,
      schemaFallback: stats.schemaFallback,
      inPlaceShrinkRetryTriggered: stats.inPlaceShrinkRetryTriggered,
      inPlaceShrinkRetryRescued: stats.inPlaceShrinkRetryRescued,
      safetyValveForkTriggered: stats.safetyValveForkTriggered,
      safetyValveForkRescued: stats.safetyValveForkRescued,
      safetyValveRetryCount: stats.inPlaceShrinkRetryTriggered,
      safetyValveRescuedCount: stats.inPlaceShrinkRetryRescued,
      chapterCount,
      voluntaryForkCount: stats.voluntaryForkCount,
      safetyValveForkCount: stats.safetyValveForkRescued,
    });
  }

  /**
   * 执行一次 Cache-Safe Fork 全局整理。
   * 紧跟主 `Talker` 提交落账后调用，立即复用上游 KV Cache 热前缀。
   */
  public async consolidate(input: ForkConsolidateInput): Promise<ForkConsolidationResult> {
    const { signal, cleanup } = combineAbortSignals(this.#parentSignal, input.signal);
    const usageAcc = {
      calls: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cachedPromptTokens: 0,
    };

    const activePageBefore = this.#canvasManager.getActivePageState(input.sessionId);
    const activeMarkdownBefore = activePageBefore?.activeMarkdown ?? "";
    const activeTokensBefore = activePageBefore?.activeTokens ?? 0;
    const activeCharsBefore = activePageBefore?.activeChars ?? 0;
    const chaptersBefore = activePageBefore?.chapters ?? this.#canvasManager.listChapters(input.sessionId);
    const archivedIndexTokensBefore = activePageBefore?.archivedIndexTokens
      ?? (chaptersBefore.length > 0 ? estimateCanvasTokens(renderArchivedChaptersIndex(chaptersBefore)) : 0);
    const totalProjectionTokensBefore = activePageBefore?.totalProjectionTokens
      ?? (activeTokensBefore + archivedIndexTokensBefore);
    const limits = this.#canvasManager.limits;
    const overSoftLimitBefore = activeTokensBefore > limits.softLimitTokens;
    const coldStoreNodeCount = this.#countColdStoreNodes(input.sessionId);
    const lastEditReceipt = this.#lastEditReceipt.get(input.sessionId) ?? "none";

    const finalizeUsage = (): ForkAccumulatedUsage => {
      const hitRate = usageAcc.promptTokens > 0
        ? computeCacheHitRate({
            inputTokens: usageAcc.promptTokens,
            cachedPromptTokens: usageAcc.cachedPromptTokens,
          })
        : undefined;
      return Object.freeze({
        calls: usageAcc.calls,
        promptTokens: usageAcc.promptTokens,
        completionTokens: usageAcc.completionTokens,
        totalTokens: usageAcc.totalTokens,
        cachedPromptTokens: usageAcc.cachedPromptTokens,
        ...(hitRate !== undefined ? { cacheHitRate: hitRate } : {}),
      });
    };

    const invokeForkStream = async (
      trailingMessages: readonly LlmMessage[],
    ): Promise<string> => {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Fork consolidation aborted.");
      }
      let collected = "";
      const stream = this.#llmClient.streamChat({
        profile: "talker_chat",
        disableReasoning: true,
        cacheableSystemPrefix: input.stablePrefix.cacheableSystemPrefix,
        ...(input.stablePrefix.prioritySystemContext !== undefined
          ? { prioritySystemContext: input.stablePrefix.prioritySystemContext }
          : {}),
        // 关键不变量：前段 100% 保留稳定前缀消息数组，仅在最末尾追加整理指令与必要的重试上下文。
        messages: [...input.stablePrefix.messages, ...trailingMessages],
        ...(input.stablePrefix.tools !== undefined ? { tools: input.stablePrefix.tools } : {}),
        temperature: 0,
        maxOutputTokens: Math.max(4_096, limits.hardLimitTokens * 2),
        ...(signal !== undefined ? { signal } : {}),
        onUsage: (u) => {
          usageAcc.calls += 1;
          usageAcc.promptTokens += u.inputTokens ?? 0;
          usageAcc.completionTokens += u.outputTokens ?? 0;
          usageAcc.totalTokens += u.totalTokens ?? ((u.inputTokens ?? 0) + (u.outputTokens ?? 0));
          usageAcc.cachedPromptTokens += u.cachedPromptTokens ?? 0;
          this.#onUsage?.(u);
        },
      });
      for await (const chunk of stream) {
        if (signal?.aborted) {
          throw signal.reason instanceof Error ? signal.reason : new Error("Fork consolidation aborted.");
        }
        collected += chunk;
      }
      return collected;
    };

    try {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Fork consolidation aborted.");
      }

      const meterLine = formatCanvasMeterLine({
        activePageTokens: activeTokensBefore,
        targetTokens: limits.targetTokens,
        hardLimitTokens: limits.hardLimitTokens,
        forkCarryOverMaxTokens: limits.forkCarryOverMaxTokens,
        archivedIndexTokens: archivedIndexTokensBefore,
        archivedChapterCount: chaptersBefore.length,
        totalProjectionTokens: totalProjectionTokensBefore,
        coldStoreNodeCount,
        lastEditReceipt,
      });
      const forkUserMessage = buildForkConsolidationUserMessage({
        meterLine,
        nowIso: this.#now().toISOString(),
        activePageMarkdown: activeMarkdownBefore,
        activePageTokens: activeTokensBefore,
        activePageChars: activeCharsBefore,
        archivedIndexTokens: archivedIndexTokensBefore,
        totalProjectionTokens: totalProjectionTokensBefore,
        archivedChapters: chaptersBefore,
        coldStoreNodeCount,
        lastEditReceipt,
        limits,
        overSoftLimit: overSoftLimitBefore,
        disableArchiveNodes: input.disableArchiveNodes ?? false,
      });

      const firstReplyText = await invokeForkStream([
        { role: "user", content: forkUserMessage },
      ]);
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Fork consolidation aborted.");
      }

      const rawPlan = extractTrailingJsonWithSchema(firstReplyText, PlannerOutputDecodeSchema);
      const plan = AutonomousMemoryPlanSchema.parse(rawPlan);

      // 1. 冷库归档（若未禁用）
      const archivedNodeIds: string[] = [];
      const userSource = input.userUtteranceSource
        ?? input.stablePrefix.messages
          .filter((m) => m.role === "user")
          .map((m) => m.content)
          .join("\n");
      const turnIdStr = `fork:${input.triggerSeq}`;

      if (!(input.disableArchiveNodes ?? false)) {
        for (const item of plan.archiveNodes) {
          if (signal?.aborted) break;
          const archived = await this.#coldStore.archiveNode({
            sessionId: input.sessionId,
            content: item.content,
            evidenceQuote: item.evidenceQuote,
            ownUtterance: userSource,
            turnId: turnIdStr,
            createdSeq: input.triggerSeq,
            ...(item.contextBrief !== undefined ? { contextBrief: item.contextBrief } : {}),
            ...(item.eventTime !== undefined ? { eventTime: item.eventTime } : {}),
            ...(item.corroboratesNodeId !== undefined ? { corroboratesNodeId: item.corroboratesNodeId } : {}),
            ...(signal !== undefined ? { signal } : {}),
          });
          if (archived.accepted) {
            archivedNodeIds.push(archived.nodeId);
          }
        }
      }

      // 2. 非破坏性冷库备注
      const annotatedNodeIds: string[] = [];
      for (const item of plan.annotateNodes) {
        if (signal?.aborted) break;
        const added = this.#coldStore.addAnnotation({
          sessionId: input.sessionId,
          targetNodeId: item.targetNodeId,
          note: item.note,
          sourceTurnId: turnIdStr,
          createdSeq: input.triggerSeq,
        });
        if (added !== null) {
          annotatedNodeIds.push(item.targetNodeId);
        }
      }

      // 3. 应用画布编辑（含 V2.1.3a 安全阀原地收缩重试、翻页接管与最多 1 次轻装重试）
      const nodeRefsToAdd = [...plan.referencedNodeIdsToAdd, ...archivedNodeIds];
      const baseTrailing: readonly LlmMessage[] = [
        { role: "user", content: forkUserMessage },
        { role: "assistant", content: firstReplyText },
      ];

      let outcome: CanvasEditOutcome = "intentionalNoOp";
      let canvasUpdated = false;
      let canvasCompacted = false;
      let canvasForked = false;
      let voluntaryForked = false;
      let safetyValveForked = false;
      let chapterCount = chaptersBefore.length;
      let canvasVersion = activePageBefore?.canvasVersion ?? 0;
      let inPlaceShrinkRetryTriggered = 0;
      let inPlaceShrinkRetryRescued = 0;
      let safetyValveForkTriggered = 0;
      let safetyValveForkRescued = 0;
      let receipt = `intentionalNoOp (unchanged at ${activeTokensBefore} tokens)`;

      if (plan.canvasEdits.length > 0) {
        const applied = await this.#applyCanvasWithSafetyValve({
          sessionId: input.sessionId,
          edits: plan.canvasEdits,
          referencedNodeIdsToAdd: nodeRefsToAdd,
          triggerReason: input.triggerReason ?? "epoch_fork_consolidation",
          triggerSeq: input.triggerSeq,
          currentCanvasMarkdown: activeMarkdownBefore,
          currentCanvasVersion: canvasVersion,
          currentTokens: activeTokensBefore,
          existingChapters: chaptersBefore,
          baseTrailing,
          invokeForkStream,
          ...(signal !== undefined ? { signal } : {}),
        });
        outcome = applied.outcome;
        canvasUpdated = applied.changed;
        canvasCompacted = applied.isCompact;
        canvasForked = applied.forked;
        voluntaryForked = applied.voluntaryForked;
        safetyValveForked = applied.safetyValveForked;
        chapterCount = applied.chapterCount;
        canvasVersion = applied.canvasVersion;
        inPlaceShrinkRetryTriggered = applied.inPlaceShrinkRetryTriggered;
        inPlaceShrinkRetryRescued = applied.inPlaceShrinkRetryRescued;
        safetyValveForkTriggered = applied.safetyValveForkTriggered;
        safetyValveForkRescued = applied.safetyValveForkRescued;
        receipt = applied.receipt;
      } else if (nodeRefsToAdd.length > 0) {
        this.#canvasManager.applyEdits({
          sessionId: input.sessionId,
          edits: [],
          referencedNodeIdsToAdd: nodeRefsToAdd,
          triggerReason: input.triggerReason ?? "epoch_fork_consolidation",
          triggerSeq: input.triggerSeq,
        });
      }

      this.#lastEditReceipt.set(input.sessionId, receipt);
      this.#recordSessionTelemetry(input.sessionId, {
        outcome,
        isCompact: canvasCompacted,
        inPlaceShrinkRetryTriggered,
        inPlaceShrinkRetryRescued,
        safetyValveForkTriggered,
        safetyValveForkRescued,
        voluntaryForked,
      });

      const workingCanvas = this.#canvasManager.getCurrentSnapshot(input.sessionId);
      const ok = outcome === "applied" || outcome === "intentionalNoOp";
      return Object.freeze({
        ok,
        sessionId: input.sessionId,
        canvasVersion,
        canvasUpdated,
        canvasCompacted,
        canvasForked,
        voluntaryForked,
        safetyValveForked,
        chapterCount,
        canvasOutcome: outcome,
        archivedNodeIds: Object.freeze(archivedNodeIds),
        annotatedNodeIds: Object.freeze(annotatedNodeIds),
        inPlaceShrinkRetryTriggered,
        inPlaceShrinkRetryRescued,
        safetyValveForkTriggered,
        safetyValveForkRescued,
        receipt,
        usage: finalizeUsage(),
        ...(workingCanvas !== undefined ? { workingCanvas } : {}),
      });
    } catch (error) {
      this.#reportExtractionError(error);
      const receipt = `schemaFallback (fork consolidation aborted/failed; canvas unchanged at ${activeTokensBefore} tokens)`;
      this.#lastEditReceipt.set(input.sessionId, receipt);
      this.#recordSessionTelemetry(input.sessionId, {
        outcome: "schemaFallback",
        isCompact: false,
        inPlaceShrinkRetryTriggered: 0,
        inPlaceShrinkRetryRescued: 0,
        safetyValveForkTriggered: 0,
        safetyValveForkRescued: 0,
        voluntaryForked: false,
      });
      const workingCanvas = this.#canvasManager.getCurrentSnapshot(input.sessionId);
      return Object.freeze({
        ok: false,
        sessionId: input.sessionId,
        canvasVersion: activePageBefore?.canvasVersion ?? 0,
        canvasUpdated: false,
        canvasCompacted: false,
        canvasForked: false,
        voluntaryForked: false,
        safetyValveForked: false,
        chapterCount: chaptersBefore.length,
        canvasOutcome: "schemaFallback",
        archivedNodeIds: Object.freeze([]),
        annotatedNodeIds: Object.freeze([]),
        inPlaceShrinkRetryTriggered: 0,
        inPlaceShrinkRetryRescued: 0,
        safetyValveForkTriggered: 0,
        safetyValveForkRescued: 0,
        receipt,
        usage: finalizeUsage(),
        ...(workingCanvas !== undefined ? { workingCanvas } : {}),
      });
    } finally {
      cleanup();
    }
  }

  /**
   * 复用 V2.1.3a 画布安全阀两级自救，同时让重试继续沿着同一个 Fork 热前缀末尾追加反馈消息：
   * - 路径 A（`fork_carry_over_limit_exceeded`）：最多 1 次轻装精简重试；
   * - 路径 B（`hard_limit_exceeded`）：最多 `maxInPlaceShrinkRetries` 次原地收缩重试 → 1 次安全阀翻页接管（含最多 1 次轻装重试）；
   * - 仍超限时 Fail-Closed 整体回滚，SQLite 零脏写。
   */
  async #applyCanvasWithSafetyValve(input: {
    readonly sessionId: string;
    readonly edits: AutonomousMemoryPlan["canvasEdits"];
    readonly referencedNodeIdsToAdd: readonly string[];
    readonly triggerReason: string;
    readonly triggerSeq: number;
    readonly currentCanvasMarkdown: string;
    readonly currentCanvasVersion: number;
    readonly currentTokens: number;
    readonly existingChapters: readonly WorkingCanvasChapter[];
    readonly baseTrailing: readonly LlmMessage[];
    readonly invokeForkStream: (trailingMessages: readonly LlmMessage[]) => Promise<string>;
    readonly signal?: AbortSignal;
  }) {
    const first = this.#canvasManager.applyEdits({
      sessionId: input.sessionId,
      edits: input.edits,
      referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
      triggerReason: input.triggerReason,
      triggerSeq: input.triggerSeq,
    });

    if (first.ok) {
      if (!first.changed) {
        return {
          outcome: "intentionalNoOp" as CanvasEditOutcome,
          changed: false,
          isCompact: false,
          forked: false,
          voluntaryForked: false,
          safetyValveForked: false,
          chapterCount: first.chapterCount,
          canvasVersion: first.snapshot.canvasVersion,
          inPlaceShrinkRetryTriggered: 0,
          inPlaceShrinkRetryRescued: 0,
          safetyValveForkTriggered: 0,
          safetyValveForkRescued: 0,
          receipt: `intentionalNoOp (unchanged at ${first.nextTokens} tokens)`,
        };
      }
      if (first.forked) {
        const chIdx = first.sealedChapter?.chapterIndex ?? first.chapterCount;
        return {
          outcome: "applied" as CanvasEditOutcome,
          changed: true,
          isCompact: false,
          forked: true,
          voluntaryForked: true,
          safetyValveForked: false,
          chapterCount: first.chapterCount,
          canvasVersion: first.snapshot.canvasVersion,
          inPlaceShrinkRetryTriggered: 0,
          inPlaceShrinkRetryRescued: 0,
          safetyValveForkTriggered: 0,
          safetyValveForkRescued: 0,
          receipt: formatForkReceipt(chIdx, first.prevTokens, first.nextTokens),
        };
      }
      return {
        outcome: "applied" as CanvasEditOutcome,
        changed: true,
        isCompact: first.isCompact,
        forked: false,
        voluntaryForked: false,
        safetyValveForked: false,
        chapterCount: first.chapterCount,
        canvasVersion: first.snapshot.canvasVersion,
        inPlaceShrinkRetryTriggered: 0,
        inPlaceShrinkRetryRescued: 0,
        safetyValveForkTriggered: 0,
        safetyValveForkRescued: 0,
        receipt: `applied (${first.prevTokens} -> ${first.nextTokens} tokens)`,
      };
    }

    if (first.reason === "old_text_not_found") {
      this.#reportCanvasWarning("Fork canvas edit rejected (replaceMiss): oldText not found in current active page.");
      return {
        outcome: "replaceMiss" as CanvasEditOutcome,
        changed: false,
        isCompact: false,
        forked: false,
        voluntaryForked: false,
        safetyValveForked: false,
        chapterCount: input.existingChapters.length,
        canvasVersion: input.currentCanvasVersion,
        inPlaceShrinkRetryTriggered: 0,
        inPlaceShrinkRetryRescued: 0,
        safetyValveForkTriggered: 0,
        safetyValveForkRescued: 0,
        receipt: `replaceMiss (oldText not found in current active page; unchanged at ${input.currentTokens} tokens)`,
      };
    }

    if (first.reason === "duplicate_chapter_rejected") {
      this.#reportCanvasWarning(
        `Fork seal_and_fork rejected (duplicate_chapter_rejected by ${first.duplicateBy}, existing Ch.${first.existingChapterIndex}).`,
      );
      return {
        outcome: "intentionalNoOp" as CanvasEditOutcome,
        changed: false,
        isCompact: false,
        forked: false,
        voluntaryForked: false,
        safetyValveForked: false,
        chapterCount: input.existingChapters.length,
        canvasVersion: input.currentCanvasVersion,
        inPlaceShrinkRetryTriggered: 0,
        inPlaceShrinkRetryRescued: 0,
        safetyValveForkTriggered: 0,
        safetyValveForkRescued: 0,
        receipt: `duplicate_chapter_skipped (already archived as Ch.${first.existingChapterIndex}; unchanged at ${input.currentTokens} tokens)`,
      };
    }

    const limits = this.#canvasManager.limits;
    /**
     * 大跨度 Epoch `seal_and_fork` 轻装精简重试循环（V2.2a）：
     * - 最多执行 `maxForkRetries`（默认 2）次原地精简，每次携带上一版超限草稿全文与精确 `overByTokens`；
     * - 反馈明确客观架构事实：整段 Epoch 已完结且原文已无损沉入冷库，刚结束 Epoch 进展可归入 `chapterSummary`，
     *   新页 `carryOverMarkdown` 仅需保留当前核心状态与未完结线索轻装起步；
     * - 第 1 次轻装重试仍严格校验 `<= forkCarryOverMaxTokens (1000)`；
     * - 仅在第 2 次（末次）轻装重试返回时允许 `<= epochForkCarryOverFallbackTokens (默认 softLimitTokens = 1200)` 落盘，
     *   避免擦边球导致整段 5-Session 画布更新蒸发；若仍超过兜底线或 `hardLimitTokens`，依然严格 Fail-Closed 回滚。
     */
    const runLightStartTrimLoop = async (params: {
      readonly trailing: readonly LlmMessage[];
      readonly proposedTokens: number;
      readonly limitTokens: number;
      readonly overByTokens: number;
      readonly overLimitCarryOverMarkdown: string;
      readonly attemptedChapterSummary: string;
    }) => {
      const nextChapterIndex = input.existingChapters.length + 1;
      let currentTrailing: LlmMessage[] = [...params.trailing];
      let currentProposedTokens = params.proposedTokens;
      let currentOverByTokens = params.overByTokens;
      let currentDraft = params.overLimitCarryOverMarkdown;
      let currentSummary = params.attemptedChapterSummary;

      for (let attempt = 1; attempt <= this.#maxForkRetries; attempt += 1) {
        if (input.signal?.aborted) break;
        const targetLimitTokens = limits.forkCarryOverMaxTokens;
        // V2.2b：轻装重试反馈同步明确完整连续时间跨度（上一章终点或 Ch.1 时从当前活跃页最早日期算起）与 chapterSummary <= 110 tokens 预算。
        const feedback = [
          `[fork_start_limit] carry_over: ${currentProposedTokens} tokens, new_page_start_limit: ${targetLimitTokens} tokens, over_by: ${currentOverByTokens} tokens (attempt ${attempt}/${this.#maxForkRetries}) | sealing_as_chapter: Ch.${nextChapterIndex}`,
          `Your \`seal_and_fork\` \`carryOverMarkdown\` exceeded the physical new-page start ceiling (${targetLimitTokens} tokens) and was rolled back. Remember: the entire conversation epoch above has formally ended and all raw turns are already losslessly preserved in the cold store. \`seal_and_fork\` seals all existing content on the current Active Working Canvas plus the developments being wrapped up now as Ch.${nextChapterIndex}, so finished developments can be absorbed into \`chapterSummary\` — you do NOT need to copy multi-session history into \`carryOverMarkdown\`. Condense \`carryOverMarkdown\` into a light fresh start carrying only concise current core state and open threads, strictly within ${targetLimitTokens} tokens (aiming below ~${Math.floor(targetLimitTokens * 0.8)} tokens). Write \`chapterSummary\` as 1–2 complete, concise sentences (recommended <= ${DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS} tokens, with exact start/end dates and core event anchors) covering the complete continuous time span from the end of the latest entry in \`archivedChapters\` (or, when creating Ch.1 with no prior archived chapter, starting from the earliest date/conversation recorded on the current Active Working Canvas) up through this seal — never omit earlier history already on the active page.`,
          'Output ONLY one valid JSON object: {"canvasEdits":[{"op":"seal_and_fork","chapterSummary":"...","carryOverMarkdown":"..."}]}',
          JSON.stringify({
            attemptedChapterSummary: currentSummary,
            overLimitCarryOverMarkdown: currentDraft,
          }),
        ].join("\n\n");

        const reply = await input.invokeForkStream([
          ...currentTrailing,
          { role: "user", content: feedback },
        ]);
        currentTrailing = [
          ...currentTrailing,
          { role: "user", content: feedback },
          { role: "assistant", content: reply },
        ];
        const parsed = extractTrailingJsonWithSchema(reply, ForkHandoffPlanSchema);
        // 仅在末次轻装重试（且至少为第 2 次重试）启用 Epoch 专属物理兜底起步线（默认 softLimitTokens = 1200）；
        // 首轮与第 1 次轻装重试依然严格校验 `<= forkCarryOverMaxTokens (1000)`。
        const useEpochFallbackLimit = attempt === this.#maxForkRetries && attempt >= 2;
        const applied = this.#canvasManager.applyEdits({
          sessionId: input.sessionId,
          edits: parsed.canvasEdits,
          referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
          triggerReason: "FORK",
          triggerSeq: input.triggerSeq,
          ...(useEpochFallbackLimit
            ? { forkCarryOverLimitOverrideTokens: this.#epochForkCarryOverFallbackTokens }
            : {}),
        });

        if (applied.ok) {
          return {
            applied,
            attempt,
            usedFallbackCeiling: useEpochFallbackLimit && applied.nextTokens > limits.forkCarryOverMaxTokens,
            lastProposedTokens: applied.nextTokens,
          } as const;
        }
        if (applied.reason === "fork_carry_over_limit_exceeded") {
          currentProposedTokens = applied.proposedTokens;
          currentOverByTokens = Math.max(1, applied.proposedTokens - limits.forkCarryOverMaxTokens);
          currentDraft = applied.attemptedContent;
          currentSummary = applied.attemptedChapterSummary;
          continue;
        }
        // 其他非起步上限拒写（如 duplicate_chapter_rejected / hard_limit_exceeded）直接结束重试循环。
        return {
          applied,
          attempt,
          usedFallbackCeiling: false,
          lastProposedTokens: currentProposedTokens,
        } as const;
      }

      return {
        applied: undefined,
        attempt: this.#maxForkRetries,
        usedFallbackCeiling: false,
        lastProposedTokens: currentProposedTokens,
      } as const;
    };

    // 路径 A：主动 `seal_and_fork` 超过 `forkCarryOverMaxTokens` → 最多 `maxForkRetries`（默认 2）次轻装重试。
    if (first.reason === "fork_carry_over_limit_exceeded") {
      let lastProposed = first.proposedTokens;
      try {
        const trimResult = await runLightStartTrimLoop({
          trailing: input.baseTrailing,
          proposedTokens: first.proposedTokens,
          limitTokens: first.limitTokens,
          overByTokens: first.overByTokens,
          overLimitCarryOverMarkdown: first.attemptedContent,
          attemptedChapterSummary: first.attemptedChapterSummary,
        });
        lastProposed = trimResult.lastProposedTokens;
        if (trimResult.applied?.ok && trimResult.applied.changed) {
          const slimmed = trimResult.applied;
          const chIdx = slimmed.sealedChapter?.chapterIndex ?? slimmed.chapterCount;
          const tag = trimResult.usedFallbackCeiling
            ? ` [after light-start trim #${trimResult.attempt}, epoch fallback <= ${this.#epochForkCarryOverFallbackTokens}]`
            : ` [after light-start trim #${trimResult.attempt}]`;
          return {
            outcome: "applied" as CanvasEditOutcome,
            changed: true,
            isCompact: false,
            forked: slimmed.forked,
            voluntaryForked: false,
            safetyValveForked: slimmed.forked,
            chapterCount: slimmed.chapterCount,
            canvasVersion: slimmed.snapshot.canvasVersion,
            inPlaceShrinkRetryTriggered: 0,
            inPlaceShrinkRetryRescued: 0,
            safetyValveForkTriggered: 1,
            safetyValveForkRescued: 1,
            receipt: formatForkReceipt(chIdx, slimmed.prevTokens, slimmed.nextTokens, tag),
          };
        }
      } catch (error) {
        this.#reportExtractionError(error);
      }

      this.#reportCanvasWarning(
        `Fork seal_and_fork light-start retries exhausted (${this.#maxForkRetries} attempts, last carry_over ${lastProposed}, start_limit ${first.limitTokens}, fallback ${this.#epochForkCarryOverFallbackTokens}); rolled back.`,
      );
      return {
        outcome: "hardLimitRollback" as CanvasEditOutcome,
        changed: false,
        isCompact: false,
        forked: false,
        voluntaryForked: false,
        safetyValveForked: false,
        chapterCount: input.existingChapters.length,
        canvasVersion: input.currentCanvasVersion,
        inPlaceShrinkRetryTriggered: 0,
        inPlaceShrinkRetryRescued: 0,
        safetyValveForkTriggered: 1,
        safetyValveForkRescued: 0,
        receipt: `hardLimitRollback (carry_over ${lastProposed} > limits ${first.limitTokens}/${this.#epochForkCarryOverFallbackTokens} after ${this.#maxForkRetries} light-start retries; rolled back to ${input.currentTokens} tokens)`,
      };
    }

    // 路径 B：常规编辑超过 `hardLimitTokens` → 一级原地收缩重试 → 二级安全阀翻页接管（含最多 1 次轻装重试）。
    let trailing: LlmMessage[] = [...input.baseTrailing];
    let proposedContent = first.attemptedContent;
    let proposedTokens = first.currentTokens;
    let excessTokens = first.excessTokens;
    let inPlaceShrinkTriggered = 0;

    for (let attempt = 1; attempt <= this.#maxInPlaceShrinkRetries; attempt += 1) {
      if (input.signal?.aborted) break;
      inPlaceShrinkTriggered += 1;
      const feedback = [
        `[safety_valve] proposed: ${proposedTokens} tokens, safety_valve: ${limits.hardLimitTokens} tokens, over_by: ${excessTokens} tokens (attempt ${attempt}/${this.#maxInPlaceShrinkRetries})`,
        `Condense your proposed active page in place with \`rewrite\` below ${limits.hardLimitTokens} tokens (target ~${limits.targetTokens} tokens), OR use \`seal_and_fork\` with a light fresh \`carryOverMarkdown\` (<= ${limits.forkCarryOverMaxTokens} tokens).`,
        'Output ONLY one valid JSON object: {"canvasEdits":[{"op":"rewrite","content":"..."}]} or {"canvasEdits":[{"op":"seal_and_fork","chapterSummary":"...","carryOverMarkdown":"..."}]}',
      ].join("\n\n");

      try {
        const reply = await input.invokeForkStream([
          ...trailing,
          { role: "user", content: feedback },
        ]);
        trailing = [
          ...trailing,
          { role: "user", content: feedback },
          { role: "assistant", content: reply },
        ];
        const retryPlan = extractTrailingJsonWithSchema(reply, CompactionPlanSchema);
        const retried = this.#canvasManager.applyEdits({
          sessionId: input.sessionId,
          edits: retryPlan.canvasEdits,
          referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
          triggerReason: "COMPACT",
          triggerSeq: input.triggerSeq,
        });

        if (retried.ok) {
          if (!retried.changed) {
            return {
              outcome: "intentionalNoOp" as CanvasEditOutcome,
              changed: false,
              isCompact: false,
              forked: false,
              voluntaryForked: false,
              safetyValveForked: false,
              chapterCount: retried.chapterCount,
              canvasVersion: retried.snapshot.canvasVersion,
              inPlaceShrinkRetryTriggered: inPlaceShrinkTriggered,
              inPlaceShrinkRetryRescued: 1,
              safetyValveForkTriggered: 0,
              safetyValveForkRescued: 0,
              receipt: `intentionalNoOp (unchanged at ${retried.nextTokens} tokens after safety_valve retry #${attempt})`,
            };
          }
          if (retried.forked) {
            const chIdx = retried.sealedChapter?.chapterIndex ?? retried.chapterCount;
            return {
              outcome: "applied" as CanvasEditOutcome,
              changed: true,
              isCompact: false,
              forked: true,
              voluntaryForked: false,
              safetyValveForked: true,
              chapterCount: retried.chapterCount,
              canvasVersion: retried.snapshot.canvasVersion,
              inPlaceShrinkRetryTriggered: inPlaceShrinkTriggered,
              inPlaceShrinkRetryRescued: 0,
              safetyValveForkTriggered: 1,
              safetyValveForkRescued: 1,
              receipt: formatForkReceipt(chIdx, retried.prevTokens, retried.nextTokens, ` [safety_valve retry #${attempt}]`),
            };
          }
          return {
            outcome: "applied" as CanvasEditOutcome,
            changed: true,
            isCompact: true,
            forked: false,
            voluntaryForked: false,
            safetyValveForked: false,
            chapterCount: retried.chapterCount,
            canvasVersion: retried.snapshot.canvasVersion,
            inPlaceShrinkRetryTriggered: inPlaceShrinkTriggered,
            inPlaceShrinkRetryRescued: 1,
            safetyValveForkTriggered: 0,
            safetyValveForkRescued: 0,
            receipt: `applied (${retried.prevTokens} -> ${retried.nextTokens} tokens, rescued on safety_valve retry #${attempt})`,
          };
        }

        if (retried.reason === "hard_limit_exceeded") {
          proposedContent = retried.attemptedContent;
          proposedTokens = retried.currentTokens;
          excessTokens = retried.excessTokens;
        } else if (retried.reason === "fork_carry_over_limit_exceeded") {
          proposedContent = retried.attemptedContent;
          proposedTokens = retried.proposedTokens;
          excessTokens = retried.overByTokens;
        }
      } catch (error) {
        this.#reportExtractionError(error);
      }
    }

    // 二级自救：安全阀翻页接管
    let safetyValveForkTriggered = 0;
    if (input.currentCanvasMarkdown.trim().length > 0 && !(input.signal?.aborted ?? false)) {
      safetyValveForkTriggered = 1;
      const nextChapterIndex = input.existingChapters.length + 1;
      // V2.2b：安全阀翻页接管同步强调覆盖当前活跃页全部既有历史（含 Ch.1 最早日期）与 chapterSummary 预算。
      const feedback = [
        `[safety_valve_fork] active_page_full (${input.currentTokens} tokens), over_limit_draft: ${proposedTokens}/${limits.hardLimitTokens} tokens (over_by: ${excessTokens}) | sealing_as_chapter: Ch.${nextChapterIndex} | new_page_start_limit: ${limits.forkCarryOverMaxTokens} tokens`,
        `The entire conversation epoch above has formally ended and all raw turns are losslessly preserved in the cold store. Seal ALL existing content on the current active page (\`pageToSealMarkdown\`) together with the developments being wrapped up now as Ch.${nextChapterIndex} (absorbing finished developments into \`chapterSummary\`) and start Page ${nextChapterIndex + 1} with a light fresh \`carryOverMarkdown\` carrying only concise current core state and open threads, strictly <= ${limits.forkCarryOverMaxTokens} tokens. Write \`chapterSummary\` as 1–2 complete, concise sentences (recommended <= ${DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS} tokens, with exact start/end dates and core event anchors) covering the complete continuous time span from the end of the latest entry in \`archivedChapters\` (or, when creating Ch.1 with no prior archived chapter, starting from the earliest date/conversation recorded on \`pageToSealMarkdown\`) up through this seal — never omit earlier history on the active page.`,
        'Output ONLY one valid JSON object: {"canvasEdits":[{"op":"seal_and_fork","chapterSummary":"...","carryOverMarkdown":"..."}]}',
        JSON.stringify({ pageToSealMarkdown: input.currentCanvasMarkdown, overLimitDraftMarkdown: proposedContent }),
      ].join("\n\n");

      try {
        const reply = await input.invokeForkStream([
          ...trailing,
          { role: "user", content: feedback },
        ]);
        trailing = [
          ...trailing,
          { role: "user", content: feedback },
          { role: "assistant", content: reply },
        ];
        const forkPlan = extractTrailingJsonWithSchema(reply, ForkHandoffPlanSchema);
        const forkApplied = this.#canvasManager.applyEdits({
          sessionId: input.sessionId,
          edits: forkPlan.canvasEdits,
          referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
          triggerReason: "FORK",
          triggerSeq: input.triggerSeq,
        });

        if (forkApplied.ok && forkApplied.changed) {
          const chIdx = forkApplied.sealedChapter?.chapterIndex ?? forkApplied.chapterCount;
          return {
            outcome: "applied" as CanvasEditOutcome,
            changed: true,
            isCompact: false,
            forked: forkApplied.forked,
            voluntaryForked: false,
            safetyValveForked: forkApplied.forked,
            chapterCount: forkApplied.chapterCount,
            canvasVersion: forkApplied.snapshot.canvasVersion,
            inPlaceShrinkRetryTriggered: inPlaceShrinkTriggered,
            inPlaceShrinkRetryRescued: 0,
            safetyValveForkTriggered,
            safetyValveForkRescued: 1,
            receipt: formatForkReceipt(chIdx, forkApplied.prevTokens, forkApplied.nextTokens, " [safety_valve takeover]"),
          };
        }

        if (
          !forkApplied.ok
          && forkApplied.reason === "fork_carry_over_limit_exceeded"
          && !(input.signal?.aborted ?? false)
        ) {
          const trimResult = await runLightStartTrimLoop({
            trailing,
            proposedTokens: forkApplied.proposedTokens,
            limitTokens: forkApplied.limitTokens,
            overByTokens: forkApplied.overByTokens,
            overLimitCarryOverMarkdown: forkApplied.attemptedContent,
            attemptedChapterSummary: forkApplied.attemptedChapterSummary,
          });
          if (trimResult.applied?.ok && trimResult.applied.changed) {
            const slimmed = trimResult.applied;
            const chIdx = slimmed.sealedChapter?.chapterIndex ?? slimmed.chapterCount;
            const tag = trimResult.usedFallbackCeiling
              ? ` [safety_valve takeover + light-start trim #${trimResult.attempt}, epoch fallback <= ${this.#epochForkCarryOverFallbackTokens}]`
              : ` [safety_valve takeover + light-start trim #${trimResult.attempt}]`;
            return {
              outcome: "applied" as CanvasEditOutcome,
              changed: true,
              isCompact: false,
              forked: slimmed.forked,
              voluntaryForked: false,
              safetyValveForked: slimmed.forked,
              chapterCount: slimmed.chapterCount,
              canvasVersion: slimmed.snapshot.canvasVersion,
              inPlaceShrinkRetryTriggered: inPlaceShrinkTriggered,
              inPlaceShrinkRetryRescued: 0,
              safetyValveForkTriggered,
              safetyValveForkRescued: 1,
              receipt: formatForkReceipt(chIdx, slimmed.prevTokens, slimmed.nextTokens, tag),
            };
          }
        }
      } catch (error) {
        this.#reportExtractionError(error);
      }
    }

    this.#reportCanvasWarning(
      `Fork canvas safety-valve exhausted (inPlaceRetries=${inPlaceShrinkTriggered}/${this.#maxInPlaceShrinkRetries}, forkTriggered=${safetyValveForkTriggered}); rolled back with zero dirty chapters.`,
    );
    return {
      outcome: "hardLimitRollback" as CanvasEditOutcome,
      changed: false,
      isCompact: false,
      forked: false,
      voluntaryForked: false,
      safetyValveForked: false,
      chapterCount: input.existingChapters.length,
      canvasVersion: input.currentCanvasVersion,
      inPlaceShrinkRetryTriggered: inPlaceShrinkTriggered,
      inPlaceShrinkRetryRescued: 0,
      safetyValveForkTriggered,
      safetyValveForkRescued: 0,
      receipt: `hardLimitRollback (proposed ${proposedTokens} > limits after ${inPlaceShrinkTriggered} in-place retries + ${safetyValveForkTriggered} fork takeover; rolled back to ${input.currentTokens} tokens)`,
    };
  }

  #countColdStoreNodes(sessionId: string): number {
    if (this.#database === undefined) return 0;
    const row = this.#database.prepare(
      "SELECT COUNT(*) AS cnt FROM memory_nodes WHERE session_id = ?",
    ).get(sessionId) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  #recordSessionTelemetry(
    sessionId: string,
    update: {
      readonly outcome: CanvasEditOutcome;
      readonly isCompact: boolean;
      readonly inPlaceShrinkRetryTriggered: number;
      readonly inPlaceShrinkRetryRescued: number;
      readonly safetyValveForkTriggered: number;
      readonly safetyValveForkRescued: number;
      readonly voluntaryForked: boolean;
    },
  ): void {
    let stats = this.#sessionTelemetry.get(sessionId);
    if (stats === undefined) {
      stats = {
        totalTurns: 0,
        applied: 0,
        compactApplied: 0,
        intentionalNoOp: 0,
        hardLimitRollback: 0,
        replaceMiss: 0,
        schemaFallback: 0,
        inPlaceShrinkRetryTriggered: 0,
        inPlaceShrinkRetryRescued: 0,
        safetyValveForkTriggered: 0,
        safetyValveForkRescued: 0,
        voluntaryForkCount: 0,
      };
      this.#sessionTelemetry.set(sessionId, stats);
    }
    stats.totalTurns += 1;
    stats[update.outcome] += 1;
    if (update.outcome === "applied" && update.isCompact) {
      stats.compactApplied += 1;
    }
    stats.inPlaceShrinkRetryTriggered += update.inPlaceShrinkRetryTriggered;
    stats.inPlaceShrinkRetryRescued += update.inPlaceShrinkRetryRescued;
    stats.safetyValveForkTriggered += update.safetyValveForkTriggered;
    stats.safetyValveForkRescued += update.safetyValveForkRescued;
    if (update.voluntaryForked) {
      stats.voluntaryForkCount += 1;
    }
  }

  #reportExtractionError(error: unknown): void {
    try {
      this.#onExtractionError?.(error);
    } catch {
      // 观测回调异常不破坏主链路。
    }
  }

  #reportCanvasWarning(warning: string): void {
    try {
      this.#onCanvasWarning?.(warning);
    } catch {
      // 忽略告警回调异常。
    }
  }
}
