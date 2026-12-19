import { randomUUID } from "node:crypto";
import {
  createTurnLatencyTrace,
  DEFAULT_MAX_FACTS_RETAINED,
  DEFAULT_MAX_SUMMARY_CHARS,
  getCurrentTurnTrace,
  PragmaticTelemetryItemSchema,
  PriorityDirectiveSchema,
  runWithTurnTrace,
  SparkUrgencySchema,
  WorkingCanvasProjectionSchema,
  type CognitiveSidecar,
  type ConsolidationStrategy,
  type DomainEvent,
  type MindState,
  type PragmaticTelemetryItem,
  type PriorityDirective,
  type SparkItem,
  type StanceFrame,
  type WorkerStepUpdate,
  type WorkingCanvasProjection,
} from "@chorus-bot/contracts";
import type { CapabilityRegistry } from "@chorus-bot/capabilities";
import type { EventLogStore, MindStateStore } from "@chorus-bot/store";
import type {
  EpochFlipController,
  EpochFlipTriggerReason,
  InFlightEpochFlip,
} from "./epoch-flip-controller.js";
import type {
  KernelEventSink,
  PlannedAction,
  SilentKernel,
  SlowOrchestrator,
  Step0Decision,
  Step0Router,
} from "./silent-kernel.js";

/**
 * 同模型 Cache-Safe Fork 异步整理回调契约（由组合根桥接 `CacheSafeForkConsolidator`）。
 * 内核不反向依赖 `speech` 或具体插件包，仅在 `BOT_SPOKE` 提交后趁热异步触发，
 * 绝不写入 `BOT_SPOKE` 事件，也绝不污染 `recentTurns`。
 */
export interface ForkConsolidationTriggerInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly botSpokeSeqId: number;
  readonly userText: string;
  readonly actualBotSpokenText: string;
  readonly mindState: MindState;
  /** 若由 EpochFlipController 触发，携带发起翻页瞬间的并发水位线 turnId。 */
  readonly flipWatermarkTurnId?: string;
  readonly flipTriggerReason?: EpochFlipTriggerReason;
  readonly signal?: AbortSignal;
}

export type ForkConsolidationHandler = (
  input: ForkConsolidationTriggerInput,
) => Promise<Readonly<Record<string, unknown>> | void>;

export interface SilentKernelOptions {
  readonly eventLog: EventLogStore;
  readonly mindStates: MindStateStore;
  readonly step0: Step0Router;
  readonly orchestrator: SlowOrchestrator;
  readonly registry: CapabilityRegistry;
  readonly sink: KernelEventSink;
  /**
   * 记忆整理执行策略（V2.2 双模式并存，默认 `"sidecar_async"` 零破坏 V2.1.3a 默认行为）：
   * - `"sidecar_async"`：沿用所有已注册 sidecar 的 `onTurnCommitted` 异步旁路；
   * - `"talker_cache_safe_fork"`：在 `BOT_SPOKE` 落账后立即异步触发 `onForkConsolidate`，
   *   复用主 Talker 上游 KV Cache 热窗口（仍允许非记忆侧车如 emotion 正常运行）。
   */
  readonly consolidationStrategy?: ConsolidationStrategy;
  /** `consolidationStrategy === "talker_cache_safe_fork"` 时的异步整理钩子。 */
  readonly onForkConsolidate?: ForkConsolidationHandler;
  /** 可选前台 Epoch 整块翻页控制器（含纯物理 Cost Gate、缓存债务与并发水位线保护）。 */
  readonly epochController?: EpochFlipController;
  /** 可选停机/作用域取消信号，透传至异步 Fork 整理以保证优雅中止与 Fail-Closed。 */
  readonly consolidationSignal?: AbortSignal;
  readonly prefetchTimeoutMs?: number;
  readonly now?: () => Date;
  readonly createId?: () => string;
  readonly onBackgroundError?: (error: unknown) => void;
}

interface ActiveAction extends PlannedAction {
  /** 能力声明的时延档；立项时快照，供 StanceFrame 的 inflightActions 使用。 */
  readonly etaTier: "FAST" | "MEDIUM" | "LONG";
}

/**
 * 全局唯一权威写者。
 *
 * 所有会改变 EventLog / MindState 的公开入口都进入同一个 session 串行队列。
 * 这不是为了限制 Worker 并行度（Worker 仍在队列外并行执行），而是给“用户新输入、
 * Worker 回执、实际播报对账”建立确定顺序，防止 CAS 重试把较新的用户意图覆盖掉。
 *
 * 进程内运行态（不落盘，重启即清空）：
 * - sessionTails：每个 session 的串行队列尾，负责排队与清理；
 * - activeActions：仍在执行的 action，是“可取消集合”与 inflightActions 的来源；
 * - settledActions：已取消/已终结 action 的墓碑，用于挡住迟到回执；
 * - issuedActionIds：历次签发过的 actionId，防止模型跨 Turn 复用 id；
 * - turnUserText：turnId → 用户原文缓存，供 BOT_SPOKE 对账时取回原文。
 * 会话历史与事实状态以 EventLog / MindStateStore 为准，不在这里保存。
 */
