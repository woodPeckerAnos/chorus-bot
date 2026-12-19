import { z } from "zod";
import type {
  CognitiveSidecar,
  ConsolidationStrategy,
  MemoryRecallPayload,
  RecalledMemoryNode,
  WorkingCanvasChapter,
} from "@chorus-bot/contracts";
import { MemoryColdStore } from "./memory-cold-store.js";
import { MemoryDatabase } from "./memory-db.js";
import { MissRecallAuditor } from "./miss-recall-auditor.js";
import { PragmaticTelemetryTracker } from "./pragmatic-telemetry.js";
import { PriorityRuleStore } from "./priority-rule-store.js";
import { estimateCanvasTokens, preprocessForMemory } from "./text.js";
import type {
  CanvasEditOutcome,
  CanvasSessionTelemetry,
  MemoryCommitPatch,
  MemorySidecarOptions,
  MemoryV2MindStateProjection,
} from "./types.js";
import {
  CanvasEditOpSchema,
  DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS,
  renderArchivedChaptersIndex,
  WorkingCanvasManager,
  type WorkingCanvasLimits,
} from "./working-canvas-manager.js";

/** 安全阀超限原地收缩的默认最大重试次数（收敛为 1 次，失败后转入翻页交接，消灭无效拉锯）。 */
export const DEFAULT_MAX_IN_PLACE_SHRINK_RETRIES = 1;

/** @deprecated 兼容旧导出，等价于 `DEFAULT_MAX_IN_PLACE_SHRINK_RETRIES`。 */
export const DEFAULT_MAX_SAFETY_RETRIES = DEFAULT_MAX_IN_PLACE_SHRINK_RETRIES;

/** 注入给模型参考的近期已封存章节目录条数上限（避免长会话目录在 prompt 中无界重复）。 */
export const RECENT_ARCHIVED_CHAPTERS_CONTEXT_LIMIT = 6;

/**
 * Autonomous 记忆整理计划 Schema（严格零语义分类枚举、零修订原因枚举）。
 *
 * 仅提供三个极简原语：
 * 1. `canvasEdits` + `referencedNodeIdsToAdd`：局部编辑、整页重组或翻页归档（`replace` / `append` / `rewrite` / `seal_and_fork`）；
 * 2. `archiveNodes`：向不可变冷库归档新事实（必须带原文 evidenceQuote）；
 * 3. `annotateNodes`：为已有冷库节点追加非破坏性自由备注。
 *
 * Priority 护栏层规则完全不在此 Schema 中，模型无权修改或删除 Priority 层。
 * 保持为纯 `z.object(...)` 以兼容外部 `.pick()` / `.extend()` 派生 Schema。
 */
export const AutonomousMemoryPlanSchema = z.object({
  canvasEdits: z.array(CanvasEditOpSchema).default([]),
  referencedNodeIdsToAdd: z.array(z.string().trim().min(1)).default([]),
  archiveNodes: z.array(z.object({
    content: z.string().trim().min(1).max(600),
    evidenceQuote: z.string().min(1),
    contextBrief: z.string().trim().max(240).optional(),
    eventTime: z.string().trim().max(80).optional(),
    corroboratesNodeId: z.string().trim().min(1).optional(),
  })).default([]),
  annotateNodes: z.array(z.object({
    targetNodeId: z.string().trim().min(1),
    note: z.string().trim().min(1).max(480),
  })).default([]),
});
export type AutonomousMemoryPlan = z.infer<typeof AutonomousMemoryPlanSchema>;

/**
 * 归一化单条原始画布编辑对象：
 * 部分模型在 `json_object` 模式下可能将判别键 `op` 误写成 `type`（例如 `{"type":"seal_and_fork",...}`）。
 * 在不放宽任何内容校验的前提下，仅当缺少 `op` 且存在字符串 `type` 时将其归一化为 `op`。
 */
function normalizeRawCanvasEdit(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return raw;
  }
  const rec = raw as Record<string, unknown>;
  if (rec["op"] === undefined && typeof rec["type"] === "string") {
    return { ...rec, op: rec["type"] };
  }
  return raw;
}

/** 归一化包含 `canvasEdits` 数组的模型原始 JSON 输出，防止 `type`/`op` 键名漂移触发 `schemaFallback`。 */
export function normalizeRawCanvasEditsContainer(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return raw;
  }
  const rec = raw as Record<string, unknown>;
  if (Array.isArray(rec["canvasEdits"])) {
    return {
      ...rec,
      canvasEdits: rec["canvasEdits"].map(normalizeRawCanvasEdit),
    };
  }
  return raw;
}

export const PlannerOutputDecodeSchema = z.preprocess(
  normalizeRawCanvasEditsContainer,
  AutonomousMemoryPlanSchema,
);

export const CompactionPlanSchema = z.preprocess(
  normalizeRawCanvasEditsContainer,
  z.object({
    canvasEdits: z.array(CanvasEditOpSchema).min(1),
  }),
);

const SealAndForkOpSchema = z.object({
  op: z.literal("seal_and_fork"),
  chapterSummary: z.string().trim().min(1),
  carryOverMarkdown: z.string(),
});

/**
 * 翻页交接与轻装精简重试（`chorus_canvas_fork`）专用输出校验器：
 * - 首选格式：`{"canvasEdits":[{"op":"seal_and_fork","chapterSummary":"...","carryOverMarkdown":"..."}]}`；
 * - 容错格式：若模型在 `json_object` 模式下直接顶层输出 `{"op":"seal_and_fork","chapterSummary":"...","carryOverMarkdown":"..."}`
 *   （或用 `type` 代替 `op`），自动归一化为单元素 `canvasEdits` 数组，彻底消灭非必要的解析失败。
 */
export const ForkHandoffPlanSchema = z.preprocess((raw) => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return raw;
  }
  const rec = raw as Record<string, unknown>;
  if (Array.isArray(rec["canvasEdits"])) {
    return {
      ...rec,
      canvasEdits: rec["canvasEdits"].map(normalizeRawCanvasEdit),
    };
  }
  if (
    typeof rec["chapterSummary"] === "string"
    && typeof rec["carryOverMarkdown"] === "string"
  ) {
    return {
      canvasEdits: [
        {
          op: "seal_and_fork",
          chapterSummary: rec["chapterSummary"],
          carryOverMarkdown: rec["carryOverMarkdown"],
        },
      ],
    };
  }
  return raw;
}, z.object({
  canvasEdits: z.array(SealAndForkOpSchema).length(1),
}));

