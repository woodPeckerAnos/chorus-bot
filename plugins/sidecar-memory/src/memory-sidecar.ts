import { z } from "zod";
import type {
  CognitiveSidecar,
  MemoryRecallPayload,
  RecalledMemoryNode,
  WorkingCanvasChapter,
} from "@chorus-bot/contracts";
import { MemoryColdStore } from "./memory-cold-store.js";
import { MemoryDatabase } from "./memory-db.js";
import { MissRecallAuditor } from "./miss-recall-auditor.js";
import { PragmaticTelemetryTracker } from "./pragmatic-telemetry.js";
import { PriorityRuleStore } from "./priority-rule-store.js";
import { preprocessForMemory } from "./text.js";
import type {
  CanvasEditOutcome,
  CanvasSessionTelemetry,
  MemoryCommitPatch,
  MemorySidecarOptions,
  MemoryV2MindStateProjection,
} from "./types.js";
import {
  CanvasEditOpSchema,
  WorkingCanvasManager,
  type WorkingCanvasLimits,
} from "./working-canvas-manager.js";

/** 安全阀超限原地收缩的默认最大重试次数（V2.1.3 收敛为 1 次，失败后立即转入翻页交接，消灭无效拉锯）。 */
export const DEFAULT_MAX_IN_PLACE_SHRINK_RETRIES = 1;