export class DefaultSilentKernel implements SilentKernel {
  private readonly eventLog: EventLogStore;
  private readonly mindStates: MindStateStore;
  private readonly step0: Step0Router;
  private readonly orchestrator: SlowOrchestrator;
  private readonly registry: CapabilityRegistry;
  private readonly sink: KernelEventSink;
  private readonly consolidationStrategy: ConsolidationStrategy;
  private readonly onForkConsolidate: ForkConsolidationHandler | undefined;
  private readonly epochController: EpochFlipController | undefined;
  private readonly consolidationSignal: AbortSignal | undefined;
  private readonly prefetchTimeoutMs: number;
  private readonly now: () => Date;
  private readonly createId: () => string;
  private readonly onBackgroundError: (error: unknown) => void;

  /**
   * sessionId → 当前队尾 Promise。所有公开写入口都挂到队尾串行执行；
   * 队列排空后自动删除该 session 的条目，空闲 session 不占状态。
   */
  private readonly sessionTails = new Map<string, Promise<void>>();
  /**
   * 仍在执行中的动作：sessionId → actionId → 动作快照。
   * 立项时加入；收到 DONE/FAILED/CANCELLED 或被取消时移除。
   * 它既是 Step 0 判断“旧任务是否活跃”的权威集合，也是取消操作的作用范围。
   */
  private readonly activeActions = new Map<string, Map<string, ActiveAction>>();
  /**
   * 已取消或已终结 action 的墓碑：actionId 只增不删，进程重启后清空。
   * 一方面用于验证 actionsToCancel 是否指向一个已结束的动作，另一方面让
   * handleWorkerUpdate 丢弃取消之后才到达的旧回执，避免旧结果污染 MindState。
   */
  private readonly settledActions = new Set<string>();
  /**
   * 内核签发过的全部 actionId，包含已终结者和墓碑 id，只增不删。
   * reserveActionId 用它保证同一个 id 永不被不同动作复用，从而让墓碑语义成立。
   */
  private readonly issuedActionIds = new Set<string>();
  /**
   * 本轮用户原文缓存，key 为 `${sessionId}\u0000${turnId}`。
   * handleUserInput 写入；handleBotSpoke 正常消费后删除。若这一轮最终没有
   * 产生 BOT_SPOKE（未开口、提前失败等），条目目前不会被主动清理。
   */
  private readonly turnUserText = new Map<string, string>();

  public constructor(options: SilentKernelOptions) {
    this.eventLog = options.eventLog;
    this.mindStates = options.mindStates;
    this.step0 = options.step0;
    this.orchestrator = options.orchestrator;
    this.registry = options.registry;
    this.sink = options.sink;
    this.consolidationStrategy = options.consolidationStrategy ?? "sidecar_async";
    this.onForkConsolidate = options.onForkConsolidate;
    this.epochController = options.epochController;
    this.consolidationSignal = options.consolidationSignal;
    this.prefetchTimeoutMs = options.prefetchTimeoutMs ?? 80;
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? (() => randomUUID());
    this.onBackgroundError = options.onBackgroundError ?? ((error) => console.error(error));
  }

