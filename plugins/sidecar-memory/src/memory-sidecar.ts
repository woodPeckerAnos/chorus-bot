import { z } from "zod";
import type {
  CognitiveSidecar,
  MemoryRecallPayload,
  RecalledMemoryNode,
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
  WorkingCanvasManager,
  type WorkingCanvasLimits,
} from "./working-canvas-manager.js";

/** 安全阀超限原地裁切的默认最大重试次数。 */
export const DEFAULT_MAX_SAFETY_RETRIES = 2;

/**
 * Autonomous 记忆整理计划 Schema（严格零语义分类枚举、零修订原因枚举）。
 *
 * 仅提供三个极简原语：
 * 1. `canvasEdits` + `referencedNodeIdsToAdd`：局部或整块编辑自由有界画布；
 * 2. `archiveNodes`：向不可变冷库归档新事实（必须带原文 evidenceQuote）；
 * 3. `annotateNodes`：为已有冷库节点追加非破坏性自由备注。
 *
 * Priority 护栏层规则完全不在此 Schema 中，模型无权修改或删除 Priority 层。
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

const CompactionPlanSchema = z.object({
  canvasEdits: z.array(CanvasEditOpSchema).min(1),
});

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
}

interface SafetyValveApplyOutcome {
  readonly outcome: CanvasEditOutcome;
  readonly changed: boolean;
  readonly isCompact: boolean;
  readonly canvasVersion: number;
  readonly prevTokens: number;
  readonly nextTokens: number;
  readonly safetyValveRetries: number;
  readonly safetyValveRescued: boolean;
  readonly receipt: string;
}

/**
 * 生成 Freehand 风格的单行客观系统 Meter，包含当前画布水位、冷库无损节点数与上轮编辑回执。
 * 纯客观数值与事实反馈，不包含任何机械指令或删除清单。
 */
function formatCanvasMeterLine(input: {
  readonly currentTokens: number;
  readonly targetTokens: number;
  readonly hardLimitTokens: number;
  readonly coldStoreNodeCount: number;
  readonly lastEditReceipt: string;
}): string {
  const pct = input.targetTokens > 0
    ? Math.round((input.currentTokens / input.targetTokens) * 100)
    : 0;
  return `[meter] canvas: ${input.currentTokens} / ${input.targetTokens} target tokens (${pct}%, safety_valve: ${input.hardLimitTokens}) | cold_store: ${input.coldStoreNodeCount} nodes | last_edit: ${input.lastEditReceipt}`;
}

/**
 * 构造 Autonomous Memory Planner 系统提示词（Freehand 范式）。
 *
 * 设计约束：
 * 1. 语言中性：自然保持与输入对话一致的语言；
 * 2. 对称原语：提供 `append` / `replace` / `rewrite`，模型完全自主决定何时整理与重组；
 * 3. 客观 Meter 与冷库边界：如实说明底层冷库已无损保存全部带时间戳原文节点，画布仅是有限容量的活跃工作区；
 *    绝不写死“必须压缩到 <= targetTokens”或“必须删除哪些类型内容”的机械规则。
 */
