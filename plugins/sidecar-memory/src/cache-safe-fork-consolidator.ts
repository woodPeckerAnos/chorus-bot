/**
 * Cache-safe fork consolidator 模块入口。
 *
 * `CacheSafeForkConsolidator` 在预算内整理旧轮次并生成稳定的后续回忆前缀，包含失败重试、
 * 安全阀和遥测。公开类型位于 `./cache-safe-fork-consolidator/types.ts`，JSON 抽取、提示词
 * 构造与安全阀实现分别位于同目录的 `json.ts`、`prompt.ts`、`safety-valve.ts`。
 */
import { estimateCanvasTokens } from "@chorus-bot/contracts";
import { computeCacheHitRate, type LlmClient, type LlmMessage } from "@chorus-bot/llm";
import type { MemoryColdStore } from "./memory-cold-store.js";
import type { MemoryDatabase } from "./memory-db.js";
import {
  AutonomousMemoryPlanSchema,
  DEFAULT_MAX_IN_PLACE_SHRINK_RETRIES,
  formatCanvasMeterLine,
  PlannerOutputDecodeSchema,
} from "./memory-sidecar.js";
import type { CanvasEditOutcome, CanvasSessionTelemetry } from "./types.js";
import {
  renderArchivedChaptersIndex,
  type WorkingCanvasManager,
} from "./working-canvas-manager.js";
import {
  combineAbortSignals,
  extractTrailingJsonWithSchema,
} from "./cache-safe-fork-consolidator/json.js";
import { buildForkConsolidationUserMessage } from "./cache-safe-fork-consolidator/prompt.js";
import {
  applyCanvasWithSafetyValve,
  type CacheSafeForkSafetyValveHost,
} from "./cache-safe-fork-consolidator/safety-valve.js";
import {
  DEFAULT_EPOCH_FORK_MAX_RETRIES,
  type CacheSafeForkConsolidatorOptions,
  type ForkAccumulatedUsage,
  type ForkConsolidateInput,
  type ForkConsolidationResult,
  type MutableForkSessionTelemetry,
} from "./cache-safe-fork-consolidator/types.js";

export { extractTrailingJsonWithSchema } from "./cache-safe-fork-consolidator/json.js";
export { buildForkConsolidationUserMessage } from "./cache-safe-fork-consolidator/prompt.js";
export {
  DEFAULT_EPOCH_FORK_MAX_RETRIES,
  type CacheSafeForkConsolidatorOptions,
  type ForkAccumulatedUsage,
  type ForkConsolidateInput,
  type ForkConsolidationResult,
  type ForkStablePrefix,
} from "./cache-safe-fork-consolidator/types.js";