  public handleUserInput(params: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly userText: string;
    readonly modality: "text" | "voice";
  }): Promise<StanceFrame> {
    // 聚合窗已在入口释放；从这里起用 ALS 隐式串联本 Turn 的前台打点。
    // 不改 SilentKernel/Step0/Speech/Llm/Gateway 的任何业务方法签名。
    const trace = createTurnLatencyTrace(params.sessionId, params.turnId);
    return runWithTurnTrace(trace, () => this.serialize(params.sessionId, async () => {
      this.turnUserText.set(this.turnKey(params.sessionId, params.turnId), params.userText);
      await this.append({
        type: "USER_SPOKE",
        eventId: this.createId(),
        sessionId: params.sessionId,
        timestamp: this.now().toISOString(),
        turnId: params.turnId,
        text: params.userText,
        modality: params.modality,
      });
      this.epochController?.recordPendingUserTurn(params.sessionId, params.turnId, params.userText);

      const recentTurns = await this.eventLog.listRecentTurns(params.sessionId, 3);
      const activeBefore = [...(this.activeActions.get(params.sessionId)?.values() ?? [])];
      const currentMindState = await this.mindStates.get(params.sessionId);
      // 0ms 同步读取 V2 记忆投影（Priority 护栏 + 当前自由画布 + 语用遥测），不触发任何网络或扫描。
      const syncProjection = this.readSyncMemoryProjection(params.sessionId);
      const effectivePriorityDirectives = syncProjection?.priorityDirectives ?? currentMindState.priorityDirectives;
      const effectiveWorkingCanvas = syncProjection?.workingCanvas ?? currentMindState.workingCanvas;

      // Step 0 与全部侧车同时起跑。V2 记忆侧车 prefetch 为 0ms 空操作，热上下文已由 syncProjection 同步挂载。
      const [rawDecision, recalledMemories] = await Promise.all([
        this.step0.decide({
          userText: params.userText,
          recentTurns,
          activeActions: activeBefore.map(({ actionId, capId, intent }) => ({ actionId, capId, intent })),
          routerCards: this.registry.listRouterCards(),
          ...(effectivePriorityDirectives.length > 0
            ? { priorityDirectivesSummary: effectivePriorityDirectives.map((rule) => rule.ruleText) }
            : {}),
          ...(effectiveWorkingCanvas !== undefined && effectiveWorkingCanvas.contentMarkdown.length > 0
            ? { workingCanvasMarkdown: effectiveWorkingCanvas.contentMarkdown }
            : {}),
          // 已登记但探活降级的能力不在名片里；显式告知 Step 0，才能把“用户要的能力
          // 暂时挂了”转成 missingCapabilities，而不是盲目派发必败任务。
          ...(this.registry.listUnavailableCards === undefined
            ? {}
            : { unavailableCapabilities: this.registry.listUnavailableCards() }),
        }),
        this.prefetchAll(params.sessionId, params.userText),
      ]);
      const decision = this.validateDecision(rawDecision);

      // 取消语义由 actionsToCancel 独立承载（与 posture 正交）。清洗层已按权威
      // activeActions 过滤并在改口场景补齐；这里再做一次活跃/墓碑过滤兜底，
      // 防止模型编造或重复取消已结束的 id。
      const cancelledActionIds = [...decision.actionsToCancel].filter((actionId) => {
        const active = this.activeActions.get(params.sessionId)?.has(actionId) ?? false;
        return active || !this.settledActions.has(actionId);
      });
      for (const actionId of cancelledActionIds) this.settledActions.add(actionId);
      await this.orchestrator.cancelActions(cancelledActionIds, `turn ${params.turnId}: ${decision.posture}`);
      for (const actionId of cancelledActionIds) {
        this.activeActions.get(params.sessionId)?.delete(actionId);
      }

      const sessionActions = this.getSessionActions(params.sessionId);
      const actionsToSpawn = decision.actionsToSpawn.map((action) =>
        this.reserveActionId(action, params.turnId)
      );
      const spawnedActionIds: string[] = [];
      for (const action of actionsToSpawn) {
        const spec = this.registry.getSpec(action.capId);
        const active: ActiveAction = { ...action, etaTier: spec.latencyTier };
        sessionActions.set(action.actionId, active);
        this.settledActions.delete(action.actionId);
        spawnedActionIds.push(action.actionId);
      }

      const mindState = await this.mindStates.update(params.sessionId, (current) => ({
        ...current,
        recalledMemories: deduplicate([...recalledMemories, ...current.recalledMemories]).slice(0, 20),
        ...(syncProjection === undefined
          ? {}
          : {
              priorityDirectives: syncProjection.priorityDirectives,
              ...(syncProjection.workingCanvas !== undefined ? { workingCanvas: syncProjection.workingCanvas } : {}),
              pragmaticTelemetry: syncProjection.pragmaticTelemetry,
            }),
      }));
      const posture = decision.posture === "HOLD" && spawnedActionIds.length === 0
        ? "DIRECT"
        : decision.posture;
      const stance: StanceFrame = {
        turnId: params.turnId,
        stateVersion: mindState.stateVersion,
        posture,
        holdTimeoutMs: posture === "HOLD" ? this.resolveHoldTimeout(decision) : 0,
        // 前台打断与 posture 正交；有实际取消时清洗层已保证 interrupt=true（R1），
        // 这里再做一次对齐，绝不让“取消了旧任务但前台旧流继续播”的组合漏出。
        interruptCurrentSpeech: decision.interruptCurrentSpeech || cancelledActionIds.length > 0,
        inflightActions: [...sessionActions.values()].map((action) => ({
          actionId: action.actionId,
          capId: action.capId,
          intent: action.intent,
          etaTier: action.etaTier,
        })),
        missingCapabilities: decision.missingCapabilities,
        forbidClaimingIncapacity: true,
        forbidGuessingFacts: posture === "BRIDGE" || posture === "HOLD",
        ...(decision.suggestedAngle === undefined ? {} : { suggestedAngle: decision.suggestedAngle }),
      };
      await this.append({
        type: "STANCE_ISSUED",
        eventId: this.createId(),
        sessionId: params.sessionId,
        timestamp: this.now().toISOString(),
        turnId: params.turnId,
        posture: stance.posture,
        interruptCurrentSpeech: stance.interruptCurrentSpeech,
        spawnedActionIds,
        cancelledActionIds,
      });

      // 先同步姿态，再异步启动慢核。即使 Tier 2 MCP 连接很慢，也绝不会拖延
      // handleUserInput 返回或前台 BRIDGE 的第一个字。
      await this.sink.onStanceReady({
        sessionId: params.sessionId,
        userText: params.userText,
        stance,
        mindState,
      });
      for (const action of actionsToSpawn) {
        const savedTrace = getCurrentTurnTrace();
        void this.orchestrator.spawnAction({
          sessionId: params.sessionId,
          action,
          recentTurns,
          onWorkerUpdate: async (update) => {
            // WorkerPool 边界仍靠 actionId 关联；这里只显式恢复诊断上下文，
            // 不让后台回调串到之后新建的其他 Turn。
            if (savedTrace === undefined) {
              await this.handleWorkerUpdate(params.sessionId, update);
            } else {
              await runWithTurnTrace(savedTrace, () => this.handleWorkerUpdate(params.sessionId, update));
            }
          },
        }).catch(this.onBackgroundError);
      }
      return stance;
    }));
  }

  public handleWorkerUpdate(sessionId: string, update: WorkerStepUpdate): Promise<MindState | null> {
    return this.serialize(sessionId, async () => {
      // 取消墓碑与终态去重是内核的最后一道防线。即便某个第三方 MCP 完全忽略
      // AbortSignal，旧任务晚到的 DONE 也无法污染新一轮 verifiedFacts/pendingSparks。
      if (this.settledActions.has(update.actionId)) return null;

      await this.append({
        type: "WORKER_UPDATE",
        eventId: this.createId(),
        sessionId,
        timestamp: this.now().toISOString(),
        actionId: update.actionId,
        capId: update.capId,
        status: update.status,
        summary: update.summary,
        ...(update.errorCode === undefined ? {} : { errorCode: update.errorCode }),
      });
      if (update.status === "CANCELLED") {
        this.activeActions.get(sessionId)?.delete(update.actionId);
        this.settledActions.add(update.actionId);
        return null;
      }

      const isTerminal = update.status === "DONE" || update.status === "FAILED";
      if (isTerminal) {
        this.activeActions.get(sessionId)?.delete(update.actionId);
        this.settledActions.add(update.actionId);
      }

      const spec = this.registry.getSpec(update.capId);
      const projector = this.registry.getProjector(update.capId);
      const artifactUrl = typeof update.rawPayload?.["artifactUrl"] === "string"
        ? update.rawPayload["artifactUrl"]
        : undefined;
      const projectedFacts = projector.projectToFacts(update);
      const spark = spec.projectionRule.targetSlot === "pending_sparks"
        ? projector.projectToSpark(update, artifactUrl)
        : null;

      // 环形覆盖：长网页/多步检索会把旧事实越堆越多，直接拉高下一轮 Talker 的
      // Prefill 耗时。保留条数按能力配置（默认 5），50 只是防御性硬上限。
      const retention = Math.min(
        50,
        spec.projectionRule.maxFactsRetained ?? DEFAULT_MAX_FACTS_RETAINED,
      );
      const mindState = await this.mindStates.update(sessionId, (current) => {
        let verifiedFacts = current.verifiedFacts;
        let pendingSparks = current.pendingSparks;
        if (update.status === "FAILED") {
          verifiedFacts = deduplicate([
            ...verifiedFacts,
            `能力 ${update.capId} 执行失败：${clipFact(update.summary)}`,
          ]).slice(-retention);
        } else if (spec.projectionRule.targetSlot === "verified_facts") {
          verifiedFacts = deduplicate([
            ...verifiedFacts,
            ...projectedFacts.facts,
          ]).slice(-retention);
        }
        if (spark !== null && update.status !== "FAILED") {
          pendingSparks = [...pendingSparks.filter((item) => item.sparkId !== spark.sparkId), spark]
            .slice(-retention);
        }
        return {
          ...current,
          verifiedFacts,
          pendingSparks,
          passthroughSlots: {
            ...current.passthroughSlots,
            ...projectedFacts.passthroughSlots,
            ...(update.errorCode === undefined ? {} : { slot_errorCode: update.errorCode }),
          },
        };
      });

      await this.sink.onMindStateUpdated({
        sessionId,
        mindState,
        triggerReason: update.status === "STEP_CLUE" ? "WORKER_CLUE" : "WORKER_DONE",
        ...(isTerminal ? { completedActionId: update.actionId } : {}),
      });
      return mindState;
    });
  }

  public handleBotSpoke(params: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly actualSpokenText: string;
    readonly wasInterrupted: boolean;
    readonly consumedSparkIds: readonly string[];
  }): Promise<void> {
    return this.serialize(params.sessionId, async () => {
      const consumed = new Set(params.consumedSparkIds);
      // 产物地址必须在消费 Spark 之前提取：一旦 pendingSparks 被清空，刷新页面或
      // 重启服务后的历史气泡就再也拿不到图片。固化进事件后 EventLog 自包含。
      const artifactUrls = consumed.size === 0
        ? []
        : collectArtifactUrls(await this.mindStates.get(params.sessionId), params.consumedSparkIds);
      // 只接收 ChannelGateway 确认的实际文本。Talker 的 raw draft 从不调用此入口，
      // 语音 barge-in 时此处拿到的是截断后的 actualSpokenText，保证记忆与事实源一致。
      const botSpokeSeqId = await this.append({
        type: "BOT_SPOKE",
        eventId: this.createId(),
        sessionId: params.sessionId,
        timestamp: this.now().toISOString(),
        turnId: params.turnId,
        actualSpokenText: params.actualSpokenText,
        wasInterrupted: params.wasInterrupted,
        consumedSparkIds: params.consumedSparkIds,
        ...(artifactUrls.length === 0 ? {} : { artifactUrls }),
      });
      if (consumed.size > 0) {
        await this.mindStates.update(params.sessionId, (current) => ({
          ...current,
          pendingSparks: current.pendingSparks.filter((spark) => !consumed.has(spark.sparkId)),
        }));
      }

      const userText = await this.findUserText(params.sessionId, params.turnId);
      const useForkStrategy =
        this.consolidationStrategy === "talker_cache_safe_fork"
        && this.onForkConsolidate !== undefined;

      // V2.2 前台 Epoch 窗口记账：先尾部追加本轮，再按纯物理 Cost Gate / 硬天花板评估是否发起翻页。
      let initiatedFlip: InFlightEpochFlip | undefined;
      if (this.epochController !== undefined) {
        this.epochController.recordCommittedTurn({
          sessionId: params.sessionId,
          turnId: params.turnId,
          userText,
          assistantText: params.actualSpokenText,
          committedSeq: botSpokeSeqId,
        });
        initiatedFlip = this.epochController.beginFlipIfEligible(params.sessionId);
      }

      // V2.2 趁热触发同模型 Cache-Safe Fork 整理：
      // - 未挂载 epochController 时，每轮 BOT_SPOKE 落账后立即异步触发；
      // - 挂载 epochController 时，仅在发起翻页瞬间趁热触发，确认落盘新画布后再提交水位线裁切，失败则 Fail-Closed。
      if (useForkStrategy) {
        const shouldRunFork = this.epochController === undefined || initiatedFlip !== undefined;
        if (shouldRunFork) {
          if (this.consolidationSignal?.aborted ?? false) {
            if (initiatedFlip !== undefined) {
              this.epochController?.abortFlip(params.sessionId, initiatedFlip.flipWatermarkTurnId);
            }
          } else {
            const latestMindState = await this.mindStates.get(params.sessionId);
            const flipToCommit = initiatedFlip;
            void this.runForkConsolidation({
              sessionId: params.sessionId,
              turnId: params.turnId,
              botSpokeSeqId,
              userText,
              actualBotSpokenText: params.actualSpokenText,
              mindState: latestMindState,
              ...(flipToCommit !== undefined
                ? {
                    flipWatermarkTurnId: flipToCommit.flipWatermarkTurnId,
                    flipTriggerReason: flipToCommit.triggerReason,
                  }
                : {}),
              ...(this.consolidationSignal !== undefined ? { signal: this.consolidationSignal } : {}),
            });
          }
        }
      }

      // 长期记忆提取属于事后侧车，不阻塞下一拍。其补丁写入自己的 emotionalState
      // 命名空间，侧车不能修改 verifiedFacts、pendingSparks 等内核权威字段。
      // 当启用 talker_cache_safe_fork 时仅跳过 memory 侧车的重复整理，其余侧车（如 emotion）照常运行。
      let memorySidecarHandlesFlip = false;
      for (const sidecar of this.registry.listSidecars()) {
        if (useForkStrategy && sidecar.sidecarId === "memory") {
          continue;
        }
        const ownsEpochFlip =
          !useForkStrategy
          && initiatedFlip !== undefined
          && sidecar.sidecarId === "memory";
        if (ownsEpochFlip) {
          memorySidecarHandlesFlip = true;
        }
        const flipToCommit = ownsEpochFlip ? initiatedFlip : undefined;
        void sidecar.onTurnCommitted({
          sessionId: params.sessionId,
          userText,
          actualBotSpokenText: params.actualSpokenText,
        }).then(async (patch) => {
          if (Object.keys(patch).length > 0) {
            const v2Projection = extractV2Projection(patch);
            await this.mindStates.update(params.sessionId, (current) => ({
              ...current,
              ...(v2Projection === undefined
                ? {}
                : {
                    priorityDirectives: v2Projection.priorityDirectives,
                    ...(v2Projection.workingCanvas !== undefined ? { workingCanvas: v2Projection.workingCanvas } : {}),
                    pragmaticTelemetry: v2Projection.pragmaticTelemetry,
                  }),
              emotionalState: {
                ...current.emotionalState,
                [sidecar.sidecarId]: this.sidecarNamespacePatch(sidecar.sidecarId, patch),
              },
            }));
          }
          if (flipToCommit !== undefined) {
            const mem = isRecord(patch["memory"]) ? patch["memory"] : undefined;
            const outcome = typeof mem?.["canvasOutcome"] === "string" ? mem["canvasOutcome"] : "applied";
            const persistedOk = outcome === "applied" || outcome === "intentionalNoOp";
            if (persistedOk) {
              this.epochController?.commitFlip(params.sessionId, flipToCommit.flipWatermarkTurnId);
            } else {
              this.epochController?.abortFlip(params.sessionId, flipToCommit.flipWatermarkTurnId);
            }
          }
        }).catch((error: unknown) => {
          if (flipToCommit !== undefined) {
            this.epochController?.abortFlip(params.sessionId, flipToCommit.flipWatermarkTurnId);
          }
          this.onBackgroundError(error);
        });
      }

      // 若 sidecar_async 模式下未注册 memory 侧车但发起了翻页，直接提交窗口翻页以免锁死 inFlightFlip。
      if (!useForkStrategy && initiatedFlip !== undefined && !memorySidecarHandlesFlip) {
        this.epochController?.commitFlip(params.sessionId, initiatedFlip.flipWatermarkTurnId);
      }
    });
  }

  public handleExternalTrigger(params: {
    readonly sessionId: string;
    readonly source: string;
    readonly payload: Readonly<Record<string, unknown>>;
  }): Promise<void> {
    return this.serialize(params.sessionId, async () => {
      await this.append({
        type: "PROACTIVE_TRIGGER",
        eventId: this.createId(),
        sessionId: params.sessionId,
        timestamp: this.now().toISOString(),
        source: params.source,
        payload: params.payload,
      });
      const urgency = SparkUrgencySchema.catch("IDLE_PUSH").parse(params.payload["urgency"]);
      const artifactUrl = typeof params.payload["artifactUrl"] === "string"
        ? params.payload["artifactUrl"]
        : undefined;
      const spark: SparkItem = {
        sparkId: typeof params.payload["sparkId"] === "string" ? params.payload["sparkId"] : `spark:${this.createId()}`,
        capId: params.source,
        summary: typeof params.payload["summary"] === "string"
          ? params.payload["summary"]
          : JSON.stringify(params.payload),
        urgency,
        createdAt: this.now().toISOString(),
        ...(artifactUrl === undefined ? {} : { artifactUrl }),
      };
      const mindState = await this.mindStates.update(params.sessionId, (current) => ({
        ...current,
        pendingSparks: [...current.pendingSparks.filter((item) => item.sparkId !== spark.sparkId), spark],
      }));
      await this.sink.onMindStateUpdated({
        sessionId: params.sessionId,
        mindState,
        triggerReason: "PROACTIVE",
      });
    });
  }

  /**
   * 外部显式触发一次无条件 Epoch 翻页（例如跨夜长静默边界）。
   * 复用与正常翻页完全一致的并发水位线与 Fail-Closed 保护。
   */
  public async triggerExternalEpochFlip(sessionId: string): Promise<boolean> {
    if (this.epochController === undefined) {
      return false;
    }
    const flip = this.epochController.beginFlipIfEligible(sessionId, { forceExternalTrigger: true });
    if (flip === undefined) {
      return false;
    }
    const useForkStrategy =
      this.consolidationStrategy === "talker_cache_safe_fork"
      && this.onForkConsolidate !== undefined;
    if (!useForkStrategy) {
      const committed = this.epochController.commitFlip(sessionId, flip.flipWatermarkTurnId);
      return committed.committed;
    }
    const latestMindState = await this.mindStates.get(sessionId);
    const turns = this.epochController.getCommittedTurns(sessionId);
    const lastTurn = turns.at(-1);
    return await this.runForkConsolidation({
      sessionId,
      turnId: flip.flipWatermarkTurnId,
      botSpokeSeqId: lastTurn?.committedSeq ?? 0,
      userText: lastTurn?.userText ?? "",
      actualBotSpokenText: lastTurn?.assistantText ?? "",
      mindState: latestMindState,
      flipWatermarkTurnId: flip.flipWatermarkTurnId,
      flipTriggerReason: flip.triggerReason,
      ...(this.consolidationSignal !== undefined ? { signal: this.consolidationSignal } : {}),
    });
  }

  /**
   * 执行单次异步 Fork 整理，并在带水位线时严格落实 Fail-Closed 提交/回滚契约。
   */
  private async runForkConsolidation(input: ForkConsolidationTriggerInput): Promise<boolean> {
    if (this.onForkConsolidate === undefined) {
      if (input.flipWatermarkTurnId !== undefined) {
        this.epochController?.abortFlip(input.sessionId, input.flipWatermarkTurnId);
      }
      return false;
    }
    try {
      const patch = await this.onForkConsolidate(input);
      const forkOk = patch === undefined || patch["forkOk"] !== false;
      if (!forkOk || (this.consolidationSignal?.aborted ?? false)) {
        if (input.flipWatermarkTurnId !== undefined) {
          this.epochController?.abortFlip(input.sessionId, input.flipWatermarkTurnId);
        }
        return false;
      }
      if (patch !== undefined && Object.keys(patch).length > 0) {
        const v2Projection = extractV2Projection(patch);
        if (v2Projection !== undefined) {
          await this.mindStates.update(input.sessionId, (current) => ({
            ...current,
            priorityDirectives: v2Projection.priorityDirectives,
            ...(v2Projection.workingCanvas !== undefined ? { workingCanvas: v2Projection.workingCanvas } : {}),
            pragmaticTelemetry: v2Projection.pragmaticTelemetry,
          }));
        }
      }
      if (input.flipWatermarkTurnId !== undefined) {
        this.epochController?.commitFlip(input.sessionId, input.flipWatermarkTurnId);
      }
      return true;
    } catch (error) {
      if (input.flipWatermarkTurnId !== undefined) {
        this.epochController?.abortFlip(input.sessionId, input.flipWatermarkTurnId);
      }
      this.onBackgroundError(error);
      return false;
    }
  }

  private validateDecision(decision: Step0Decision): Step0Decision {
    const missing = new Set(decision.missingCapabilities);
    const actionsToSpawn = decision.actionsToSpawn.filter((action) => {
      if (this.registry.hasCapability(action.capId)) return true;
      missing.add(action.capId);
      return false;
    });
    return { ...decision, actionsToSpawn, missingCapabilities: [...missing] };
  }

  private resolveHoldTimeout(decision: Step0Decision): number {
    if (decision.holdTimeoutMs > 0) return decision.holdTimeoutMs;
    const first = decision.actionsToSpawn[0];
    if (first === undefined) return 1800;
    return this.registry.getSpec(first.capId).holdFallbackMs || 1800;
  }

  private async prefetchAll(sessionId: string, userText: string): Promise<readonly string[]> {
    const groups = await Promise.all(this.registry.listSidecars().map((sidecar) =>
      this.prefetchOne(sidecar, sessionId, userText)
    ));
    return groups.flat();
  }

  private prefetchOne(
    sidecar: CognitiveSidecar,
    sessionId: string,
    userText: string,
  ): Promise<readonly string[]> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<readonly string[]>((resolve) => {
      timer = setTimeout(() => {
        controller.abort(`sidecar ${sidecar.sidecarId} prefetch exceeded ${this.prefetchTimeoutMs}ms`);
        resolve([]);
      }, this.prefetchTimeoutMs);
    });
    const prefetch = sidecar.prefetch({ sessionId, userText, signal: controller.signal })
      .catch(() => [] as readonly string[]);
    return Promise.race([prefetch, timeout]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }

  private async findUserText(sessionId: string, turnId: string): Promise<string> {
    const key = this.turnKey(sessionId, turnId);
    const cached = this.turnUserText.get(key);
    if (cached !== undefined) {
      this.turnUserText.delete(key);
      return cached;
    }
    const events = await this.eventLog.replay(sessionId);
    const event = events.find((candidate) => candidate.type === "USER_SPOKE" && candidate.turnId === turnId);
    return event?.type === "USER_SPOKE" ? event.text : "";
  }

  private getSessionActions(sessionId: string): Map<string, ActiveAction> {
    let actions = this.activeActions.get(sessionId);
    if (actions === undefined) {
      actions = new Map();
      this.activeActions.set(sessionId, actions);
    }
    return actions;
  }

  /** 模型只能建议 actionId；全局唯一性由权威内核保证，取消墓碑因此永不被复用。 */
  private reserveActionId(action: PlannedAction, turnId: string): PlannedAction {
    if (!this.issuedActionIds.has(action.actionId)) {
      this.issuedActionIds.add(action.actionId);
      return action;
    }
    const base = `${action.actionId}:turn:${turnId}`;
    let candidate = base;
    let sequence = 2;
    while (this.issuedActionIds.has(candidate)) {
      candidate = `${base}:${sequence}`;
      sequence += 1;
    }
    this.issuedActionIds.add(candidate);
    return { ...action, actionId: candidate };
  }

  private append(event: DomainEvent): Promise<number> {
    return this.eventLog.append(event);
  }

  private serialize<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.sessionTails.get(sessionId) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(operation);
    const tail = result.then(() => undefined, () => undefined);
    this.sessionTails.set(sessionId, tail);
    void tail.then(() => {
      if (this.sessionTails.get(sessionId) === tail) this.sessionTails.delete(sessionId);
    });
    return result;
  }

  /**
   * 兼容两类侧车返回值：{ memory: patch } / { emotionalState: { emotion: patch } }
   * 以及直接的 patch 对象。最终都只写自己的 emotionalState[sidecarId]，既避免
   * memory.memory 之类的重复嵌套，也确保侧车无法覆盖其他命名空间或事实字段。
   */
  private sidecarNamespacePatch(
    sidecarId: string,
    patch: Readonly<Record<string, unknown>>,
  ): unknown {
    const direct = patch[sidecarId];
    if (isRecord(direct)) return direct;
    const emotionalState = patch["emotionalState"];
    if (isRecord(emotionalState)) {
      const namespaced = emotionalState[sidecarId];
      if (isRecord(namespaced)) return namespaced;
    }
    return patch;
  }

  private turnKey(sessionId: string, turnId: string): string {
    return `${sessionId}\u0000${turnId}`;
  }

  /**
   * 0ms 同步读取支持 V2 记忆投影的侧车状态（鸭子类型隔离，内核不依赖插件包）。
   */
  private readSyncMemoryProjection(sessionId: string): ParsedV2Projection | undefined {
    for (const sidecar of this.registry.listSidecars()) {
      const candidate = sidecar as CognitiveSidecar & {
        getSessionProjection?: (sid: string) => unknown;
      };
      if (typeof candidate.getSessionProjection === "function") {
        const raw = candidate.getSessionProjection(sessionId);
        const parsed = parseV2Projection(raw);
        if (parsed !== undefined) return parsed;
      }
    }
    return undefined;
  }
}