interface MutableCanvasSessionTelemetry {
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

interface SafetyValveApplyOutcome {
  readonly outcome: CanvasEditOutcome;
  readonly changed: boolean;
  readonly isCompact: boolean;
  readonly forked: boolean;
  readonly voluntaryForked: boolean;
  readonly safetyValveForked: boolean;
  readonly chapterCount: number;
  readonly canvasVersion: number;
  readonly prevTokens: number;
  readonly nextTokens: number;
  /** 本轮原地收缩重试触发次数（0..maxInPlaceShrinkRetries）。 */
  readonly inPlaceShrinkRetryTriggered: number;
  /** 本轮原地收缩重试成功救回次数（0 或 1，恒 <= inPlaceShrinkRetryTriggered）。 */
  readonly inPlaceShrinkRetryRescued: number;
  /** 本轮安全阀翻页接管/轻装重试触发次数（0 或 1）。 */
  readonly safetyValveForkTriggered: number;
  /** 本轮安全阀翻页接管/轻装重试成功救回次数（0 或 1，恒 <= safetyValveForkTriggered）。 */
  readonly safetyValveForkRescued: number;
  readonly receipt: string;
}

/** 构造翻页成功后的客观释放量回执，例如：`forked Ch.3 (1910 -> 640 tokens, freed 1270 tokens)`。 */
export function formatForkReceipt(chapterIndex: number, prevTokens: number, nextTokens: number, suffix = ""): string {
  const freed = prevTokens - nextTokens;
  const freedLabel = freed >= 0 ? `freed ${freed} tokens` : `delta +${Math.abs(freed)} tokens`;
  return `forked Ch.${chapterIndex} (${prevTokens} -> ${nextTokens} tokens, ${freedLabel})${suffix}`;
}

/** 提取最近 N 条已封存章节（若总数不足 N 条则返回全量），供模型看清 `Ch.K` 覆盖边界、避免套娃重复摘要。 */
export function selectRecentArchivedChapters(
  chapters: readonly WorkingCanvasChapter[],
  limit: number = RECENT_ARCHIVED_CHAPTERS_CONTEXT_LIMIT,
): readonly { readonly chapterIndex: number; readonly summary: string }[] {
  const slice = chapters.length > limit ? chapters.slice(-limit) : chapters;
  return slice.map((ch) => ({
    chapterIndex: ch.chapterIndex,
    summary: ch.summary,
  }));
}

/**
 * 生成 Freehand 风格的三口径单行客观系统 Meter，同时如实汇报：
 * - `active_page`：当前活跃页本体 Token、舒适目标、安全阀上限与翻页新页起步物理上限；
 * - `archived_index`：上方只读章节目录区的 Token 占用与已封存章节数；
 * - `total_projection`：复合投影总 Token 占用（让模型直观感知目录 + 活跃页的总体量）；
 * - `cold_store`：冷库无损原始节点数；
 * - `last_edit`：上一轮客观编辑/翻页释放量回执。
 * 纯客观数值与事实反馈，不包含任何机械指令或增删规则清单。
 */
export function formatCanvasMeterLine(input: {
  readonly activePageTokens: number;
  readonly targetTokens: number;
  readonly hardLimitTokens: number;
  readonly forkCarryOverMaxTokens: number;
  readonly archivedIndexTokens: number;
  readonly archivedChapterCount: number;
  readonly totalProjectionTokens: number;
  readonly coldStoreNodeCount: number;
  readonly lastEditReceipt: string;
}): string {
  return `[meter] active_page: ${input.activePageTokens} / ${input.targetTokens} target (valve: ${input.hardLimitTokens}, fork_start_limit: ${input.forkCarryOverMaxTokens}) | archived_index: ${input.archivedIndexTokens} tokens (${input.archivedChapterCount} chapters) | total_projection: ${input.totalProjectionTokens} tokens | cold_store: ${input.coldStoreNodeCount} nodes | last_edit: ${input.lastEditReceipt}`;
}

/**
 * 构造 Autonomous Memory Planner 系统提示词（Freehand 范式 + V2.1.3a 轻装 `seal_and_fork` 通道）。
 *
 * 设计约束：
 * 1. 语言中性：自然保持与输入对话一致的语言；
 * 2. 对称原语：提供 `append` / `replace` / `rewrite` / `seal_and_fork`，显式给出精确字段名以防止 `json_object` 键名漂移；
 * 3. 消除“全文搬家”偏置并明确 V2.2b 封存覆盖边界与摘要预算：不给任何语义删除规则清单，仅客观澄清物理架构事实——
 *    `seal_and_fork` 封存当前活跃页所承载的全部既有内容（及本次收尾进展）至 `working_canvas_chapters`、
 *    其 `chapterSummary`（建议 1–2 句完整短句，`<= 110 tokens`，含起止日期与核心事件锚点）须覆盖自上一封存章终点
 *    （创建 `Ch.1` 时从当前活跃页最早日期/对话算起）直至本次封存的完整连续时间跨度；`carryOverMarkdown` 是新页的轻装起步
 *    （物理起步上限 `forkCarryOverMaxTokens`），无需把旧页全文搬家复制过来。
 */
function buildPlannerSystemPrompt(limits: WorkingCanvasLimits, overSoftLimit: boolean): string {
  const lines = [
    "You are the asynchronous Autonomous Memory Planner for Chorus Bot.",
    "Maintain three things: (1) update the bounded Active Working Canvas (`canvasEdits`), (2) archive durable details to the immutable cold store (`archiveNodes`), and (3) append non-destructive annotations to existing cold-store nodes when facts evolve or need clarification (`annotateNodes`).",
    "Language: naturally write and maintain the Working Canvas, chapter summaries, archived notes, and annotations in the same language as the input conversation (do not translate an English conversation into Chinese, or vice versa).",
    "Output strictly valid JSON matching this exact schema (do NOT rename keys):",
    `{"canvasEdits":[{"op":"append","newText":"..."} | {"op":"replace","oldText":"exact substring from currentCanvas.markdown","newText":"..."} | {"op":"rewrite","content":"full reorganized active-page markdown"} | {"op":"seal_and_fork","chapterSummary":"1-2 complete concise sentences (recommended <= ${DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS} tokens) with exact start/end dates and core event anchors covering the full continuous span from the end of the last archived chapter (or earliest date on currentCanvas for Ch.1) through this seal","carryOverMarkdown":"fresh light active-page start (<= fork_start_limit tokens) without copying the full old page"}],"referencedNodeIdsToAdd":["nodeId"],"archiveNodes":[{"content":"...","evidenceQuote":"verbatim substring from userText","contextBrief":"optional","eventTime":"optional","corroboratesNodeId":"optional"}],"annotateNodes":[{"targetNodeId":"existingNodeId","note":"evolution/clarification note"}]}`,
    "Field reminders: `append` and `replace` use `newText`; `rewrite` uses `content` (replacing ONLY the current active page atomically); `seal_and_fork` uses exact fields `op` (\"seal_and_fork\"), `chapterSummary`, and `carryOverMarkdown`; `replace.oldText` must match `currentCanvas.markdown` verbatim (any `archivedChapters` are read-only and cannot be targeted by `replace`); `annotateNodes` uses `targetNodeId`.",
    "Never fabricate facts the user did not say: every `archiveNodes[i].evidenceQuote` must be a verbatim contiguous substring of `userText` (never bot replies or quoted blocks).",
    "Skip pure filler, jokes, or meta-chatter about the bot with no lasting value; output empty arrays [] when nothing warrants an update.",
    `Workspace, chapter archive & cold-store architecture: the immutable cold store losslessly preserves all timestamped verbatim records (\`cold_store\` count in \`meter\`) retrievable via \`memory_recall\`. When you invoke \`seal_and_fork\`, all existing content currently on the active page (together with the developments being wrapped up now) is losslessly archived into \`working_canvas_chapters\` and its \`chapterSummary\` is pinned automatically in the read-only \`Archived Chapters\` index at the top of the canvas. Therefore, \`carryOverMarkdown\` is a light fresh start for the new active page (physical start ceiling: ${limits.forkCarryOverMaxTokens} tokens) — there is no need to copy the full previous page over. Write \`chapterSummary\` as 1–2 complete concise sentences (recommended <= ${DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS} tokens, with exact start/end dates and core event anchors) covering the full continuous time span from the end of the latest entry in \`archivedChapters\` (or, if no chapter is archived yet and you are creating Ch.1, starting from the earliest date/conversation recorded on the current active page) up through this seal, without omitting earlier history on the active page or repeating earlier chapters.`,
    `Objective meter reference: active page comfortable target ${limits.targetTokens} tokens | soft pressure watermark ${limits.softLimitTokens} tokens | physical safety valve ${limits.hardLimitTokens} tokens | new-page fork start limit ${limits.forkCarryOverMaxTokens} tokens | chapterSummary recommended <= ${DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS} tokens. All valid edits within ${limits.hardLimitTokens} tokens are accepted as-is; valid \`seal_and_fork\` transitions require \`carryOverMarkdown <= ${limits.forkCarryOverMaxTokens}\` tokens so each new page frees at least half of its growth headroom.`,
    "Check `meter` in the user payload for live `active_page`, `archived_index`, `total_projection`, `cold_store`, and `last_edit` readings, and check `archivedChapters` (recent archived chapters) to see what time span is already indexed.",
    "Priority-layer directives are managed separately by the system guardrail; you have no write access to them and need not duplicate them on the canvas.",
    "If `missedRecallCandidates` is present in the input, the user corrected or reiterated an older cold-store record not covered by the canvas: promote the relevant clue onto the active canvas and include its `nodeId` in `referencedNodeIdsToAdd`.",
  ];
  if (overSoftLimit) {
    lines.push(
      `[Capacity Meter Notice] The active working canvas page is currently above the soft pressure watermark (${limits.softLimitTokens} tokens; comfortable target ${limits.targetTokens} tokens; physical safety valve ${limits.hardLimitTokens} tokens; fork start limit ${limits.forkCarryOverMaxTokens} tokens). All full timestamped records remain safely preserved in the cold store; you may either reorganize the active page in place with \`rewrite\` or losslessly seal this page and start a light new page (<= ${limits.forkCarryOverMaxTokens} tokens) with \`seal_and_fork\`.`,
    );
  }
  return lines.join("\n");
}

/**
 * V2 记忆认知侧车。
 *
 * 三层物理隔离：
 * - Priority 层（`priorityRules`）：仅允许显式确定性 CRUD，异步整理器无写权限；
 * - Autonomous 层（`canvasManager` + `pragmatics` + `missAuditor`）：无枚举自由有界画布（含轻装 `seal_and_fork` 独立章节归档）
 *   + 零 LLM 客观语用遥测 + 漏检冷库反查；
 * - Substrate 层（`coldStore`）：不可变冷库 + 非破坏性备注 + 在线 Embedding RRF 混合检索与平滑字面降级。
 */
export class MemorySidecar implements CognitiveSidecar {
  public readonly sidecarId = "memory";
  /** 记忆整理策略（V2.2 默认 `"sidecar_async"`，零破坏既有行为）。 */
  public readonly consolidationStrategy: ConsolidationStrategy;

  readonly #db: MemoryDatabase;
  readonly #llmClient: MemorySidecarOptions["llmClient"];
  readonly #maxInPlaceShrinkRetries: number;
  readonly #extractionSignal: AbortSignal | undefined;
  readonly #now: () => Date;
  readonly #onExtractionError: MemorySidecarOptions["onExtractionError"];
  readonly #onCanvasWarning: MemorySidecarOptions["onCanvasWarning"];