/** @deprecated 兼容旧导出，等价于 `DEFAULT_MAX_IN_PLACE_SHRINK_RETRIES`。 */
export const DEFAULT_MAX_SAFETY_RETRIES = DEFAULT_MAX_IN_PLACE_SHRINK_RETRIES;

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
function normalizeRawCanvasEditsContainer(raw: unknown): unknown {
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

const PlannerOutputDecodeSchema = z.preprocess(
  normalizeRawCanvasEditsContainer,
  AutonomousMemoryPlanSchema,
);

const CompactionPlanSchema = z.preprocess(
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
 * 安全阀翻页交接（`safetyValveFork`）专用输出校验器：
 * - 首选格式：`{"canvasEdits":[{"op":"seal_and_fork","chapterSummary":"...","carryOverMarkdown":"..."}]}`；
 * - 容错格式：若模型在 `json_object` 模式下直接顶层输出 `{"op":"seal_and_fork","chapterSummary":"...","carryOverMarkdown":"..."}`
 *   （或用 `type` 代替 `op`），自动归一化为单元素 `canvasEdits` 数组，彻底消灭非必要的解析失败。
 */
const ForkHandoffPlanSchema = z.preprocess((raw) => {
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
  safetyValveRetryCount: number;
  safetyValveRescuedCount: number;
  voluntaryForkCount: number;
  safetyValveForkCount: number;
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
  readonly safetyValveRetries: number;
  readonly safetyValveRescued: boolean;
  readonly receipt: string;
}

/**
 * 生成 Freehand 风格的单行客观系统 Meter，如实汇报：
 * - 当前活跃页 Token 与舒适水位占比（`active_page_tokens`）及安全阀上限；
 * - 已封存历史章节数（`archived_chapters`）；
 * - 冷库无损原始节点数（`cold_store`）；
 * - 上一轮编辑结果回执（`last_edit`）。
 * 纯客观数值与事实反馈，不包含任何机械指令或增删规则清单。
 */
function formatCanvasMeterLine(input: {
  readonly activePageTokens: number;
  readonly targetTokens: number;
  readonly hardLimitTokens: number;
  readonly archivedChapterCount: number;
  readonly coldStoreNodeCount: number;
  readonly lastEditReceipt: string;
}): string {
  const pct = input.targetTokens > 0
    ? Math.round((input.activePageTokens / input.targetTokens) * 100)
    : 0;
  return `[meter] active_page_tokens: ${input.activePageTokens} / ${input.targetTokens} target (${pct}%, safety_valve: ${input.hardLimitTokens}) | archived_chapters: ${input.archivedChapterCount} | cold_store: ${input.coldStoreNodeCount} nodes | last_edit: ${input.lastEditReceipt}`;
}

/**
 * 构造 Autonomous Memory Planner 系统提示词（Freehand 范式 + V2.1.3 `seal_and_fork` 写满翻页通道）。
 *
 * 设计约束：
 * 1. 语言中性：自然保持与输入对话一致的语言；
 * 2. 对称原语：提供 `append` / `replace` / `rewrite` / `seal_and_fork`，显式给出精确字段名以防止 `json_object` 键名漂移；
 * 3. 主动放权：如实说明 `cold_store` 与 `working_canvas_chapters` 均为无损归档，当模型判断当前活跃页拥挤、
 *    难以原地精炼或对话进入新阶段时，可随时主动调用 `seal_and_fork` 封存旧页并开启干净新一页；
 * 4. 严格零机械规则：不写死“必须保留/删除哪些类别内容”或“必须压缩至 <= targetTokens”。
 */
function buildPlannerSystemPrompt(limits: WorkingCanvasLimits, overSoftLimit: boolean): string {
  const lines = [
    "You are the asynchronous Autonomous Memory Planner for Chorus Bot.",
    "Maintain three things: (1) update the bounded Active Working Canvas (`canvasEdits`), (2) archive durable details to the immutable cold store (`archiveNodes`), and (3) append non-destructive annotations to existing cold-store nodes when facts evolve or need clarification (`annotateNodes`).",
    "Language: naturally write and maintain the Working Canvas, chapter summaries, archived notes, and annotations in the same language as the input conversation (do not translate an English conversation into Chinese, or vice versa).",
    "Output strictly valid JSON matching this exact schema (do NOT rename keys):",
    '{"canvasEdits":[{"op":"append","newText":"..."} | {"op":"replace","oldText":"exact substring from currentCanvas.markdown","newText":"..."} | {"op":"rewrite","content":"full reorganized active-page markdown"} | {"op":"seal_and_fork","chapterSummary":"1-2 objective sentences with time span & key themes for the chapter index","carryOverMarkdown":"fresh active-page markdown carrying core context, open threads, and this turn\'s updates"}],"referencedNodeIdsToAdd":["nodeId"],"archiveNodes":[{"content":"...","evidenceQuote":"verbatim substring from userText","contextBrief":"optional","eventTime":"optional","corroboratesNodeId":"optional"}],"annotateNodes":[{"targetNodeId":"existingNodeId","note":"evolution/clarification note"}]}',
    "Field reminders: `append` and `replace` use `newText`; `rewrite` uses `content` (replacing ONLY the current active page atomically); `seal_and_fork` uses exact fields `op` (\"seal_and_fork\"), `chapterSummary`, and `carryOverMarkdown`; `replace.oldText` must match `currentCanvas.markdown` verbatim (any `archivedChapters` are read-only and cannot be targeted by `replace`); `annotateNodes` uses `targetNodeId`.",
    "Never fabricate facts the user did not say: every `archiveNodes[i].evidenceQuote` must be a verbatim contiguous substring of `userText` (never bot replies or quoted blocks).",
    "Skip pure filler, jokes, or meta-chatter about the bot with no lasting value; output empty arrays [] when nothing warrants an update.",
    "Workspace, chapter archive & cold-store boundary: the immutable cold store losslessly preserves all timestamped verbatim records (`cold_store` count in `meter`), and any sealed canvas pages are preserved losslessly in the immutable chapter archive (`archived_chapters` count in `meter`, summarized read-only in `archivedChapters`). The Active Working Canvas (`currentCanvas.markdown`) is a finite active page whose structure is completely free-form. Whenever you judge that the active page is getting crowded, difficult to refine in place, or the conversation is entering a new phase, you may freely use `seal_and_fork` to seal the current active page losslessly into the chapter archive and start a clean new active page.",
    `Objective meter reference: active page comfortable target ${limits.targetTokens} tokens | soft pressure watermark ${limits.softLimitTokens} tokens | physical safety valve ${limits.hardLimitTokens} tokens (applies only to the active page). All valid edits within ${limits.hardLimitTokens} tokens are accepted as-is; only edits exceeding the ${limits.hardLimitTokens}-token safety valve trigger an in-place trim retry followed by a page-fork handoff if still over limit.`,
    "Check `meter` in the user payload for live `active_page_tokens`, `archived_chapters`, `cold_store` readings, and `last_edit` feedback from the previous turn.",
    "Priority-layer directives are managed separately by the system guardrail; you have no write access to them and need not duplicate them on the canvas.",
    "If `missedRecallCandidates` is present in the input, the user corrected or reiterated an older cold-store record not covered by the canvas: promote the relevant clue onto the active canvas and include its `nodeId` in `referencedNodeIdsToAdd`.",
  ];
  if (overSoftLimit) {
    lines.push(
      `[Capacity Meter Notice] The active working canvas page is currently above the soft pressure watermark (${limits.softLimitTokens} tokens; comfortable target ${limits.targetTokens} tokens; physical safety valve ${limits.hardLimitTokens} tokens). All full timestamped records remain safely preserved in the cold store; you may either reorganize the active page in place with \`rewrite\` or losslessly seal this page and start a clean new page with \`seal_and_fork\` whenever you judge it helpful.`,
    );
  }
  return lines.join("\n");
}

/**
 * V2 记忆认知侧车。
 *
 * 三层物理隔离：
 * - Priority 层（`priorityRules`）：仅允许显式确定性 CRUD，异步整理器无写权限；
 * - Autonomous 层（`canvasManager` + `pragmatics` + `missAuditor`）：无枚举自由有界画布（含 `seal_and_fork` 独立章节归档）
 *   + 零 LLM 客观语用遥测 + 漏检冷库反查；
 * - Substrate 层（`coldStore`）：不可变冷库 + 非破坏性备注 + 在线 Embedding RRF 混合检索与平滑字面降级。
 */
export class MemorySidecar implements CognitiveSidecar {
  public readonly sidecarId = "memory";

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
  /** 会话级自由画布累计结果归因、安全阀重试与翻页遥测。 */
  readonly #sessionTelemetry = new Map<string, MutableCanvasSessionTelemetry>();
  #disposed = false;

  public constructor(options: MemorySidecarOptions = {}) {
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
   * 读取指定会话的自由画布累计遥测快照（5 类互斥结果计数 + 安全阀原地重试/救回 + 主动/兜底翻页与已封存章节数）。
   * `chapterCount` 直接从 `working_canvas_chapters` 实时读取，保证与持久化存储 100% 一致。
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
        safetyValveRetryCount: 0,
        safetyValveRescuedCount: 0,
        chapterCount,
        voluntaryForkCount: 0,
        safetyValveForkCount: 0,
      });
    }
    return Object.freeze({
      ...stats,
      chapterCount,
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
   * 4) 异步自主整理（冷库归档 / 非破坏性备注 / 自由画布编辑 + 主动 `seal_and_fork` + 安全阀原地重试与翻页交接兜底）；
   * 5) 产出带互斥归因（`canvasOutcome`）与翻页遥测的最新 V2 投影补丁供内核与评测消费。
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
        safetyValveRetries: 0,
        safetyValveRescued: false,
        voluntaryForked: false,
        safetyValveForked: false,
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
    let safetyValveRetries = 0;
    let safetyValveRescued = false;

    if (this.#llmClient !== undefined && !(this.#extractionSignal?.aborted ?? false)) {
      const coldStoreNodeCount = this.#countColdStoreNodes(input.sessionId);
      const lastEditReceipt = this.#lastEditReceipt.get(input.sessionId) ?? "none";
      try {
        const plan = await this.#planAutonomousUpdate({
          activePageMarkdown: activeMarkdownBefore,
          activePageTokens: activeTokensBefore,
          activePageChars: activeCharsBefore,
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

        // 3. 自由画布编辑（弹性区内一律落盘；支持主动 `seal_and_fork`；
        //    撞破安全阀 hardLimitTokens 时执行 1 次原地收缩重试，仍超限则由 `safetyValveFork` 接管翻页交接）。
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
          safetyValveRetries = applied.safetyValveRetries;
          safetyValveRescued = applied.safetyValveRescued;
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
      safetyValveRetries,
      safetyValveRescued,
      voluntaryForked,
      safetyValveForked,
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
      safetyValveRetries,
      safetyValveRescued,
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
      archivedChapterCount: input.archivedChapters.length,
      coldStoreNodeCount: input.coldStoreNodeCount,
      lastEditReceipt: input.lastEditReceipt,
    });

    // `meter` 置于载荷首字段，确保模型第一眼看到客观活跃页水位、已封存章节数、冷库节点数与上轮编辑回执。
    // `currentCanvas.markdown` 严格仅含当前活跃页本体；已封存章节单独放在只读字段 `archivedChapters` 中。
    const payload: Record<string, unknown> = {
      meter: meterLine,
      sessionTimestamp: nowIso,
      coldStoreNodeCount: input.coldStoreNodeCount,
      archivedChapterCount: input.archivedChapters.length,
      lastEditReceipt: input.lastEditReceipt,
      ...(input.archivedChapters.length > 0
        ? {
            archivedChapters: input.archivedChapters.map((ch) => ({
              chapterIndex: ch.chapterIndex,
              summary: ch.summary,
            })),
          }
        : {}),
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
      // 预留足够输出预算（>= 4096）以容纳逼近安全阀（2000 tokens）的完整 rewrite / seal_and_fork，避免中途截断触发 schemaFallback。
      maxOutputTokens: Math.max(4_096, limits.hardLimitTokens * 2),
      disableReasoning: true,
      ...(this.#extractionSignal !== undefined ? { signal: this.#extractionSignal } : {}),
    });
    return AutonomousMemoryPlanSchema.parse(raw);
  }

  /**
   * 落盘画布编辑，并在撞破物理安全阀 `hardLimitTokens` 时执行两级自救：
   *
   * 1. **常规路径（`<= hardLimitTokens`）**：
   *    - 普通编辑直接落盘；
   *    - 若模型主动使用了 `seal_and_fork`，在单事务内封存旧活跃页并开启新页，计入 `voluntaryForkCount`。
   * 2. **一级自救——原地收缩重试（默认 `maxInPlaceShrinkRetries = 1` 次，`chorus_canvas_compaction`）**：
   *    - 仅当首轮是常规编辑超限时执行（若首轮已是 `seal_and_fork` 超限，则直接进入翻页交接重试）；
   *    - 把超限候选草稿全文、当前估算 Token 与精确超额 Token 递回模型，允许模型返回精简 `rewrite` 或主动 `seal_and_fork`。
   * 3. **二级自救——安全阀翻页接管（1 次 `safetyValveFork` / `chorus_canvas_fork`）**：
   *    - 当原地收缩重试仍超限且当前存在非空旧活跃页时，不再直接回滚丢弃本轮会话；
   *    - 明确告知模型底座将把当前活跃页无损封存为第 `K` 章，请直接输出 `seal_and_fork`，给出 1–2 句 `chapterSummary`
   *      和包含核心背景、未完结线索与本轮最新进展的精简 `carryOverMarkdown`；
   *    - 成功落盘后记为 `applied` 与 `safetyValveForkCount += 1`（`hardLimitRollback = 0`）。
   * 4. **终极安全回滚**：
   *    - 仅当翻页交接请求仍解析失败或 `carryOverMarkdown` 依然超过 `hardLimitTokens` 时，
   *      SQLite 事务回滚零脏写（绝不残留空章节），并计入 `hardLimitRollback`。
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
          safetyValveRetries: 0,
          safetyValveRescued: false,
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
          safetyValveRetries: 0,
          safetyValveRescued: false,
          receipt: `applied_fork (sealed Ch.${chIdx}, active_page: ${first.nextTokens} tokens)`,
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
        safetyValveRetries: 0,
        safetyValveRescued: false,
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
        safetyValveRetries: 0,
        safetyValveRescued: false,
        receipt: `replaceMiss (oldText not found in current active page; unchanged at ${input.currentTokens} tokens — use exact substring, rewrite, or seal_and_fork)`,
      };
    }

    // 触发物理安全阀：无可用 LLM 或处于停机中止状态时直接回滚。
    const limits = this.canvasManager.limits;
    if (
      this.#llmClient === undefined
      || (this.#extractionSignal?.aborted ?? false)
    ) {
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
        safetyValveRetries: 0,
        safetyValveRescued: false,
        receipt: `hardLimitRollback (proposed ${first.currentTokens} > safety_valve ${first.hardLimitTokens} tokens, over_by ${first.excessTokens}; rolled back to ${input.currentTokens} tokens)`,
      };
    }

    let proposedContent = first.attemptedContent;
    let proposedTokens = first.currentTokens;
    let proposedChars = first.currentChars;
    let excessTokens = first.excessTokens;
    let attemptsMade = 0;

    // =========================================================================
    // 一级自救：原地收缩重试（默认 1 次；若首次即为主动 seal_and_fork 超限则跳过原地收缩直入翻页交接）
    // =========================================================================
    if (!first.wasForkAttempt && this.#maxInPlaceShrinkRetries > 0) {
      for (let attempt = 1; attempt <= this.#maxInPlaceShrinkRetries; attempt += 1) {
        if (this.#extractionSignal?.aborted) break;
        attemptsMade = attempt;

        const safetyMeterLine =
          `[safety_valve] proposed: ${proposedTokens} tokens (${proposedChars} chars), safety_valve: ${limits.hardLimitTokens} tokens, over_by: ${excessTokens} tokens (attempt ${attempt}/${this.#maxInPlaceShrinkRetries})`;

        const retryContextLine = attempt === 1
          ? `Trim and reorganize \`proposedDraftMarkdown\` in place using a single \`rewrite\` so the active page fits comfortably under the ${limits.hardLimitTokens}-token physical safety valve (comfortable target reference: ~${limits.targetTokens} tokens / ~${limits.targetTokens * 4} ASCII chars, leaving headroom for upcoming sessions) — or use \`seal_and_fork\` if starting a fresh page is cleaner.`
          : `Your previous trim attempt was STILL over the physical safety valve (proposed ${proposedTokens} > ${limits.hardLimitTokens} tokens, over_by ${excessTokens} tokens). Condense \`proposedDraftMarkdown\` substantially using \`rewrite\` (around ~${limits.targetTokens} tokens) or use \`seal_and_fork\` to seal the current page and start fresh.`;

        try {
          const retryRaw = await this.#llmClient.generateStructured({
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
                overByTokens: excessTokens,
                targetTokens: limits.targetTokens,
                softLimitTokens: limits.softLimitTokens,
                archivedChapterCount: input.existingChapters.length,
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
                safetyValveRetries: attemptsMade,
                safetyValveRescued: true,
                receipt: `intentionalNoOp (unchanged at ${retried.nextTokens} tokens after safety_valve retry #${attemptsMade})`,
              };
            }
            if (retried.forked) {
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
                safetyValveRetries: attemptsMade,
                safetyValveRescued: true,
                receipt: `applied_safety_valve_fork (sealed Ch.${chIdx}, active_page: ${retried.nextTokens} tokens on safety_valve retry #${attemptsMade})`,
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
              safetyValveRetries: attemptsMade,
              safetyValveRescued: true,
              receipt: `applied (${retried.prevTokens} -> ${retried.nextTokens} tokens, rescued on safety_valve retry #${attemptsMade})`,
            };
          }

          if (retried.reason === "hard_limit_exceeded") {
            proposedContent = retried.attemptedContent;
            proposedTokens = retried.currentTokens;
            proposedChars = retried.currentChars;
            excessTokens = retried.excessTokens;
          }
        } catch (error) {
          this.#reportExtractionError(error);
        }
      }
    }

    // =========================================================================
    // 二级自救：安全阀翻页接管（1 次 `safetyValveFork` / `chorus_canvas_fork`）
    // 仅当当前存在非空旧活跃页可封存时发起，把“高难度原地删减”转化为“旧页无损归档 + 新页轻装交接”。
    // =========================================================================
    const canForkCurrentPage = input.currentCanvasMarkdown.trim().length > 0;
    if (canForkCurrentPage && !(this.#extractionSignal?.aborted ?? false)) {
      const nextChapterIndex = input.existingChapters.length + 1;
      const forkMeterLine =
        `[safety_valve_fork] active_page_full (${input.currentTokens} tokens), over_limit_draft: ${proposedTokens} / ${limits.hardLimitTokens} tokens (over_by: ${excessTokens}) | sealing_as_chapter: Ch.${nextChapterIndex}`;

      try {
        const forkRaw = await this.#llmClient.generateStructured({
          profile: "sidecar_extract",
          systemPrompt: [
            `The current Active Working Canvas page is full and will be losslessly sealed as Chapter ${nextChapterIndex} (\`Ch.${nextChapterIndex}\`) in the immutable chapter archive.`,
            forkMeterLine,
            `Output a single \`seal_and_fork\` edit with:`,
            `1. \`chapterSummary\`: 1–2 concise, objective sentences summarizing the time span and key topics of \`pageToSealMarkdown\` for the read-only chapter index.`,
            `2. \`carryOverMarkdown\`: concise markdown for fresh Page ${nextChapterIndex + 1}, carrying over only core background, unresolved threads, and the latest updates from \`latestTurnText\` so it fits comfortably well below ${limits.hardLimitTokens} tokens (around ~${limits.targetTokens} tokens leaves generous headroom for future sessions).`,
            "Do NOT repeat the full history from `pageToSealMarkdown` — it is already safely archived in full, and all timestamped raw records remain in the cold store.",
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
              targetTokens: limits.targetTokens,
              overLimitDraftTokens: proposedTokens,
              overByTokens: excessTokens,
              ...(input.existingChapters.length > 0
                ? {
                    existingArchivedChapters: input.existingChapters.map((ch) => ({
                      chapterIndex: ch.chapterIndex,
                      summary: ch.summary,
                    })),
                  }
                : {}),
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
            safetyValveRetries: attemptsMade,
            safetyValveRescued: true,
            receipt: `applied_safety_valve_fork (sealed Ch.${chIdx}, active_page: ${forkApplied.nextTokens} tokens after safety_valve takeover)`,
          };
        }

        if (!forkApplied.ok && forkApplied.reason === "hard_limit_exceeded") {
          proposedTokens = forkApplied.currentTokens;
          excessTokens = forkApplied.excessTokens;
        }
      } catch (error) {
        this.#reportExtractionError(error);
      }
    }

    this.#reportCanvasWarning(
      `Canvas safety-valve retry + fork handoff exhausted (inPlaceRetries=${attemptsMade}/${this.#maxInPlaceShrinkRetries}, last proposed ${proposedTokens}/${limits.hardLimitTokens} tokens); rolled back to previous snapshot with zero dirty chapters.`,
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
      safetyValveRetries: attemptsMade,
      safetyValveRescued: false,
      receipt: `hardLimitRollback (proposed ${proposedTokens} > safety_valve ${limits.hardLimitTokens} tokens after ${attemptsMade} in-place retries + fork handoff; rolled back to ${input.currentTokens} tokens)`,
    };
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
      readonly safetyValveRetries: number;
      readonly safetyValveRescued: boolean;
      readonly voluntaryForked: boolean;
      readonly safetyValveForked: boolean;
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
        safetyValveRetryCount: 0,
        safetyValveRescuedCount: 0,
        voluntaryForkCount: 0,
        safetyValveForkCount: 0,
      };
      this.#sessionTelemetry.set(sessionId, stats);
    }
    stats.totalTurns += 1;
    stats[update.outcome] += 1;
    if (update.outcome === "applied" && update.isCompact) {
      stats.compactApplied += 1;
    }
    stats.safetyValveRetryCount += update.safetyValveRetries;
    if (update.safetyValveRescued) {
      stats.safetyValveRescuedCount += 1;
    }
    if (update.voluntaryForked) {
      stats.voluntaryForkCount += 1;
    }
    if (update.safetyValveForked) {
      stats.safetyValveForkCount += 1;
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