interface ParsedV2Projection {
  readonly priorityDirectives: readonly PriorityDirective[];
  readonly workingCanvas?: WorkingCanvasProjection;
  readonly pragmaticTelemetry: readonly PragmaticTelemetryItem[];
}

function parseV2Projection(raw: unknown): ParsedV2Projection | undefined {
  if (!isRecord(raw)) return undefined;
  const priorityResult = PriorityDirectiveSchema.array().safeParse(raw["priorityDirectives"] ?? []);
  const telemetryResult = PragmaticTelemetryItemSchema.array().safeParse(raw["pragmaticTelemetry"] ?? []);
  if (!priorityResult.success || !telemetryResult.success) return undefined;

  let workingCanvas: WorkingCanvasProjection | undefined;
  if (raw["workingCanvas"] !== undefined) {
    const canvasResult = WorkingCanvasProjectionSchema.safeParse(raw["workingCanvas"]);
    if (canvasResult.success) workingCanvas = canvasResult.data;
  }

  return {
    priorityDirectives: priorityResult.data,
    ...(workingCanvas !== undefined ? { workingCanvas } : {}),
    pragmaticTelemetry: telemetryResult.data,
  };
}

function extractV2Projection(patch: Readonly<Record<string, unknown>>): ParsedV2Projection | undefined {
  return parseV2Projection(patch["v2Projection"]);
}