  public readonly priorityRules: PriorityRuleStore;
  public readonly coldStore: MemoryColdStore;
  public readonly canvasManager: WorkingCanvasManager;
  public readonly pragmatics: PragmaticTelemetryTracker;
  public readonly missAuditor: MissRecallAuditor;

  /** 记录本轮通过显式 `memory_recall` 查回的节点，供同轮异步整理与漏检去重消费。 */
  readonly #recentRecalls = new Map<string, readonly RecalledMemoryNode[]>();
  /** 记录每个会话上一轮画布编辑的客观回执，供下一轮 `[meter]` 透出给模型。 */
  readonly #lastEditReceipt = new Map<string, string>();
  /** 会话级自由画布累计结果归因、原地收缩重试与安全阀翻页遥测。 */
  readonly #sessionTelemetry = new Map<string, MutableCanvasSessionTelemetry>();
  #disposed = false;

  public constructor(options: MemorySidecarOptions = {}) {
    this.consolidationStrategy = options.consolidationStrategy ?? "sidecar_async";
    this.#now = options.now ?? (() => new Date());
    this.#llmClient = options.llmClient;
    this.#maxInPlaceShrinkRetries = Math.max(
      0,
      Math.floor(
        options.maxInPlaceShrinkRetries
          ?? options.maxSafetyRetries
          ?? DEFAULT_MAX_IN_PLACE_SHRINK_RETRIES,
      ),
    );
    this.#extractionSignal = options.extractionSignal;
    this.#onExtractionError = options.onExtractionError;
    this.#onCanvasWarning = options.onCanvasWarning;