function buildPlannerSystemPrompt(limits: WorkingCanvasLimits, overSoftLimit: boolean): string {
  const lines = [
    "You are the asynchronous Autonomous Memory Planner for Chorus Bot.",
    "Maintain three things: (1) update the bounded Working Canvas (`canvasEdits`), (2) archive durable details to the immutable cold store (`archiveNodes`), and (3) append non-destructive annotations to existing cold-store nodes when facts evolve or need clarification (`annotateNodes`).",
    "Language: naturally write and maintain the Working Canvas, archived notes, and annotations in the same language as the input conversation (do not translate an English conversation into Chinese, or vice versa).",
    "Output strictly valid JSON matching this exact schema (do NOT rename keys):",
    '{"canvasEdits":[{"op":"append","newText":"..."} | {"op":"replace","oldText":"exact substring from currentCanvas.markdown","newText":"..."} | {"op":"rewrite","content":"full reorganized canvas markdown"}],"referencedNodeIdsToAdd":["nodeId"],"archiveNodes":[{"content":"...","evidenceQuote":"verbatim substring from userText","contextBrief":"optional","eventTime":"optional","corroboratesNodeId":"optional"}],"annotateNodes":[{"targetNodeId":"existingNodeId","note":"evolution/clarification note"}]}',
    "Field reminders: `append` and `replace` use `newText`; `rewrite` uses `content` (replacing the entire canvas atomically); `replace.oldText` must match `currentCanvas.markdown` verbatim; `annotateNodes` uses `targetNodeId`.",
    "Never fabricate facts the user did not say: every `archiveNodes[i].evidenceQuote` must be a verbatim contiguous substring of `userText` (never bot replies or quoted blocks).",
    "Skip pure filler, jokes, or meta-chatter about the bot with no lasting value; output empty arrays [] when nothing warrants an update.",
    "Workspace & cold-store boundary: the underlying immutable cold store losslessly preserves all timestamped verbatim records (`cold_store` count in `meter`). The Working Canvas is a finite active workspace; its structure is completely free-form, and when or how to condense or reorganize it with `rewrite` is entirely your judgment.",
    `Objective meter reference: comfortable target ${limits.targetTokens} tokens | soft pressure watermark ${limits.softLimitTokens} tokens | physical safety valve ${limits.hardLimitTokens} tokens. All valid edits within ${limits.hardLimitTokens} tokens are accepted as-is; only edits exceeding the ${limits.hardLimitTokens}-token safety valve trigger an in-place trim retry.`,
    "Check `meter` in the user payload for live capacity readings and `last_edit` feedback from the previous turn (such as `applied`, `replaceMiss`, `hardLimitRollback`, or `schemaFallback`).",
    "Priority-layer directives are managed separately by the system guardrail; you have no write access to them and need not duplicate them on the canvas.",
    "If `missedRecallCandidates` is present in the input, the user corrected or reiterated an older cold-store record not covered by the canvas: promote the relevant clue onto the canvas and include its `nodeId` in `referencedNodeIdsToAdd`.",
  ];
  if (overSoftLimit) {
    lines.push(
      `[Capacity Meter Notice] The Working Canvas is currently above the soft pressure watermark (${limits.softLimitTokens} tokens; comfortable target ${limits.targetTokens} tokens; physical safety valve ${limits.hardLimitTokens} tokens). All full timestamped records remain safely preserved in the cold store; you may reorganize or condense the canvas with \`rewrite\` whenever you judge it helpful.`,
    );
  }
  return lines.join("\n");
}

/**
 * V2 记忆认知侧车。
 *
 * 三层物理隔离：
 * - Priority 层（`priorityRules`）：仅允许显式确定性 CRUD，异步整理器无写权限；
 * - Autonomous 层（`canvasManager` + `pragmatics` + `missAuditor`）：无枚举自由有界画布 + 零 LLM 客观语用遥测 + 漏检冷库反查；
 * - Substrate 层（`coldStore`）：不可变冷库 + 非破坏性备注 + 在线 Embedding RRF 混合检索与平滑字面降级。
 */
export class MemorySidecar implements CognitiveSidecar {
  public readonly sidecarId = "memory";

  readonly #db: MemoryDatabase;
  readonly #llmClient: MemorySidecarOptions["llmClient"];
  readonly #maxSafetyRetries: number;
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
  /** 会话级自由画布累计结果归因与安全阀重试遥测。 */
  readonly #sessionTelemetry = new Map<string, MutableCanvasSessionTelemetry>();
  #disposed = false;