function deduplicate(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/**
 * 从待消费的 Spark 中提取产物地址，按消费顺序去重。
 * 只保留同源 `/api/artifacts/` 与 `https:` 两类安全地址，其余一律丢弃。
 */
function collectArtifactUrls(
  mindState: MindState,
  consumedSparkIds: readonly string[],
): readonly string[] {
  const byId = new Map(mindState.pendingSparks.map((spark) => [spark.sparkId, spark]));
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const sparkId of consumedSparkIds) {
    const url = byId.get(sparkId)?.artifactUrl?.trim();
    if (url === undefined || url.length === 0 || seen.has(url) || !isSafeArtifactUrl(url)) {
      continue;
    }
    seen.add(url);
    urls.push(url);
  }
  return urls;
}

function isSafeArtifactUrl(url: string): boolean {
  // 协议相对地址会跟随页面协议降级，不落盘。
  if (url.startsWith("//")) return false;
  if (url.startsWith("/api/artifacts/")) return true;
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

/** 失败摘要会原样进入事件日志与 MindState；按码点截断，避免长响应体撑爆上下文。 */
function clipFact(text: string, maxChars: number = DEFAULT_MAX_SUMMARY_CHARS): string {
  const characters = Array.from(text.trim());
  return characters.length <= maxChars
    ? characters.join("")
    : `${characters.slice(0, maxChars).join("")}…（已截断）`;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