/**
 * 同模型 Cache-Safe Fork 全局记忆整理器（V2.2）。
 *
 * 核心不变量：
 * 1. **变体 A Wire 层热缓存 100% 对齐：** 原样沿用主循环/主 Talker 的 `profile`、`disableReasoning`
 *    （严禁擅自切为 `reasoning_effort: "none"`）、`promptCacheKey`/`sessionId` 缓存亲和头、
 *    字节一致的 `cacheableSystemPrefix`、`prioritySystemContext`、原子消息前缀与 `tools`（如 `[BASH_TOOL]`）；
 *    绝不传 `tool_choice: "none"`，绝不使用会隐式改写系统提示的 `response_format` / `json_schema`，
 *    仅靠末尾 `forkUserMessage` 指令禁调工具并输出 JSON；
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
    const chaptersBefore =
      activePageBefore?.chapters ?? this.#canvasManager.listChapters(input.sessionId);
    const archivedIndexTokensBefore =
      activePageBefore?.archivedIndexTokens ??
      (chaptersBefore.length > 0
        ? estimateCanvasTokens(renderArchivedChaptersIndex(chaptersBefore))
        : 0);
    const totalProjectionTokensBefore =
      activePageBefore?.totalProjectionTokens ?? activeTokensBefore + archivedIndexTokensBefore;
    const limits = this.#canvasManager.limits;
    const overSoftLimitBefore = activeTokensBefore > limits.softLimitTokens;
    const coldStoreNodeCount = this.#countColdStoreNodes(input.sessionId);
    const lastEditReceipt = this.#lastEditReceipt.get(input.sessionId) ?? "none";

    const finalizeUsage = (): ForkAccumulatedUsage => {
      const hitRate =
        usageAcc.promptTokens > 0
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

    const invokeForkStream = async (trailingMessages: readonly LlmMessage[]): Promise<string> => {
      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new Error("Fork consolidation aborted.");
      }
      let collected = "";
      const stream = this.#llmClient.streamChat({
        // 变体 A 热缓存铁律：原样复用主循环 profile、推理开关、缓存路由头与 tools，严禁传 tool_choice: "none"。
        profile: input.stablePrefix.profile ?? "talker_chat",
        ...(input.stablePrefix.disableReasoning !== undefined
          ? { disableReasoning: input.stablePrefix.disableReasoning }
          : {}),
        ...(input.stablePrefix.promptCacheKey !== undefined
          ? { promptCacheKey: input.stablePrefix.promptCacheKey }
          : {}),
        ...(input.stablePrefix.sessionId !== undefined
          ? { sessionId: input.stablePrefix.sessionId }
          : {}),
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
          usageAcc.totalTokens += u.totalTokens ?? (u.inputTokens ?? 0) + (u.outputTokens ?? 0);
          usageAcc.cachedPromptTokens += u.cachedPromptTokens ?? 0;
          this.#onUsage?.(u);
        },
      });
      for await (const chunk of stream) {
        if (signal?.aborted) {
          throw signal.reason instanceof Error
            ? signal.reason
            : new Error("Fork consolidation aborted.");
        }
        collected += chunk;
      }
      return collected;
    };

    try {
      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new Error("Fork consolidation aborted.");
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

      const firstReplyText = await invokeForkStream([{ role: "user", content: forkUserMessage }]);
      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new Error("Fork consolidation aborted.");
      }

      const rawPlan = extractTrailingJsonWithSchema(firstReplyText, PlannerOutputDecodeSchema);
      const plan = AutonomousMemoryPlanSchema.parse(rawPlan);

      // 1. 冷库归档（若未禁用）
      const archivedNodeIds: string[] = [];
      const userSource =
        input.userUtteranceSource ??
        input.stablePrefix.messages
          .filter((m) => m.role === "user" && !m.content.startsWith("[meter] "))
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
            ...(item.corroboratesNodeId !== undefined
              ? { corroboratesNodeId: item.corroboratesNodeId }
              : {}),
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
   * 复用 V2.1.3a 画布安全阀两级自救，同时让重试继续沿着同一个 Fork 热前缀末尾追加反馈消息。
   * 具体逻辑位于 `cache-safe-fork-safety-valve.ts`。
   */
  async #applyCanvasWithSafetyValve(input: Parameters<typeof applyCanvasWithSafetyValve>[1]) {
    return applyCanvasWithSafetyValve(this.#safetyValveHost(), input);
  }

  #safetyValveHost(): CacheSafeForkSafetyValveHost {
    return {
      canvasManager: this.#canvasManager,
      maxForkRetries: this.#maxForkRetries,
      maxInPlaceShrinkRetries: this.#maxInPlaceShrinkRetries,
      epochForkCarryOverFallbackTokens: this.#epochForkCarryOverFallbackTokens,
      reportExtractionError: (error) => this.#reportExtractionError(error),
      reportCanvasWarning: (warning) => this.#reportCanvasWarning(warning),
    };
  }
  #countColdStoreNodes(sessionId: string): number {
    if (this.#database === undefined) return 0;
    const row = this.#database
      .prepare("SELECT COUNT(*) AS cnt FROM memory_nodes WHERE session_id = ?")
      .get(sessionId) as { cnt?: number } | undefined;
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