  public constructor(options: MemorySidecarOptions = {}) {
    this.#now = options.now ?? (() => new Date());
    this.#llmClient = options.llmClient;
    this.#maxSafetyRetries = Math.max(
      0,
      Math.floor(options.maxSafetyRetries ?? DEFAULT_MAX_SAFETY_RETRIES),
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
   * 读取指定会话的自由画布累计遥测快照（5 类互斥结果计数 + 安全阀重试/救回计数）。
   */
  public getCanvasTelemetry(sessionId: string): CanvasSessionTelemetry {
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
      });
    }
    return Object.freeze({ ...stats });
  }

  /**
   * 0ms 同步读取当前会话的 V2 MindState 投影（Priority 规则 + 当前画布 + 语用遥测）。
   * 不调用 LLM，不调用在线 Embedding，供内核热路径直接挂载。
   */
  public getSessionProjection(sessionId: string): MemoryV2MindStateProjection {
    if (this.#disposed || sessionId.trim().length === 0) {
      return { priorityDirectives: [], pragmaticTelemetry: [] };
    }
    const priorityDirectives = this.priorityRules.listActiveDirectives(sessionId);
    const workingCanvas = this.canvasManager.getCurrentSnapshot(sessionId);
    const pragmaticTelemetry = workingCanvas === undefined
      ? []
      : this.pragmatics.getTelemetry(sessionId, workingCanvas.contentMarkdown, this.#now());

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
   * 4) 异步自主整理（冷库归档 / 非破坏性备注 / 自由画布编辑 + 安全阀带超限草稿原地重试）；
   * 5) 产出带互斥归因（`canvasOutcome`）的最新 V2 投影补丁供内核与遥测消费。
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

    // 无论本轮是否需要语义整理，都先更新零 LLM 客观语用遥测。
    const canvasBefore = this.canvasManager.getCurrentSnapshot(input.sessionId);
    const tokensBefore = canvasBefore === undefined
      ? 0
      : (canvasBefore.estimatedTokens ?? estimateCanvasTokens(canvasBefore.contentMarkdown));
    if (canvasBefore !== undefined && canvasBefore.contentMarkdown.length > 0) {
      this.pragmatics.recordTurn({
        sessionId: input.sessionId,
        canvasMarkdown: canvasBefore.contentMarkdown,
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
      });
      return this.#buildCommitResult(input.sessionId, {
        turnId: currentSeq,
        remembered: false,
        archivedNodeIds: [],
        annotatedNodeIds: [],
        canvasVersion: canvasBefore?.canvasVersion ?? 0,
        canvasUpdated: false,
        canvasCompacted: false,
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
      currentCanvasReferencedNodeIds: canvasBefore?.referencedNodeIds ?? [],
      recalledNodeIdsInTurn: recentlyRecalled.map((node) => node.nodeId),
      ...(this.#extractionSignal !== undefined ? { signal: this.#extractionSignal } : {}),
    });

    const archivedNodeIds: string[] = [];
    const annotatedNodeIds: string[] = [];
    let canvasUpdated = false;
    let canvasCompacted = false;
    let canvasVersion = canvasBefore?.canvasVersion ?? 0;
    let canvasOutcome: CanvasEditOutcome = "intentionalNoOp";
    let safetyValveRetries = 0;
    let safetyValveRescued = false;

    if (this.#llmClient !== undefined && !(this.#extractionSignal?.aborted ?? false)) {
      const coldStoreNodeCount = this.#countColdStoreNodes(input.sessionId);
      const lastEditReceipt = this.#lastEditReceipt.get(input.sessionId) ?? "none";
      try {
        const plan = await this.#planAutonomousUpdate({
          currentCanvasMarkdown: canvasBefore?.contentMarkdown ?? "",
          currentTokens: tokensBefore,
          currentChars: canvasBefore?.charCount ?? 0,
          overSoftLimit: this.canvasManager.isOverSoftLimit(canvasBefore),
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

        // 3. 自由画布编辑（弹性区内一律落盘；仅撞破安全阀 hardLimitTokens 时触发带超限草稿原地重试）。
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
            currentCanvasMarkdown: canvasBefore?.contentMarkdown ?? "",
            currentCanvasVersion: canvasVersion,
            currentTokens: tokensBefore,
          });
          canvasVersion = applied.canvasVersion;
          canvasUpdated = applied.changed;
          canvasCompacted = applied.isCompact;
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
            `intentionalNoOp (unchanged at ${tokensBefore} tokens)`,
          );
        }
      } catch (error) {
        this.#reportExtractionError(error);
        canvasOutcome = "schemaFallback";
        this.#lastEditReceipt.set(
          input.sessionId,
          `schemaFallback (planner JSON/schema or LLM error; canvas unchanged at ${tokensBefore} tokens)`,
        );
      }
    }

    this.#recordSessionTelemetry(input.sessionId, {
      outcome: canvasOutcome,
      isCompact: canvasCompacted,
      safetyValveRetries,
      safetyValveRescued,
    });

    // 若画布本轮新增了线索，补录一次本轮语用遥测。
    const canvasAfter = this.canvasManager.getCurrentSnapshot(input.sessionId);
    if (canvasUpdated && canvasAfter !== undefined && canvasAfter.contentMarkdown.length > 0) {
      this.pragmatics.recordTurn({
        sessionId: input.sessionId,
        canvasMarkdown: canvasAfter.contentMarkdown,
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
    readonly currentCanvasMarkdown: string;
    readonly currentTokens: number;
    readonly currentChars: number;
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
      currentTokens: input.currentTokens,
      targetTokens: limits.targetTokens,
      hardLimitTokens: limits.hardLimitTokens,
      coldStoreNodeCount: input.coldStoreNodeCount,
      lastEditReceipt: input.lastEditReceipt,
    });

    // `meter` 置于载荷首字段，确保模型第一眼看到客观水位、冷库节点数与上轮编辑回执。
    const payload: Record<string, unknown> = {
      meter: meterLine,
      sessionTimestamp: nowIso,
      coldStoreNodeCount: input.coldStoreNodeCount,
      lastEditReceipt: input.lastEditReceipt,
      currentCanvas: {
        markdown: input.currentCanvasMarkdown,
        estimatedTokens: input.currentTokens,
        charCount: input.currentChars,
        remainingSafetyValveTokens: Math.max(0, limits.hardLimitTokens - input.currentTokens),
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
      schema: AutonomousMemoryPlanSchema,
      schemaName: "chorus_autonomous_memory_plan",
      messages: [{ role: "user", content: JSON.stringify(payload) }],
      temperature: 0,
      // 预留足够输出预算（>= 4096）以容纳逼近安全阀（2000 tokens）的完整 rewrite + JSON 转义与归档，避免中途截断触发 schemaFallback。
      maxOutputTokens: Math.max(4_096, limits.hardLimitTokens * 2),
      disableReasoning: true,
      ...(this.#extractionSignal !== undefined ? { signal: this.#extractionSignal } : {}),
    });
    return AutonomousMemoryPlanSchema.parse(raw);
  }

  /**
   * 落盘画布编辑并在撞破物理安全阀 `hardLimitTokens` 时执行“带超限草稿原地重试”。
   *
   * - 弹性区内（`<= hardLimitTokens`）：直接落盘，不触发任何重试；
   * - `replace.oldText` 未命中：不重试、明确返回 `replaceMiss` 并在下轮 `[meter]` 给出回执；
   * - 撞破 `hardLimitTokens`：最多执行 `maxSafetyRetries`（默认 2）次原地裁切重试，
   *   每次把**超限候选画布全文**、**当前估算 Token**、**安全阀上限**与**精确超额 Token**
   *   直接递回给模型，请它原地返回精简后的 `rewrite`（或裁剪编辑）；
   * - 仅当重试耗尽仍超过安全阀时才回滚至上一稳定快照并记为 `hardLimitRollback`。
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
          canvasVersion: first.snapshot.canvasVersion,
          prevTokens: first.prevTokens,
          nextTokens: first.nextTokens,
          safetyValveRetries: 0,
          safetyValveRescued: false,
          receipt: `intentionalNoOp (unchanged at ${first.nextTokens} tokens)`,
        };
      }
      return {
        outcome: "applied",
        changed: true,
        isCompact: first.isCompact,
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
        `Canvas edit rejected (replaceMiss): oldText not found in current canvas.`,
      );
      return {
        outcome: "replaceMiss",
        changed: false,
        isCompact: false,
        canvasVersion: input.currentCanvasVersion,
        prevTokens: input.currentTokens,
        nextTokens: input.currentTokens,
        safetyValveRetries: 0,
        safetyValveRescued: false,
        receipt: `replaceMiss (oldText not found in current canvas; unchanged at ${input.currentTokens} tokens — use exact substring or rewrite)`,
      };
    }

    // 触发物理安全阀：携带超限草稿全文与精确超额 Token 原地裁切重试（默认最多 2 次）。
    const limits = this.canvasManager.limits;
    if (
      this.#maxSafetyRetries <= 0
      || this.#llmClient === undefined
      || (this.#extractionSignal?.aborted ?? false)
    ) {
      this.#reportCanvasWarning(
        `Canvas edit exceeded hardLimitTokens (${first.currentTokens}/${first.hardLimitTokens}, over_by ${first.excessTokens}); rolled back.`,
      );
      return {
        outcome: "hardLimitRollback",
        changed: false,
        isCompact: false,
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

    for (let attempt = 1; attempt <= this.#maxSafetyRetries; attempt += 1) {
      if (this.#extractionSignal?.aborted) break;
      attemptsMade = attempt;

      const safetyMeterLine =
        `[safety_valve] proposed: ${proposedTokens} tokens (${proposedChars} chars), safety_valve: ${limits.hardLimitTokens} tokens, over_by: ${excessTokens} tokens (attempt ${attempt}/${this.#maxSafetyRetries})`;

      // 第 2 次及以后重试时客观告知上一次裁剪仍未低于安全阀，避免模型仅微调数词再次贴墙。
      const retryContextLine = attempt === 1
        ? `Trim and reorganize \`proposedDraftMarkdown\` in place using a single \`rewrite\` so it fits comfortably under the ${limits.hardLimitTokens}-token physical safety valve (comfortable target reference: ~${limits.targetTokens} tokens / ~${limits.targetTokens * 4} ASCII chars, leaving headroom for upcoming sessions).`
        : `Your previous trim attempt was STILL over the physical safety valve (proposed ${proposedTokens} > ${limits.hardLimitTokens} tokens, over_by ${excessTokens} tokens). Condense \`proposedDraftMarkdown\` more substantially using a single \`rewrite\` so it is well below ${limits.hardLimitTokens} tokens (around ~${limits.targetTokens} tokens leaves ample headroom).`;

      try {
        const retryRaw = await this.#llmClient.generateStructured({
          profile: "sidecar_extract",
          systemPrompt: [
            "Your proposed Working Canvas draft exceeded the physical safety valve and could not be committed yet.",
            safetyMeterLine,
            retryContextLine,
            "Preserve the same language as the draft. All full timestamped records remain losslessly stored in the cold store, so you are free to synthesize older details concisely.",
            'Return strictly valid JSON with a single `rewrite` edit matching: {"canvasEdits":[{"op":"rewrite","content":"..."}]}.',
          ].join("\n"),
          schema: CompactionPlanSchema,
          schemaName: "chorus_canvas_compaction",
          messages: [{
            role: "user",
            content: JSON.stringify({
              safetyValveMeter: safetyMeterLine,
              attempt,
              maxSafetyRetries: this.#maxSafetyRetries,
              proposedTokens,
              proposedChars,
              safetyValveTokens: limits.hardLimitTokens,
              overByTokens: excessTokens,
              targetTokens: limits.targetTokens,
              softLimitTokens: limits.softLimitTokens,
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
              canvasVersion: retried.snapshot.canvasVersion,
              prevTokens: retried.prevTokens,
              nextTokens: retried.nextTokens,
              safetyValveRetries: attemptsMade,
              safetyValveRescued: true,
              receipt: `intentionalNoOp (unchanged at ${retried.nextTokens} tokens after safety_valve retry #${attemptsMade})`,
            };
          }
          return {
            outcome: "applied",
            changed: true,
            isCompact: true,
            canvasVersion: retried.snapshot.canvasVersion,
            prevTokens: retried.prevTokens,
            nextTokens: retried.nextTokens,
            safetyValveRetries: attemptsMade,
            safetyValveRescued: true,
            receipt: `applied (${retried.prevTokens} -> ${retried.nextTokens} tokens, rescued on safety_valve retry #${attemptsMade})`,
          };
        }

        if (retried.reason === "hard_limit_exceeded") {
          // 下一次原地重试基于最新一次仍超限的草稿继续裁剪，持续缩小差距。
          proposedContent = retried.attemptedContent;
          proposedTokens = retried.currentTokens;
          proposedChars = retried.currentChars;
          excessTokens = retried.excessTokens;
        }
      } catch (error) {
        this.#reportExtractionError(error);
      }
    }

    this.#reportCanvasWarning(
      `Canvas safety-valve retry exhausted (${attemptsMade}/${this.#maxSafetyRetries}, last proposed ${proposedTokens}/${limits.hardLimitTokens} tokens); rolled back to previous snapshot.`,
    );
    return {
      outcome: "hardLimitRollback",
      changed: false,
      isCompact: false,
      canvasVersion: input.currentCanvasVersion,
      prevTokens: input.currentTokens,
      nextTokens: input.currentTokens,
      safetyValveRetries: attemptsMade,
      safetyValveRescued: false,
      receipt: `hardLimitRollback (proposed ${proposedTokens} > safety_valve ${limits.hardLimitTokens} tokens after ${attemptsMade} retries; rolled back to ${input.currentTokens} tokens)`,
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
