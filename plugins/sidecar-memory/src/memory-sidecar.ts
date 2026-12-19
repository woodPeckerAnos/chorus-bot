/**
 * MemorySidecar 模块入口。
 *
 * `MemorySidecar` 实现认知侧车的提交、规划、画布整理与记忆召回协调，并 re-export
 * schema、格式化与公开类型。子模块位于 `./memory-sidecar/`：`schemas.ts` 管理契约，
 * `planner.ts` 生成计划，`safety-valve.ts`、`in-place-retry.ts` 与 `fork-handoff.ts`
 * 处理安全阀和重试，`runtime.ts`、`telemetry.ts`、`canvas-types.ts` 提供上下文与遥测。
 */
import type {
  CognitiveSidecar,
  ConsolidationStrategy,
  MemoryRecallPayload,
  RecalledMemoryNode,
} from "@chorus-bot/contracts";
import { MemoryColdStore } from "./memory-cold-store.js";
import { MemoryDatabase } from "./memory-db.js";
import { planAutonomousUpdate } from "./memory-sidecar/planner.js";
import type { MemorySidecarRuntime } from "./memory-sidecar/runtime.js";
import { applyCanvasWithSafetyValveRetry } from "./memory-sidecar/safety-valve.js";
import { DEFAULT_MAX_IN_PLACE_SHRINK_RETRIES } from "./memory-sidecar/schemas.js";
import {
  recordSessionTelemetry,
  snapshotCanvasTelemetry,
  type MutableCanvasSessionTelemetry,
} from "./memory-sidecar/telemetry.js";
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
import { renderArchivedChaptersIndex, WorkingCanvasManager } from "./working-canvas-manager.js";

export {
  AutonomousMemoryPlanSchema,
  CompactionPlanSchema,
  DEFAULT_MAX_IN_PLACE_SHRINK_RETRIES,
  DEFAULT_MAX_SAFETY_RETRIES,
  ForkHandoffPlanSchema,
  formatCanvasMeterLine,
  formatForkReceipt,
  normalizeRawCanvasEditsContainer,
  PlannerOutputDecodeSchema,
  RECENT_ARCHIVED_CHAPTERS_CONTEXT_LIMIT,
  selectRecentArchivedChapters,
  type AutonomousMemoryPlan,
} from "./memory-sidecar/schemas.js";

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
        options.maxInPlaceShrinkRetries ??
          options.maxSafetyRetries ??
          DEFAULT_MAX_IN_PLACE_SHRINK_RETRIES,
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
      ...(options.onExtractionError !== undefined
        ? { onEmbeddingError: options.onExtractionError }
        : {}),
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
    return snapshotCanvasTelemetry(this.#sessionTelemetry.get(sessionId), chapterCount);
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
    const pragmaticTelemetry =
      activePage === undefined || activePage.activeMarkdown.length === 0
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
    const chaptersBefore =
      activePageBefore?.chapters ?? this.canvasManager.listChapters(input.sessionId);
    const archivedIndexTokensBefore =
      activePageBefore?.archivedIndexTokens ??
      (chaptersBefore.length > 0
        ? estimateCanvasTokens(renderArchivedChaptersIndex(chaptersBefore))
        : 0);
    const totalProjectionTokensBefore =
      activePageBefore?.totalProjectionTokens ?? activeTokensBefore + archivedIndexTokensBefore;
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
      recordSessionTelemetry(this.#sessionTelemetry, input.sessionId, {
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
      const runtime = this.#runtimeContext();
      const coldStoreNodeCount = this.#countColdStoreNodes(input.sessionId);
      const lastEditReceipt = this.#lastEditReceipt.get(input.sessionId) ?? "none";
      try {
        const plan = await planAutonomousUpdate(runtime, {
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
            ...(item.corroboratesNodeId !== undefined
              ? { corroboratesNodeId: item.corroboratesNodeId }
              : {}),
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
        const nodeRefsToAdd = [...plan.referencedNodeIdsToAdd, ...archivedNodeIds];
        if (plan.canvasEdits.length > 0) {
          const applied = await applyCanvasWithSafetyValveRetry(runtime, {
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

    recordSessionTelemetry(this.#sessionTelemetry, input.sessionId, {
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
    if (
      canvasUpdated &&
      activePageAfter !== undefined &&
      activePageAfter.activeMarkdown.length > 0
    ) {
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
  #runtimeContext(): MemorySidecarRuntime {
    return {
      canvasManager: this.canvasManager,
      llmClient: this.#llmClient,
      maxInPlaceShrinkRetries: this.#maxInPlaceShrinkRetries,
      extractionSignal: this.#extractionSignal,
      now: this.#now,
      reportExtractionError: (error) => this.#reportExtractionError(error),
      reportCanvasWarning: (warning) => this.#reportCanvasWarning(warning),
    };
  }

  #countColdStoreNodes(sessionId: string): number {
    const row = this.#db
      .prepare("SELECT COUNT(*) AS cnt FROM memory_nodes WHERE session_id = ?")
      .get(sessionId) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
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