    this.#db = new MemoryDatabase(options.database ?? options.databasePath ?? ":memory:");
    this.priorityRules = new PriorityRuleStore(this.#db, { now: this.#now });
    this.coldStore = new MemoryColdStore(this.#db, {
      ...(options.llmClient !== undefined ? { embedClient: options.llmClient } : {}),
      ...(options.embedTimeoutMs !== undefined ? { embedTimeoutMs: options.embedTimeoutMs } : {}),
      now: this.#now,
      ...(options.onExtractionError !== undefined ? { onEmbeddingError: options.onExtractionError } : {}),
    });
    this.canvasManager = new WorkingCanvasManager(this.#db, {
      ...(options.canvasLimits !== undefined ? { limits: options.canvasLimits } : {}),
      now: this.#now,
    });
    this.pragmatics = new PragmaticTelemetryTracker(this.#db, { now: this.#now });
    this.missAuditor = new MissRecallAuditor(this.#db, this.coldStore, { now: this.#now });
  }

  /**
   * 读取指定会话的自由画布累计遥测快照：
   * - 5 类互斥结果归因；
   * - 原地收缩重试（`inPlaceShrinkRetryTriggered` / `inPlaceShrinkRetryRescued`）；
   * - 安全阀翻页接管（`safetyValveForkTriggered` / `safetyValveForkRescued`）；
   * - `chapterCount` 直接从 `working_canvas_chapters` 实时读取，保证与持久化存储 100% 一致。
   */
  public getCanvasTelemetry(sessionId: string): CanvasSessionTelemetry {
    const chapterCount = this.#disposed ? 0 : this.canvasManager.getChapterCount(sessionId);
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
   * 0ms 同步读取当前会话的 V2 MindState 投影（Priority 规则 + 复合工作画布投影 + 语用遥测）。
   * 不调用 LLM，不调用在线 Embedding，供内核热路径直接挂载。
   */
  public getSessionProjection(sessionId: string): MemoryV2MindStateProjection {
    if (this.#disposed || sessionId.trim().length === 0) {
      return { priorityDirectives: [], pragmaticTelemetry: [] };
    }
    const priorityDirectives = this.priorityRules.listActiveDirectives(sessionId);
    const workingCanvas = this.canvasManager.getCurrentSnapshot(sessionId);
    const activePage = this.canvasManager.getActivePageState(sessionId);
    // 语用线索仅从当前活跃页本体提取，避免把只读目录固定标题 "## Archived Chapters" 误计为话题线索。
    const pragmaticTelemetry = activePage === undefined || activePage.activeMarkdown.length === 0
      ? []
      : this.pragmatics.getTelemetry(sessionId, activePage.activeMarkdown, this.#now());

    return Object.freeze({
      priorityDirectives,
      ...(workingCanvas !== undefined ? { workingCanvas } : {}),
      pragmaticTelemetry,
    });
  }

  /** 记录本轮通过显式 `memory_recall` 召回的节点，供同轮 `onTurnCommitted` 消费。 */
  public recordExplicitRecall(sessionId: string, payload: MemoryRecallPayload): void {
    if (this.#disposed || payload.nodes.length === 0) return;
    const existing = this.#recentRecalls.get(sessionId) ?? [];
    const byId = new Map<string, RecalledMemoryNode>();
    for (const node of [...existing, ...payload.nodes]) {
      byId.set(node.nodeId, node);
    }
    this.#recentRecalls.set(sessionId, Object.freeze([...byId.values()]));
  }

  /**
   * V2 停用旧的每轮被动关键词预取热路径：保持 CognitiveSidecar 接口兼容，
   * 0ms 同步返回空数组，热上下文统一通过 `getSessionProjection()` 挂载到 MindState 专属槽位。
   */
  public async prefetch(_input: {
    sessionId: string;
    userText: string;
    signal: AbortSignal;
  }): Promise<readonly string[]> {
    return [];
  }

  /**
   * 轮次提交后的异步记忆闭环：
   * 1) 原始轮次落盘；
   * 2) 前置清洗 + 零 LLM 语用遥测更新；
   * 3) 漏检冷库反查；
   * 4) 异步自主整理（冷库归档 / 非破坏性备注 / 自由画布编辑 + 轻装 `seal_and_fork` + 安全阀原地重试与翻页交接兜底）；
   * 5) 产出带互斥归因（`canvasOutcome`）与独立双组安全阀遥测的最新 V2 投影补丁供内核与评测消费。
   */
  public async onTurnCommitted(input: {
    sessionId: string;
    userText: string;
    actualBotSpokenText: string;
  }): Promise<Readonly<Record<string, unknown>>> {
    this.#assertActive();
    if (input.sessionId.trim().length === 0) {
      throw new TypeError("sessionId must not be blank.");
    }

    const committedAt = this.#now().toISOString();
    const turn = this.#db.appendTurn({
      sessionId: input.sessionId,
      userText: input.userText,
      actualBotSpokenText: input.actualBotSpokenText,
      committedAt,
    });
    const currentSeq = turn.turnId;
    const turnIdStr = `turn:${currentSeq}`;

    const preprocessed = preprocessForMemory(input.userText);
    const recentlyRecalled = this.#consumeRecentRecalls(input.sessionId);

    // 无论本轮是否需要语义整理，都先更新零 LLM 客观语用遥测（基于当前活跃页本体）。
    const activePageBefore = this.canvasManager.getActivePageState(input.sessionId);
    const activeMarkdownBefore = activePageBefore?.activeMarkdown ?? "";
    const activeTokensBefore = activePageBefore?.activeTokens ?? 0;
    const activeCharsBefore = activePageBefore?.activeChars ?? 0;
    const chaptersBefore = activePageBefore?.chapters ?? this.canvasManager.listChapters(input.sessionId);
    const archivedIndexTokensBefore = activePageBefore?.archivedIndexTokens
      ?? (chaptersBefore.length > 0 ? estimateCanvasTokens(renderArchivedChaptersIndex(chaptersBefore)) : 0);
    const totalProjectionTokensBefore = activePageBefore?.totalProjectionTokens
      ?? (activeTokensBefore + archivedIndexTokensBefore);
    const overSoftLimitBefore = activeTokensBefore > this.canvasManager.limits.softLimitTokens;

    if (activeMarkdownBefore.length > 0) {
      this.pragmatics.recordTurn({
        sessionId: input.sessionId,
        canvasMarkdown: activeMarkdownBefore,
        ownUtterance: preprocessed.ownUtterance,
        actualBotSpokenText: input.actualBotSpokenText,
        seq: currentSeq,
        now: this.#now(),
      });
    }

    if (!preprocessed.shouldExtract) {
      this.#recordSessionTelemetry(input.sessionId, {
        outcome: "intentionalNoOp",
        isCompact: false,
        inPlaceShrinkRetryTriggered: 0,
        inPlaceShrinkRetryRescued: 0,
        safetyValveForkTriggered: 0,
        safetyValveForkRescued: 0,
        voluntaryForked: false,
      });
      return this.#buildCommitResult(input.sessionId, {
        turnId: currentSeq,
        remembered: false,
        archivedNodeIds: [],
        annotatedNodeIds: [],
        canvasVersion: activePageBefore?.canvasVersion ?? 0,
        canvasUpdated: false,
        canvasCompacted: false,
        canvasForked: false,
        voluntaryForked: false,
        safetyValveForked: false,
        chapterCount: chaptersBefore.length,
        canvasOutcome: "intentionalNoOp",
        inPlaceShrinkRetryTriggered: 0,
        inPlaceShrinkRetryRescued: 0,
        safetyValveForkTriggered: 0,
        safetyValveForkRescued: 0,
        safetyValveRetries: 0,
        safetyValveRescued: false,
        missedAuditCount: 0,
      });
    }

    // 漏检冷库反查（在事务外运行，遵循 extractionSignal 停机中止）。
    const missedCandidates = await this.missAuditor.auditTurn({
      sessionId: input.sessionId,
      turnId: turnIdStr,
      detectedSeq: currentSeq,
      ownUtterance: preprocessed.ownUtterance,
      currentCanvasReferencedNodeIds: activePageBefore?.referencedNodeIds ?? [],
      recalledNodeIdsInTurn: recentlyRecalled.map((node) => node.nodeId),
      ...(this.#extractionSignal !== undefined ? { signal: this.#extractionSignal } : {}),
    });

    const archivedNodeIds: string[] = [];
    const annotatedNodeIds: string[] = [];
    let canvasUpdated = false;
    let canvasCompacted = false;
    let canvasForked = false;
    let voluntaryForked = false;
    let safetyValveForked = false;
    let chapterCount = chaptersBefore.length;
    let canvasVersion = activePageBefore?.canvasVersion ?? 0;
    let canvasOutcome: CanvasEditOutcome = "intentionalNoOp";
    let inPlaceShrinkRetryTriggered = 0;
    let inPlaceShrinkRetryRescued = 0;
    let safetyValveForkTriggered = 0;
    let safetyValveForkRescued = 0;

    if (this.#llmClient !== undefined && !(this.#extractionSignal?.aborted ?? false)) {
      const coldStoreNodeCount = this.#countColdStoreNodes(input.sessionId);
      const lastEditReceipt = this.#lastEditReceipt.get(input.sessionId) ?? "none";
      try {
        const plan = await this.#planAutonomousUpdate({
          activePageMarkdown: activeMarkdownBefore,
          activePageTokens: activeTokensBefore,
          activePageChars: activeCharsBefore,
          archivedIndexTokens: archivedIndexTokensBefore,
          totalProjectionTokens: totalProjectionTokensBefore,
          archivedChapters: chaptersBefore,
          overSoftLimit: overSoftLimitBefore,
          coldStoreNodeCount,
          lastEditReceipt,
          ownUtterance: preprocessed.ownUtterance,
          actualBotSpokenText: input.actualBotSpokenText,
          missedCandidates,
          recentlyRecalled,
        });

        // 1. 冷库归档（每条均在事务外计算 Embedding，并强制校验 evidenceQuote 归属）。
        for (const item of plan.archiveNodes) {
          if (this.#extractionSignal?.aborted) break;
          const result = await this.coldStore.archiveNode({
            sessionId: input.sessionId,
            content: item.content,
            evidenceQuote: item.evidenceQuote,
            ownUtterance: preprocessed.ownUtterance,
            turnId: turnIdStr,
            createdSeq: currentSeq,
            ...(item.contextBrief !== undefined ? { contextBrief: item.contextBrief } : {}),
            ...(item.eventTime !== undefined ? { eventTime: item.eventTime } : {}),
            ...(item.corroboratesNodeId !== undefined ? { corroboratesNodeId: item.corroboratesNodeId } : {}),
            ...(this.#extractionSignal !== undefined ? { signal: this.#extractionSignal } : {}),
          });
          if (result.accepted) {
            archivedNodeIds.push(result.nodeId);
          }
        }

        // 2. 非破坏性自由备注（绝不篡改原节点 content）。
        for (const item of plan.annotateNodes) {
          const added = this.coldStore.addAnnotation({
            sessionId: input.sessionId,
            targetNodeId: item.targetNodeId,
            note: item.note,
            sourceTurnId: turnIdStr,
            createdSeq: currentSeq,
          });
          if (added !== null) {
            annotatedNodeIds.push(item.targetNodeId);
          }
        }

        // 3. 自由画布编辑（弹性区内一律落盘；轻装 `seal_and_fork` 受 `forkCarryOverMaxTokens` 护栏保护；
        //    超限时走独立计数的原地收缩重试或翻页轻装重试/接管）。
        const nodeRefsToAdd = [
          ...plan.referencedNodeIdsToAdd,
          ...archivedNodeIds,
        ];
        if (plan.canvasEdits.length > 0) {
          const applied = await this.#applyCanvasWithSafetyValveRetry({
            sessionId: input.sessionId,
            edits: plan.canvasEdits,
            referencedNodeIdsToAdd: nodeRefsToAdd,
            triggerReason: missedCandidates.length > 0 ? "miss_recall_promotion" : "turn_committed",
            triggerSeq: currentSeq,
            currentCanvasMarkdown: activeMarkdownBefore,
            currentCanvasVersion: canvasVersion,
            currentTokens: activeTokensBefore,
            existingChapters: chaptersBefore,
            latestTurnText: preprocessed.ownUtterance,
            actualBotSpokenText: input.actualBotSpokenText,
          });
          canvasVersion = applied.canvasVersion;
          canvasUpdated = applied.changed;
          canvasCompacted = applied.isCompact;
          canvasForked = applied.forked;
          voluntaryForked = applied.voluntaryForked;
          safetyValveForked = applied.safetyValveForked;
          chapterCount = applied.chapterCount;
          canvasOutcome = applied.outcome;
          inPlaceShrinkRetryTriggered = applied.inPlaceShrinkRetryTriggered;
          inPlaceShrinkRetryRescued = applied.inPlaceShrinkRetryRescued;
          safetyValveForkTriggered = applied.safetyValveForkTriggered;
          safetyValveForkRescued = applied.safetyValveForkRescued;
          this.#lastEditReceipt.set(input.sessionId, applied.receipt);
        } else {
          // 模型主动返回空编辑：若存在新引用冷库节点 ID，静默挂接而不递增版本号。
          if (nodeRefsToAdd.length > 0) {
            this.canvasManager.applyEdits({
              sessionId: input.sessionId,
              edits: [],
              referencedNodeIdsToAdd: nodeRefsToAdd,
              triggerReason: "turn_committed",
              triggerSeq: currentSeq,
            });
          }
          canvasOutcome = "intentionalNoOp";
          this.#lastEditReceipt.set(
            input.sessionId,
            `intentionalNoOp (unchanged at ${activeTokensBefore} tokens)`,
          );
        }
      } catch (error) {
        this.#reportExtractionError(error);
        canvasOutcome = "schemaFallback";
        this.#lastEditReceipt.set(
          input.sessionId,
          `schemaFallback (planner JSON/schema or LLM error; canvas unchanged at ${activeTokensBefore} tokens)`,
        );
      }
    }

    this.#recordSessionTelemetry(input.sessionId, {
      outcome: canvasOutcome,
      isCompact: canvasCompacted,
      inPlaceShrinkRetryTriggered,
      inPlaceShrinkRetryRescued,
      safetyValveForkTriggered,
      safetyValveForkRescued,
      voluntaryForked,
    });

    // 若画布本轮新增了线索，基于最新活跃页本体补录一次本轮语用遥测。
    const activePageAfter = this.canvasManager.getActivePageState(input.sessionId);
    if (canvasUpdated && activePageAfter !== undefined && activePageAfter.activeMarkdown.length > 0) {
      this.pragmatics.recordTurn({
        sessionId: input.sessionId,
        canvasMarkdown: activePageAfter.activeMarkdown,
        ownUtterance: preprocessed.ownUtterance,
        actualBotSpokenText: input.actualBotSpokenText,
        seq: currentSeq,
        now: this.#now(),
      });
    }

    const remembered = archivedNodeIds.length > 0 || annotatedNodeIds.length > 0 || canvasUpdated;
    return this.#buildCommitResult(input.sessionId, {
      turnId: currentSeq,
      remembered,
      archivedNodeIds,
      annotatedNodeIds,
      canvasVersion,
      canvasUpdated,
      canvasCompacted,
      canvasForked,
      voluntaryForked,
      safetyValveForked,
      chapterCount,
      canvasOutcome,
      inPlaceShrinkRetryTriggered,
      inPlaceShrinkRetryRescued,
      safetyValveForkTriggered,
      safetyValveForkRescued,
      safetyValveRetries: inPlaceShrinkRetryTriggered,
      safetyValveRescued: inPlaceShrinkRetryRescued > 0,
      missedAuditCount: missedCandidates.length,
    });
  }

  /** 关闭数据库（幂等；若借用主库连接则为空操作）。 */
  public dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#recentRecalls.clear();
    this.#lastEditReceipt.clear();
    this.#sessionTelemetry.clear();
    this.#db.close();
  }

  async #planAutonomousUpdate(input: {
    readonly activePageMarkdown: string;
    readonly activePageTokens: number;
    readonly activePageChars: number;
    readonly archivedIndexTokens: number;
    readonly totalProjectionTokens: number;
    readonly archivedChapters: readonly WorkingCanvasChapter[];
    readonly overSoftLimit: boolean;
    readonly coldStoreNodeCount: number;
    readonly lastEditReceipt: string;
    readonly ownUtterance: string;
    readonly actualBotSpokenText: string;
    readonly missedCandidates: readonly RecalledMemoryNode[];
    readonly recentlyRecalled: readonly RecalledMemoryNode[];
  }): Promise<AutonomousMemoryPlan> {
    if (this.#llmClient === undefined) {
      return { canvasEdits: [], referencedNodeIdsToAdd: [], archiveNodes: [], annotateNodes: [] };
    }
    const limits = this.canvasManager.limits;
    const nowIso = this.#now().toISOString();
    const meterLine = formatCanvasMeterLine({
      activePageTokens: input.activePageTokens,
      targetTokens: limits.targetTokens,
      hardLimitTokens: limits.hardLimitTokens,
      forkCarryOverMaxTokens: limits.forkCarryOverMaxTokens,
      archivedIndexTokens: input.archivedIndexTokens,
      archivedChapterCount: input.archivedChapters.length,
      totalProjectionTokens: input.totalProjectionTokens,
      coldStoreNodeCount: input.coldStoreNodeCount,
      lastEditReceipt: input.lastEditReceipt,
    });
    const recentChapters = selectRecentArchivedChapters(input.archivedChapters);

    // `meter` 置于载荷首字段；附带最近至多 6 条只读 `archivedChapters` 供模型看清 `Ch.K` 已覆盖的时间边界。
    const payload: Record<string, unknown> = {
      meter: meterLine,
      sessionTimestamp: nowIso,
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
        estimatedTokens: input.activePageTokens,
        charCount: input.activePageChars,
        remainingSafetyValveTokens: Math.max(0, limits.hardLimitTokens - input.activePageTokens),
        targetTokens: limits.targetTokens,
        softLimitTokens: limits.softLimitTokens,
        hardLimitTokens: limits.hardLimitTokens,
        forkCarryOverMaxTokens: limits.forkCarryOverMaxTokens,
        overSoftLimit: input.overSoftLimit,
      },
      userText: input.ownUtterance,
      actualBotSpokenText: input.actualBotSpokenText,
    };
    if (input.missedCandidates.length > 0) {
      payload["missedRecallCandidates"] = input.missedCandidates.map((node) => ({
        nodeId: node.nodeId,
        content: node.content,
        evidenceQuote: node.evidenceQuote,
        eventTime: node.eventTime,
        annotations: node.annotations.map((ann) => ({
          seq: ann.createdSeq,
          note: ann.note,
        })),
      }));
    }
    if (input.recentlyRecalled.length > 0) {
      payload["recentlyRecalledNodes"] = input.recentlyRecalled.map((node) => ({
        nodeId: node.nodeId,
        content: node.content,
        annotations: node.annotations.map((ann) => ann.note),
      }));
    }

    const raw = await this.#llmClient.generateStructured({
      profile: "sidecar_extract",
      systemPrompt: buildPlannerSystemPrompt(limits, input.overSoftLimit),
      schema: PlannerOutputDecodeSchema,
      schemaName: "chorus_autonomous_memory_plan",
      messages: [{ role: "user", content: JSON.stringify(payload) }],
      temperature: 0,
      maxOutputTokens: Math.max(4_096, limits.hardLimitTokens * 2),
      disableReasoning: true,
      ...(this.#extractionSignal !== undefined ? { signal: this.#extractionSignal } : {}),
    });
    return AutonomousMemoryPlanSchema.parse(raw);
  }

  /**
   * 落盘画布编辑，并在超限时执行口径清晰、两组独立计数的两级自救：
   *
   * 1. **直接命中**：
   *    - 常规编辑 `<= hardLimitTokens`：直接落盘；
   *    - 模型主动 `seal_and_fork` 且 `carryOverMarkdown <= forkCarryOverMaxTokens`：单事务原子封页开新页，计入 `voluntaryForkCount`，
   *      并在 `last_edit` 给出 `forked Ch.K (old -> new tokens, freed delta tokens)` 回执；
   *    - `duplicate_chapter_rejected`：防重守卫拦截同源快照/同哈希重复封章，返回 `intentionalNoOp` 与清晰回执；
   *    - `old_text_not_found`：返回 `replaceMiss`。
   * 2. **路径 A——主动 `seal_and_fork` 触发 `fork_carry_over_limit_exceeded`**：
   *    - 不计入原地收缩重试；直接进入 **1 次轻装精简重试（`chorus_canvas_fork`）**，
   *      将模型刚写的 `carryOverMarkdown` 草稿与精确超额量（`carry_over: X tokens, new_page_start_limit: Y tokens, over_by: Z tokens`）反馈给模型；
   *    - 计入 `safetyValveForkTriggered = 1`，重试成功则 `safetyValveForkRescued = 1`；仍超限则回滚零脏写并记为 `hardLimitRollback`。
   * 3. **路径 B——常规编辑触发 `hard_limit_exceeded`**：
   *    - 一级自救：最多 `maxInPlaceShrinkRetries`（默认 1）次原地收缩重试（`chorus_canvas_compaction`），
   *      每次实际调用累加 `inPlaceShrinkRetryTriggered += 1`；仅当原地收缩直接救回（含 `rewrite` 救回或模型在收缩重试中主动 `seal_and_fork` 成功）时累加对应救回计数；
   *    - 二级自救：若原地收缩重试仍超限且存在非空旧页，发起 **1 次安全阀翻页接管（`chorus_canvas_fork`）**，
   *      计入 `safetyValveForkTriggered += 1`；若翻页交接返回的 `carryOverMarkdown` 首次超过 `forkCarryOverMaxTokens`，
   *      给予最多 **1 次**带超限 `carryOverMarkdown` 草稿与精确超额量的轻装精简重试；
   *    - 成功则 `safetyValveForkRescued = 1`（恒满足 `rescued <= triggered`）；仍超限或解析失败则整体回滚零脏写并计入 `hardLimitRollback`。
   */
  async #applyCanvasWithSafetyValveRetry(input: {
    readonly sessionId: string;
    readonly edits: AutonomousMemoryPlan["canvasEdits"];
    readonly referencedNodeIdsToAdd: readonly string[];
    readonly triggerReason: string;
    readonly triggerSeq: number;
    readonly currentCanvasMarkdown: string;
    readonly currentCanvasVersion: number;
    readonly currentTokens: number;
    readonly existingChapters: readonly WorkingCanvasChapter[];
    readonly latestTurnText: string;
    readonly actualBotSpokenText: string;
  }): Promise<SafetyValveApplyOutcome> {
    const first = this.canvasManager.applyEdits({
      sessionId: input.sessionId,
      edits: input.edits,
      referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
      triggerReason: input.triggerReason,
      triggerSeq: input.triggerSeq,
    });

    if (first.ok) {
      if (!first.changed) {
        return {
          outcome: "intentionalNoOp",
          changed: false,
          isCompact: false,
          forked: false,
          voluntaryForked: false,
          safetyValveForked: false,
          chapterCount: first.chapterCount,
          canvasVersion: first.snapshot.canvasVersion,
          prevTokens: first.prevTokens,
          nextTokens: first.nextTokens,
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
          outcome: "applied",
          changed: true,
          isCompact: false,
          forked: true,
          voluntaryForked: true,
          safetyValveForked: false,
          chapterCount: first.chapterCount,
          canvasVersion: first.snapshot.canvasVersion,
          prevTokens: first.prevTokens,
          nextTokens: first.nextTokens,
          inPlaceShrinkRetryTriggered: 0,
          inPlaceShrinkRetryRescued: 0,
          safetyValveForkTriggered: 0,
          safetyValveForkRescued: 0,
          receipt: formatForkReceipt(chIdx, first.prevTokens, first.nextTokens),
        };
      }
      return {
        outcome: "applied",
        changed: true,
        isCompact: first.isCompact,
        forked: false,
        voluntaryForked: false,
        safetyValveForked: false,
        chapterCount: first.chapterCount,
        canvasVersion: first.snapshot.canvasVersion,
        prevTokens: first.prevTokens,
        nextTokens: first.nextTokens,
        inPlaceShrinkRetryTriggered: 0,
        inPlaceShrinkRetryRescued: 0,
        safetyValveForkTriggered: 0,
        safetyValveForkRescued: 0,
        receipt: `applied (${first.prevTokens} -> ${first.nextTokens} tokens)`,
      };
    }

    if (first.reason === "old_text_not_found") {
      this.#reportCanvasWarning(
        `Canvas edit rejected (replaceMiss): oldText not found in current active canvas page.`,
      );
      return {
        outcome: "replaceMiss",
        changed: false,
        isCompact: false,
        forked: false,
        voluntaryForked: false,
        safetyValveForked: false,
        chapterCount: input.existingChapters.length,
        canvasVersion: input.currentCanvasVersion,
        prevTokens: input.currentTokens,
        nextTokens: input.currentTokens,
        inPlaceShrinkRetryTriggered: 0,
        inPlaceShrinkRetryRescued: 0,
        safetyValveForkTriggered: 0,
        safetyValveForkRescued: 0,
        receipt: `replaceMiss (oldText not found in current active page; unchanged at ${input.currentTokens} tokens — use exact substring, rewrite, or seal_and_fork)`,
      };
    }

    if (first.reason === "duplicate_chapter_rejected") {
      this.#reportCanvasWarning(
        `Canvas seal_and_fork rejected (duplicate_chapter_rejected by ${first.duplicateBy}, existing Ch.${first.existingChapterIndex}).`,
      );
      return {
        outcome: "intentionalNoOp",
        changed: false,
        isCompact: false,
        forked: false,
        voluntaryForked: false,
        safetyValveForked: false,
        chapterCount: input.existingChapters.length,
        canvasVersion: input.currentCanvasVersion,
        prevTokens: input.currentTokens,
        nextTokens: input.currentTokens,
        inPlaceShrinkRetryTriggered: 0,
        inPlaceShrinkRetryRescued: 0,
        safetyValveForkTriggered: 0,
        safetyValveForkRescued: 0,
        receipt: `duplicate_chapter_skipped (already archived as Ch.${first.existingChapterIndex}; unchanged at ${input.currentTokens} tokens)`,
      };
    }

    const limits = this.canvasManager.limits;
    const canCallLlm = this.#llmClient !== undefined && !(this.#extractionSignal?.aborted ?? false);

    // =========================================================================
    // 路径 A：模型主动 `seal_and_fork` 但 `carryOverMarkdown` 超过新页起步物理上限
    // 给予最多 1 次带超限草稿与精确超额量的轻装精简重试；不混计入原地收缩重试。
    // =========================================================================
    if (first.reason === "fork_carry_over_limit_exceeded") {
      if (!canCallLlm) {
        this.#reportCanvasWarning(
          `Canvas seal_and_fork exceeded forkCarryOverMaxTokens (${first.proposedTokens}/${first.limitTokens}, over_by ${first.overByTokens}); rolled back.`,
        );
        return {
          outcome: "hardLimitRollback",
          changed: false,
          isCompact: false,
          forked: false,
          voluntaryForked: false,
          safetyValveForked: false,
          chapterCount: input.existingChapters.length,
          canvasVersion: input.currentCanvasVersion,
          prevTokens: input.currentTokens,
          nextTokens: input.currentTokens,
          inPlaceShrinkRetryTriggered: 0,
          inPlaceShrinkRetryRescued: 0,
          safetyValveForkTriggered: 0,
          safetyValveForkRescued: 0,
          receipt: `hardLimitRollback (carry_over ${first.proposedTokens} > fork_start_limit ${first.limitTokens}, over_by ${first.overByTokens}; rolled back to ${input.currentTokens} tokens)`,
        };
      }

      const slimRetry = await this.#runForkCarryOverSlimRetry({
        sessionId: input.sessionId,
        referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
        triggerSeq: input.triggerSeq,
        existingChapters: input.existingChapters,
        pageToSealMarkdown: input.currentCanvasMarkdown,
        latestTurnText: input.latestTurnText,
        actualBotSpokenText: input.actualBotSpokenText,
        overLimitCarryOverMarkdown: first.attemptedContent,
        attemptedChapterSummary: first.attemptedChapterSummary,
        proposedTokens: first.proposedTokens,
        limitTokens: first.limitTokens,
        overByTokens: first.overByTokens,
      });

      if (slimRetry.ok && slimRetry.changed) {
        const chIdx = slimRetry.sealedChapter?.chapterIndex ?? slimRetry.chapterCount;
        return {
          outcome: "applied",
          changed: true,
          isCompact: false,
          forked: slimRetry.forked,
          voluntaryForked: false,
          safetyValveForked: slimRetry.forked,
          chapterCount: slimRetry.chapterCount,
          canvasVersion: slimRetry.snapshot.canvasVersion,
          prevTokens: slimRetry.prevTokens,
          nextTokens: slimRetry.nextTokens,
          inPlaceShrinkRetryTriggered: 0,
          inPlaceShrinkRetryRescued: 0,
          safetyValveForkTriggered: 1,
          safetyValveForkRescued: 1,
          receipt: formatForkReceipt(chIdx, slimRetry.prevTokens, slimRetry.nextTokens, " [after light-start trim]"),
        };
      }

      const lastProposed = !slimRetry.ok && slimRetry.reason === "fork_carry_over_limit_exceeded"
        ? slimRetry.proposedTokens
        : first.proposedTokens;
      this.#reportCanvasWarning(
        `Canvas seal_and_fork light-start retry exhausted (last carry_over ${lastProposed}/${limits.forkCarryOverMaxTokens} tokens); rolled back with zero dirty chapters.`,
      );
      return {
        outcome: "hardLimitRollback",
        changed: false,
        isCompact: false,
        forked: false,
        voluntaryForked: false,
        safetyValveForked: false,
        chapterCount: input.existingChapters.length,
        canvasVersion: input.currentCanvasVersion,
        prevTokens: input.currentTokens,
        nextTokens: input.currentTokens,
        inPlaceShrinkRetryTriggered: 0,
        inPlaceShrinkRetryRescued: 0,
        safetyValveForkTriggered: 1,
        safetyValveForkRescued: 0,
        receipt: `hardLimitRollback (carry_over ${lastProposed} > fork_start_limit ${limits.forkCarryOverMaxTokens} after 1 light-start retry; rolled back to ${input.currentTokens} tokens)`,
      };
    }

    // =========================================================================
    // 路径 B：常规编辑触发 `hard_limit_exceeded`
    // =========================================================================
    if (!canCallLlm) {
      this.#reportCanvasWarning(
        `Canvas edit exceeded hardLimitTokens (${first.currentTokens}/${first.hardLimitTokens}, over_by ${first.excessTokens}); rolled back.`,
      );
      return {
        outcome: "hardLimitRollback",
        changed: false,
        isCompact: false,
        forked: false,
        voluntaryForked: false,
        safetyValveForked: false,
        chapterCount: input.existingChapters.length,
        canvasVersion: input.currentCanvasVersion,
        prevTokens: input.currentTokens,
        nextTokens: input.currentTokens,
        inPlaceShrinkRetryTriggered: 0,
        inPlaceShrinkRetryRescued: 0,
        safetyValveForkTriggered: 0,
        safetyValveForkRescued: 0,
        receipt: `hardLimitRollback (proposed ${first.currentTokens} > safety_valve ${first.hardLimitTokens} tokens, over_by ${first.excessTokens}; rolled back to ${input.currentTokens} tokens)`,
      };
    }

    let proposedContent = first.attemptedContent;
    let proposedTokens = first.currentTokens;
    let proposedChars = first.currentChars;
    let excessTokens = first.excessTokens;
    let inPlaceShrinkTriggered = 0;

    // 一级自救：原地收缩重试（默认最多 1 次）。
    if (this.#maxInPlaceShrinkRetries > 0) {
      const recentChapters = selectRecentArchivedChapters(input.existingChapters);
      for (let attempt = 1; attempt <= this.#maxInPlaceShrinkRetries; attempt += 1) {
        if (this.#extractionSignal?.aborted) break;
        inPlaceShrinkTriggered += 1;

        const safetyMeterLine =
          `[safety_valve] proposed: ${proposedTokens} tokens (${proposedChars} chars), safety_valve: ${limits.hardLimitTokens} tokens, over_by: ${excessTokens} tokens (attempt ${attempt}/${this.#maxInPlaceShrinkRetries})`;

        const retryContextLine = attempt === 1
          ? `Trim and reorganize \`proposedDraftMarkdown\` in place using a single \`rewrite\` so the active page fits comfortably under the ${limits.hardLimitTokens}-token physical safety valve (comfortable target reference: ~${limits.targetTokens} tokens) — or use \`seal_and_fork\` with a light fresh \`carryOverMarkdown\` (<= ${limits.forkCarryOverMaxTokens} tokens).`
          : `Your previous trim attempt was STILL over the physical safety valve (proposed ${proposedTokens} > ${limits.hardLimitTokens} tokens, over_by ${excessTokens} tokens). Condense \`proposedDraftMarkdown\` substantially using \`rewrite\` or use \`seal_and_fork\` (with \`carryOverMarkdown <= ${limits.forkCarryOverMaxTokens}\` tokens).`;

        try {
          const retryRaw = await this.#llmClient!.generateStructured({
            profile: "sidecar_extract",
            systemPrompt: [
              "Your proposed Active Working Canvas draft exceeded the physical safety valve and could not be committed yet.",
              safetyMeterLine,
              retryContextLine,
              "Preserve the same language as the draft. All full timestamped records remain losslessly stored in the cold store.",
              'Return strictly valid JSON matching: {"canvasEdits":[{"op":"rewrite","content":"..."}]} or {"canvasEdits":[{"op":"seal_and_fork","chapterSummary":"...","carryOverMarkdown":"..."}]}.',
            ].join("\n"),
            schema: CompactionPlanSchema,
            schemaName: "chorus_canvas_compaction",
            messages: [{
              role: "user",
              content: JSON.stringify({
                safetyValveMeter: safetyMeterLine,
                attempt,
                maxSafetyRetries: this.#maxInPlaceShrinkRetries,
                proposedTokens,
                proposedChars,
                safetyValveTokens: limits.hardLimitTokens,
                forkCarryOverMaxTokens: limits.forkCarryOverMaxTokens,
                overByTokens: excessTokens,
                targetTokens: limits.targetTokens,
                softLimitTokens: limits.softLimitTokens,
                archivedChapterCount: input.existingChapters.length,
                ...(recentChapters.length > 0 ? { archivedChapters: recentChapters } : {}),
                proposedDraftMarkdown: proposedContent,
              }),
            }],
            temperature: 0,
            maxOutputTokens: Math.max(4_096, limits.hardLimitTokens * 2),
            disableReasoning: true,
            ...(this.#extractionSignal !== undefined ? { signal: this.#extractionSignal } : {}),
          });

          const retryPlan = CompactionPlanSchema.parse(retryRaw);
          const retried = this.canvasManager.applyEdits({
            sessionId: input.sessionId,
            edits: retryPlan.canvasEdits,
            referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
            triggerReason: "COMPACT",
            triggerSeq: input.triggerSeq,
          });

          if (retried.ok) {
            if (!retried.changed) {
              return {
                outcome: "intentionalNoOp",
                changed: false,
                isCompact: false,
                forked: false,
                voluntaryForked: false,
                safetyValveForked: false,
                chapterCount: retried.chapterCount,
                canvasVersion: retried.snapshot.canvasVersion,
                prevTokens: retried.prevTokens,
                nextTokens: retried.nextTokens,
                inPlaceShrinkRetryTriggered: inPlaceShrinkTriggered,
                inPlaceShrinkRetryRescued: 1,
                safetyValveForkTriggered: 0,
                safetyValveForkRescued: 0,
                receipt: `intentionalNoOp (unchanged at ${retried.nextTokens} tokens after safety_valve retry #${attempt})`,
              };
            }
            if (retried.forked) {
              // 在原地收缩重试阶段模型选择了 `seal_and_fork` 且成功落盘：
              // 仅记入安全阀翻页（triggered=1, rescued=1），不把翻页救回混计入原地收缩救回。
              const chIdx = retried.sealedChapter?.chapterIndex ?? retried.chapterCount;
              return {
                outcome: "applied",
                changed: true,
                isCompact: false,
                forked: true,
                voluntaryForked: false,
                safetyValveForked: true,
                chapterCount: retried.chapterCount,
                canvasVersion: retried.snapshot.canvasVersion,
                prevTokens: retried.prevTokens,
                nextTokens: retried.nextTokens,
                inPlaceShrinkRetryTriggered: inPlaceShrinkTriggered,
                inPlaceShrinkRetryRescued: 0,
                safetyValveForkTriggered: 1,
                safetyValveForkRescued: 1,
                receipt: formatForkReceipt(chIdx, retried.prevTokens, retried.nextTokens, ` [safety_valve retry #${attempt}]`),
              };
            }
            return {
              outcome: "applied",
              changed: true,
              isCompact: true,
              forked: false,
              voluntaryForked: false,
              safetyValveForked: false,
              chapterCount: retried.chapterCount,
              canvasVersion: retried.snapshot.canvasVersion,
              prevTokens: retried.prevTokens,
              nextTokens: retried.nextTokens,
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
            proposedChars = retried.currentChars;
            excessTokens = retried.excessTokens;
          } else if (retried.reason === "fork_carry_over_limit_exceeded") {
            proposedContent = retried.attemptedContent;
            proposedTokens = retried.proposedTokens;
            proposedChars = retried.currentChars;
            excessTokens = retried.overByTokens;
          }
        } catch (error) {
          this.#reportExtractionError(error);
        }
      }
    }

    // =========================================================================
    // 二级自救：安全阀翻页接管（`chorus_canvas_fork`）
    // 独立计数 `safetyValveForkTriggered` / `safetyValveForkRescued`；
    // 若翻页交接首次返回的 `carryOverMarkdown` 超过 `forkCarryOverMaxTokens`，再给 1 次轻装精简重试。
    // =========================================================================
    const canForkCurrentPage = input.currentCanvasMarkdown.trim().length > 0;
    let safetyValveForkTriggered = 0;

    if (canForkCurrentPage && !(this.#extractionSignal?.aborted ?? false)) {
      safetyValveForkTriggered = 1;
      const nextChapterIndex = input.existingChapters.length + 1;
      const recentChapters = selectRecentArchivedChapters(input.existingChapters);
      const forkMeterLine =
        `[safety_valve_fork] active_page_full (${input.currentTokens} tokens), over_limit_draft: ${proposedTokens} / ${limits.hardLimitTokens} tokens (over_by: ${excessTokens}) | sealing_as_chapter: Ch.${nextChapterIndex} | new_page_start_limit: ${limits.forkCarryOverMaxTokens} tokens`;

      try {
        const forkRaw = await this.#llmClient!.generateStructured({
          profile: "sidecar_extract",
          systemPrompt: [
            `The current Active Working Canvas page is full and will be losslessly sealed as Chapter ${nextChapterIndex} (\`Ch.${nextChapterIndex}\`) in \`working_canvas_chapters\`, with its summary pinned automatically in the read-only \`Archived Chapters\` index at the top of the canvas. All raw timestamped turns also remain losslessly preserved in the cold store (\`memory_recall\`).`,
            forkMeterLine,
            `Output a single \`seal_and_fork\` edit with:`,
            `1. \`chapterSummary\`: 1–2 complete, concise sentences (recommended <= ${DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS} tokens, with exact start/end dates and core event anchors) covering the full continuous time span from the end of the latest entry in \`archivedChapters\` (or, if no chapter is archived yet and creating Ch.1, starting from the earliest date/conversation recorded on \`pageToSealMarkdown\`) up through this seal — never omit earlier history on \`pageToSealMarkdown\` or repeat earlier chapters.`,
            `2. \`carryOverMarkdown\`: a light fresh start for Page ${nextChapterIndex + 1} that MUST stay within the physical start ceiling of ${limits.forkCarryOverMaxTokens} tokens (at most half the page capacity so Page ${nextChapterIndex + 1} has room to grow). Do NOT copy the full previous page over — it is already archived in full.`,
            "Preserve the same language as the conversation.",
            'Return strictly valid JSON matching: {"canvasEdits":[{"op":"seal_and_fork","chapterSummary":"...","carryOverMarkdown":"..."}]}.',
          ].join("\n"),
          schema: ForkHandoffPlanSchema,
          schemaName: "chorus_canvas_fork",
          messages: [{
            role: "user",
            content: JSON.stringify({
              safetyValveForkMeter: forkMeterLine,
              nextChapterIndex,
              nextPageNumber: nextChapterIndex + 1,
              safetyValveTokens: limits.hardLimitTokens,
              forkCarryOverMaxTokens: limits.forkCarryOverMaxTokens,
              targetTokens: limits.targetTokens,
              overLimitDraftTokens: proposedTokens,
              overByTokens: excessTokens,
              ...(recentChapters.length > 0 ? { archivedChapters: recentChapters } : {}),
              pageToSealMarkdown: input.currentCanvasMarkdown,
              latestTurnText: input.latestTurnText,
              ...(input.actualBotSpokenText.trim().length > 0
                ? { actualBotSpokenText: input.actualBotSpokenText }
                : {}),
            }),
          }],
          temperature: 0,
          maxOutputTokens: Math.max(4_096, limits.hardLimitTokens * 2),
          disableReasoning: true,
          ...(this.#extractionSignal !== undefined ? { signal: this.#extractionSignal } : {}),
        });

        const forkPlan = ForkHandoffPlanSchema.parse(forkRaw);
        const forkApplied = this.canvasManager.applyEdits({
          sessionId: input.sessionId,
          edits: forkPlan.canvasEdits,
          referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
          triggerReason: "FORK",
          triggerSeq: input.triggerSeq,
        });

        if (forkApplied.ok && forkApplied.changed) {
          const chIdx = forkApplied.sealedChapter?.chapterIndex ?? forkApplied.chapterCount;
          return {
            outcome: "applied",
            changed: true,
            isCompact: false,
            forked: forkApplied.forked,
            voluntaryForked: false,
            safetyValveForked: forkApplied.forked,
            chapterCount: forkApplied.chapterCount,
            canvasVersion: forkApplied.snapshot.canvasVersion,
            prevTokens: forkApplied.prevTokens,
            nextTokens: forkApplied.nextTokens,
            inPlaceShrinkRetryTriggered: inPlaceShrinkTriggered,
            inPlaceShrinkRetryRescued: 0,
            safetyValveForkTriggered,
            safetyValveForkRescued: 1,
            receipt: formatForkReceipt(chIdx, forkApplied.prevTokens, forkApplied.nextTokens, " [safety_valve takeover]"),
          };
        }

        // 若安全阀翻页交接返回的 carryOverMarkdown 依然超过 forkCarryOverMaxTokens，
        // 把刚写的草稿全文 + 精确超额量递回模型，再给 1 次轻装精简重试。
        if (
          !forkApplied.ok
          && forkApplied.reason === "fork_carry_over_limit_exceeded"
          && !(this.#extractionSignal?.aborted ?? false)
        ) {
          proposedTokens = forkApplied.proposedTokens;
          excessTokens = forkApplied.overByTokens;
          const slimmed = await this.#runForkCarryOverSlimRetry({
            sessionId: input.sessionId,
            referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
            triggerSeq: input.triggerSeq,
            existingChapters: input.existingChapters,
            pageToSealMarkdown: input.currentCanvasMarkdown,
            latestTurnText: input.latestTurnText,
            actualBotSpokenText: input.actualBotSpokenText,
            overLimitCarryOverMarkdown: forkApplied.attemptedContent,
            attemptedChapterSummary: forkApplied.attemptedChapterSummary,
            proposedTokens: forkApplied.proposedTokens,
            limitTokens: forkApplied.limitTokens,
            overByTokens: forkApplied.overByTokens,
          });
          if (slimmed.ok && slimmed.changed) {
            const chIdx = slimmed.sealedChapter?.chapterIndex ?? slimmed.chapterCount;
            return {
              outcome: "applied",
              changed: true,
              isCompact: false,
              forked: slimmed.forked,
              voluntaryForked: false,
              safetyValveForked: slimmed.forked,
              chapterCount: slimmed.chapterCount,
              canvasVersion: slimmed.snapshot.canvasVersion,
              prevTokens: slimmed.prevTokens,
              nextTokens: slimmed.nextTokens,
              inPlaceShrinkRetryTriggered: inPlaceShrinkTriggered,
              inPlaceShrinkRetryRescued: 0,
              safetyValveForkTriggered,
              safetyValveForkRescued: 1,
              receipt: formatForkReceipt(chIdx, slimmed.prevTokens, slimmed.nextTokens, " [safety_valve takeover + light-start trim]"),
            };
          }
          if (!slimmed.ok && slimmed.reason === "fork_carry_over_limit_exceeded") {
            proposedTokens = slimmed.proposedTokens;
            excessTokens = slimmed.overByTokens;
          }
        } else if (!forkApplied.ok && forkApplied.reason === "hard_limit_exceeded") {
          proposedTokens = forkApplied.currentTokens;
          excessTokens = forkApplied.excessTokens;
        }
      } catch (error) {
        this.#reportExtractionError(error);
      }
    }

    this.#reportCanvasWarning(
      `Canvas safety-valve retry + fork handoff exhausted (inPlaceRetries=${inPlaceShrinkTriggered}/${this.#maxInPlaceShrinkRetries}, forkTriggered=${safetyValveForkTriggered}, last proposed ${proposedTokens}/${limits.hardLimitTokens} tokens); rolled back to previous snapshot with zero dirty chapters.`,
    );
    return {
      outcome: "hardLimitRollback",
      changed: false,
      isCompact: false,
      forked: false,
      voluntaryForked: false,
      safetyValveForked: false,
      chapterCount: input.existingChapters.length,
      canvasVersion: input.currentCanvasVersion,
      prevTokens: input.currentTokens,
      nextTokens: input.currentTokens,
      inPlaceShrinkRetryTriggered: inPlaceShrinkTriggered,
      inPlaceShrinkRetryRescued: 0,
      safetyValveForkTriggered,
      safetyValveForkRescued: 0,
      receipt: `hardLimitRollback (proposed ${proposedTokens} > limits after ${inPlaceShrinkTriggered} in-place retries + ${safetyValveForkTriggered} fork takeover; rolled back to ${input.currentTokens} tokens)`,
    };
  }

  /**
   * 轻装精简重试（最多 1 次）：
   * 当 `seal_and_fork` 的 `carryOverMarkdown` 超过物理新页起步上限 `forkCarryOverMaxTokens` 时，
   * 直接把模型刚写的 `carryOverMarkdown` 草稿全文连同精确超额量递回模型，让模型将其压缩至起步上限以内。
   */
  async #runForkCarryOverSlimRetry(input: {
    readonly sessionId: string;
    readonly referencedNodeIdsToAdd: readonly string[];
    readonly triggerSeq: number;
    readonly existingChapters: readonly WorkingCanvasChapter[];
    readonly pageToSealMarkdown: string;
    readonly latestTurnText: string;
    readonly actualBotSpokenText: string;
    readonly overLimitCarryOverMarkdown: string;
    readonly attemptedChapterSummary: string;
    readonly proposedTokens: number;
    readonly limitTokens: number;
    readonly overByTokens: number;
  }) {
    const limits = this.canvasManager.limits;
    const nextChapterIndex = input.existingChapters.length + 1;
    const recentChapters = selectRecentArchivedChapters(input.existingChapters);
    const slimMeterLine =
      `[fork_start_limit] carry_over: ${input.proposedTokens} tokens, new_page_start_limit: ${input.limitTokens} tokens, over_by: ${input.overByTokens} tokens | sealing_as_chapter: Ch.${nextChapterIndex}`;

    try {
      const raw = await this.#llmClient!.generateStructured({
        profile: "sidecar_extract",
        systemPrompt: [
          "Your `seal_and_fork` `carryOverMarkdown` draft exceeded the physical new-page start ceiling and was rolled back.",
          slimMeterLine,
          `The old page is losslessly archived in \`working_canvas_chapters\` (its summary is pinned in the read-only \`Archived Chapters\` index) and all raw turns remain in the cold store. Condense \`overLimitCarryOverMarkdown\` into a light fresh start for Page ${nextChapterIndex + 1} that fits strictly within ${input.limitTokens} tokens (aiming below ~${Math.floor(input.limitTokens * 0.8)} tokens leaves generous room for upcoming sessions).`,
          `Keep \`chapterSummary\` to 1–2 complete, concise sentences (recommended <= ${DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS} tokens, with exact start/end dates and core event anchors) covering the full continuous time span from the end of the latest entry in \`archivedChapters\` (or, when creating Ch.1 with no prior archived chapter, starting from the earliest date/conversation recorded on the sealed active page) up through this seal.`,
          "Preserve the same language as the draft.",
          'Return strictly valid JSON matching: {"canvasEdits":[{"op":"seal_and_fork","chapterSummary":"...","carryOverMarkdown":"..."}]}.',
        ].join("\n"),
        schema: ForkHandoffPlanSchema,
        schemaName: "chorus_canvas_fork",
        messages: [{
          role: "user",
          content: JSON.stringify({
            forkStartLimitMeter: slimMeterLine,
            nextChapterIndex,
            nextPageNumber: nextChapterIndex + 1,
            proposedCarryOverTokens: input.proposedTokens,
            newPageStartLimitTokens: input.limitTokens,
            overByTokens: input.overByTokens,
            ...(recentChapters.length > 0 ? { archivedChapters: recentChapters } : {}),
            attemptedChapterSummary: input.attemptedChapterSummary,
            overLimitCarryOverMarkdown: input.overLimitCarryOverMarkdown,
            latestTurnText: input.latestTurnText,
            ...(input.actualBotSpokenText.trim().length > 0
              ? { actualBotSpokenText: input.actualBotSpokenText }
              : {}),
          }),
        }],
        temperature: 0,
        maxOutputTokens: Math.max(4_096, limits.hardLimitTokens * 2),
        disableReasoning: true,
        ...(this.#extractionSignal !== undefined ? { signal: this.#extractionSignal } : {}),
      });

      const plan = ForkHandoffPlanSchema.parse(raw);
      return this.canvasManager.applyEdits({
        sessionId: input.sessionId,
        edits: plan.canvasEdits,
        referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
        triggerReason: "FORK",
        triggerSeq: input.triggerSeq,
      });
    } catch (error) {
      this.#reportExtractionError(error);
      return {
        ok: false as const,
        reason: "fork_carry_over_limit_exceeded" as const,
        proposedTokens: input.proposedTokens,
        limitTokens: input.limitTokens,
        overByTokens: input.overByTokens,
        currentChars: Array.from(input.overLimitCarryOverMarkdown).length,
        attemptedContent: input.overLimitCarryOverMarkdown,
        attemptedChapterSummary: input.attemptedChapterSummary,
      };
    }
  }

  #countColdStoreNodes(sessionId: string): number {
    const row = this.#db.prepare(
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

  #consumeRecentRecalls(sessionId: string): readonly RecalledMemoryNode[] {
    const items = this.#recentRecalls.get(sessionId) ?? [];
    this.#recentRecalls.delete(sessionId);
    return items;
  }

  #buildCommitResult(
    sessionId: string,
    patch: MemoryCommitPatch,
  ): Readonly<Record<string, unknown>> {
    const projection = this.getSessionProjection(sessionId);
    return Object.freeze({
      memory: Object.freeze({
        ...patch,
        archivedNodeIds: Object.freeze([...patch.archivedNodeIds]),
        annotatedNodeIds: Object.freeze([...patch.annotatedNodeIds]),
      }),
      v2Projection: projection,
    });
  }

  #assertActive(): void {
    if (this.#disposed) {
      throw new Error("MemorySidecar has been disposed.");
    }
  }

  #reportExtractionError(error: unknown): void {
    try {
      this.#onExtractionError?.(error);
    } catch {
      // 观测回调异常不破坏降级路径。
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
