import { performance } from "node:perf_hooks";
import {
  EffectScope,
  getCurrentTurnTrace,
  runWithTurnTrace,
  type ChannelGateway,
  type DisposeReport,
  type MindState,
  type ScopeSnapshot,
  type ScopeTimers,
  type SparkItem,
  type SpeechDeliveryResult,
  type StanceFrame,
  type TurnLatencyTrace,
} from "@chorus-bot/contracts";
import { DeterministicOutputGuard } from "./output-gate/output-guard.js";
import { StreamingOutputGuard } from "./output-gate/streaming-output-guard.js";

/** 表达层使用的精简对话轮次，不依赖 kernel 的消息类型。 */
export interface SpeechConversationTurn {
  readonly role: "user" | "assistant";
  readonly text: string;
}

export interface TalkerRequest {
  readonly userText?: string;
  readonly stance: StanceFrame;
  readonly mindState: MindState;
  readonly recentTurns: readonly SpeechConversationTurn[];
  readonly signal: AbortSignal;
}

/** 只负责生成候选文本；交付、槽位水合与安全检查均不属于 Talker。 */
export interface Talker {
  streamReply(request: TalkerRequest): AsyncIterable<string>;
}

export interface OutputGuardRequest {
  readonly rawText: string;
  readonly stance: StanceFrame;
  readonly mindState: MindState;
}

export interface OutputGuardResult {
  readonly ok: boolean;
  readonly text: string;
  readonly violationReason?: string;
}

/** 确定性地检查候选文本，并把 passthroughSlots 水合到模板中。 */
export interface OutputGuard {
  validateAndHydrate(request: OutputGuardRequest): OutputGuardResult;
}

export interface StanceFrameInput {
  readonly sessionId: string;
  readonly userText?: string;
  readonly stance: StanceFrame;
  readonly mindState: MindState;
}

export type SpeechUpdateTrigger =
  | "WORKER_DONE"
  | "WORKER_CLUE"
  | "SPARK_ADDED"
  | "PROACTIVE";

export interface MindStateUpdatedInput {
  readonly sessionId: string;
  readonly mindState: MindState;
  readonly triggerReason: SpeechUpdateTrigger;
  readonly completedActionId?: string;
}

/** 表达门控的调用边界。所有方法均按 session 串行协调，但流式生成在协调队列外执行。 */
export interface SpeechGate {
  onStanceFrame(input: StanceFrameInput): Promise<void>;
  onMindStateUpdated(input: MindStateUpdatedInput): Promise<void>;
  /**
   * 用户打断。actualSpokenText 是渠道实际已经播出的文本（语音端截断对账）；
   * 传入时优先于服务端已推送缓冲，未传时回退到服务端缓冲。
   */
  onUserBargeIn(sessionId: string, actualSpokenText?: string): Promise<void>;
  onIdleTick(
    sessionId: string,
    idleMs: number,
    mindState: MindState,
  ): Promise<void>;
  dispose(): Promise<void>;
}

export interface BotSpokeDelivery {
  readonly sessionId: string;
  readonly turnId: string;
  readonly actualSpokenText: string;
  readonly wasInterrupted: boolean;
  readonly consumedSparkIds: readonly string[];
}

export type DeliverySink = (delivery: BotSpokeDelivery) => Promise<void>;

export type RecentTurnsProvider = (
  sessionId: string,
) =>
  | readonly SpeechConversationTurn[]
  | Promise<readonly SpeechConversationTurn[]>;

/** 可注入的 timer 边界，测试无需等待真实时间。 */
export interface SpeechScheduler {
  setTimeout(callback: () => void, timeoutMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** onError 的定位信息：让组合根能把失败投递到正确的会话与轮次，而不是只打日志。 */
export interface SpeechErrorContext {
  readonly sessionId: string;
  readonly turnId?: string;
  readonly utteranceId?: string;
}

export type SpeechErrorReporter = (error: unknown, context?: SpeechErrorContext) => void;

export interface DefaultSpeechGateOptions {
  readonly gateway: ChannelGateway;
  readonly talker: Talker;
  readonly onBotSpoke: DeliverySink;
  readonly recentTurns: RecentTurnsProvider;
  readonly outputGuard?: OutputGuard;
  readonly scheduler?: SpeechScheduler;
  readonly onError?: SpeechErrorReporter;
  /**
   * 可选父域：传入时 gate 作为它的 `speech-gate` 子域，父域停机会触发同一套收尾；
   * 未传入时内部自建独立作用域，既有调用方无需改动。
   */
  readonly parentScope?: EffectScope;
}

interface PendingHold {
  readonly id: number;
  readonly userText?: string;
  readonly consumedSparkIds: readonly string[];
  readonly trace?: TurnLatencyTrace;
  readonly scheduledAt: number;
}

interface ActiveUtterance {
  readonly sessionId: string;
  readonly utteranceId: string;
  readonly turnId: string;
  readonly generation: number;
  readonly baseStateVersion: number;
  readonly stance: StanceFrame;
  readonly mindState: MindState;
  readonly userText?: string;
  readonly consumedSparkIds: readonly string[];
  /** 本轮资源的所有者：Talker 流与 HOLD 定时器都挂在它下面，销毁即一并中止。 */
  readonly turnScope: EffectScope;
  readonly done: Promise<void>;
  resolveDone: () => void;
  finalizing: boolean;
  interruptionRequested: boolean;
}

interface SessionState {
  readonly sessionId: string;
  /** 会话子域 `speech:<sessionId>`；turn 作用域从它派生。 */
  readonly scope: EffectScope;
  queue: Promise<void>;
  generation: number;
  latestMindState: MindState | undefined;
  latestStance: StanceFrame | undefined;
  latestUserText: string | undefined;
  pendingHold: PendingHold | undefined;
  /** 当前 turn 作用域 `turn:<turnId>`；每个会话同一时刻最多一个。 */
  turnScope: EffectScope | undefined;
  /** 最近一次已发起、但调用方尚未 await 的 turn 销毁，用于取消路径统一收口。 */
  turnDisposal: Promise<DisposeReport> | undefined;
  active: ActiveUtterance | undefined;
  /** barge-in 时渠道回传的实际已播文本；只对当时活跃的 utterance 生效一次。 */
  bargeInOverride: { readonly utteranceId: string; readonly text: string } | undefined;
  readonly consumedSparkIds: Set<string>;
  readonly deliveredUtteranceIds: Set<string>;
}

/** 渠道回传的文本来自客户端，必须限长才能进入事件日志与长期记忆。 */
const MAX_BARGE_IN_TEXT_CHARS = 20_000;

/**
 * gate 停机清理项的预算：它要等会话队列与后台 delivery 收尾，真实 sink 可能慢于
 * EffectScope 默认的 3000ms 单步守卫；超时会让 dispose() 提前返回、丢对账。
 */
const GATE_SHUTDOWN_TIMEOUT_MS = 30_000;

const defaultScheduler: SpeechScheduler = {
  setTimeout(callback, timeoutMs) {
    return globalThis.setTimeout(callback, timeoutMs);
  },
  clearTimeout(handle) {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
  },
};

function runWithSavedTrace<T>(
  trace: TurnLatencyTrace | undefined,
  operation: () => T,
): T {
  return trace === undefined ? operation() : runWithTurnTrace(trace, operation);
}

/**
 * SpeechGate 的单会话、单 utterance 状态机。
 *
 * 协调与写流分离：onXxx 只在一个短队列里更新快照、取消旧流、启动新流；
 * 模型迭代在队列外运行。因此 WORKER_DONE 到来时不必等旧模型自然结束，
 * 可以先 abort，再基于最新 MindState 重生成。每个 session 同一时刻最多一个
 * ActiveUtterance，新流 begin 之前会等待旧流 done，避免渠道写入交错。
 */
export class DefaultSpeechGate implements SpeechGate {
  private readonly gateway: ChannelGateway;
  private readonly talker: Talker;
  private readonly onBotSpoke: DeliverySink;
  private readonly recentTurns: RecentTurnsProvider;
  private readonly outputGuard: OutputGuard;
  private readonly scheduler: SpeechScheduler;
  private readonly onError?: SpeechErrorReporter;
  private readonly gateScope: EffectScope;
  private readonly sessions = new Map<string, SessionState>();
  private readonly pendingDeliveries = new Set<Promise<void>>();
  private utteranceSequence = 0;
  private holdSequence = 0;
  private disposed = false;

  public constructor(options: DefaultSpeechGateOptions) {
    this.gateway = options.gateway;
    this.talker = options.talker;
    this.onBotSpoke = options.onBotSpoke;
    this.recentTurns = options.recentTurns;
    this.outputGuard = options.outputGuard ?? new DeterministicOutputGuard();
    this.scheduler = options.scheduler ?? defaultScheduler;
    if (options.onError !== undefined) {
      this.onError = options.onError;
    }
    // 业务定时器必须走注入的 scheduler：既有 FakeScheduler 的 callbacks.size 断言
    // 与手动推进语义保持不变；SpeechScheduler 没有 interval 能力，用全局定时器兜底。
    const timers: ScopeTimers = {
      setTimeout: (callback, delayMs) => this.scheduler.setTimeout(callback, delayMs),
      clearTimeout: (handle) => this.scheduler.clearTimeout(handle),
      setInterval: (callback, intervalMs) => globalThis.setInterval(callback, intervalMs),
      clearInterval: (handle) => {
        globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>);
      },
    };
    this.gateScope =
      options.parentScope?.fork("speech-gate", { timers }) ??
      new EffectScope("speech-gate", { timers });
    // 父域停机也要跑同一套收尾；dispose() 只是幂等地触发同一个销毁 Promise。
    this.gateScope.onDispose(
      "speech-gate-shutdown",
      () => this.shutdown(),
      GATE_SHUTDOWN_TIMEOUT_MS,
    );
  }

  /** gate 作用域本身：组合根可据此把整棵子树接入统一诊断或停机编排。 */
  public get scope(): EffectScope {
    return this.gateScope;
  }

  /** 只读作用域树快照：仅含元信息与标签，绝不含用户内容。 */
  public scopesSnapshot(): ScopeSnapshot {
    return this.gateScope.snapshot();
  }

  /** 已停机：dispose() 或父域停机都会同步置位，避免清理项排队期间继续接活。 */
  private get stopped(): boolean {
    return this.disposed || this.gateScope.signal.aborted;
  }

  public onStanceFrame(input: StanceFrameInput): Promise<void> {
    return this.enqueue(input.sessionId, async (session) => {
      if (!this.acceptMindState(session, input.mindState)) {
        return;
      }
      // stance 自己也带版本；即使 MindState 快照相同，也不能让旧 stance 覆盖
      // 新决策。同版本的新帧允许替换，以支持协调层修正 posture。
      if (
        session.latestStance !== undefined &&
        input.stance.stateVersion < session.latestStance.stateVersion
      ) {
        return;
      }
      session.latestStance = input.stance;
      session.latestUserText = input.userText;
      // 新 stance 到来即作废当前 turn：未到期 HOLD 定时器与活跃流同属一个 turn
      // 作用域，下面三条分支都会紧接着取消活跃 utterance 完成截断对账。
      this.disposeTurnScope(session, "STANCE_SUPERSEDES_TURN");

      /*
       * 两阶段确定性语义（docs/PREEMPT_SEMANTICS.md）：
       * 阶段 1（抢占熔断）：interruptCurrentSpeech 是独立于 posture 的信号。
       *   为 true 时立即中止当前活跃 Talker 流并触发渠道截断对账；未到期
       *   HOLD 定时器已随 turn 作用域销毁。会话空闲时 cancelActive 是安全 no-op。
       * 阶段 2（姿态派发）：严格按 posture 决定本轮如何开口。
       */
      if (input.stance.interruptCurrentSpeech) {
        await this.cancelActive(session, "INTERRUPT_CURRENT_SPEECH");
      }

      if (input.stance.posture === "HOLD") {
        // HOLD 只启动一次 timer。timer 回调重新进入同一 session 队列，不在
        // 回调里递归调用公开方法；WORKER_DONE 会先清掉它，保证只回答一次。
        await this.cancelActive(session, "HOLD_SUPERSEDES_UTTERANCE");
        this.scheduleHold(session, input.stance, input.userText, []);
        return;
      }

      await this.startResponse(session, {
        stance: input.stance,
        mindState: input.mindState,
        userText: input.userText,
        // 创作成品在“下一轮直接回答”里顺嘴带出。只有 DIRECT 消费
        // OPPORTUNISTIC；BRIDGE 暖场可能并未提到成品，不能提前从内核清除。
        consumedSparkIds:
          input.stance.posture === "DIRECT"
            ? input.mindState.pendingSparks
                .filter(
                  (spark) =>
                    spark.urgency === "OPPORTUNISTIC" &&
                    !session.consumedSparkIds.has(spark.sparkId),
                )
                .map((spark) => spark.sparkId)
            : [],
        abortReason:
          input.stance.interruptCurrentSpeech
            ? "INTERRUPT_CURRENT_SPEECH"
            : "STANCE_SUPERSEDES_UTTERANCE",
      });
    });
  }

  public onMindStateUpdated(input: MindStateUpdatedInput): Promise<void> {
    return this.enqueue(input.sessionId, async (session) => {
      const previousMindState = session.latestMindState;
      if (!this.acceptMindState(session, input.mindState)) {
        return;
      }
      const hasVerifiedCompletion =
        input.triggerReason === "WORKER_DONE" &&
        hasNewVerifiedInformation(previousMindState, input.mindState);

      const interruptSpark = this.selectSpark(
        session,
        input.mindState,
        "INTERRUPT",
      );
      if (
        interruptSpark !== undefined &&
        (input.triggerReason === "SPARK_ADDED" ||
          input.triggerReason === "PROACTIVE" ||
          input.triggerReason === "WORKER_DONE")
      ) {
        // 自定义 projector 可能在 DONE 才产出高优告警。INTERRUPT 的优先级
        // 高于 HOLD 的普通完成释放：销毁当前 turn 作用域（timer + 旧流），
        // 立即按最新状态播报。
        this.disposeTurnScope(session, "INTERRUPT_SPARK");
        await this.startSparkResponse(
          session,
          input.mindState,
          interruptSpark,
          "INTERRUPT_SPARK",
        );
        return;
      }

      const pendingHold = session.pendingHold;
      if (input.triggerReason === "WORKER_DONE" && pendingHold !== undefined) {
        // HOLD 到期前的完成事件是唯一出口：先记录实际等待，再销毁 turn 作用域
        // （定时器随之清除），随后强制 DIRECT。重复 DONE、timer 回调都无法再触发
        // 第二次或重复累计。
        this.recordHoldWait(pendingHold);
        const disposing = this.disposeTurnScope(session, "WORKER_DONE_RELEASES_HOLD");
        const stance = this.stanceForResponse(session, input.mindState, "DIRECT");
        if (stance !== undefined) {
          await runWithSavedTrace(pendingHold.trace, () =>
            this.startResponse(session, {
              stance,
              mindState: input.mindState,
              userText: pendingHold.userText,
              consumedSparkIds: pendingHold.consumedSparkIds,
              abortReason: "WORKER_DONE_VERSION_FENCE",
            }),
          );
        } else {
          // 没有可用 stance 就没有 utterance 需要作废：只回收 turn 作用域，
          // 不递增 generation，避免把后续正常轮次判成旧 generation。
          await disposing;
        }
        return;
      }

      if (input.triggerReason === "PROACTIVE") {
        const spark = this.selectSpark(session, input.mindState);
        if (spark !== undefined) {
          this.disposeTurnScope(session, "PROACTIVE_SPARK");
          await this.startSparkResponse(
            session,
            input.mindState,
            spark,
            "PROACTIVE_SPARK",
          );
          return;
        }
      }

      /*
       * 版本栅栏的关键判断：
       * - WORKER_CLUE / 普通 SPARK_ADDED 只更新快照，不打断正在说话的流；
       * - WORKER_DONE 还必须带来新 verifiedFacts 或槽位变化。仅新增创作
       *   Spark 的 DONE 留给下一轮/idle，绝不能粗暴截断当前对话；
       * - 有 active 时仍要求 stateVersion 高于 base，避免同版本通知反复重生；
       * - 暖场 BRIDGE 已自然结束、active 为空时，事实型 DONE 仍要补发一次
       *   DIRECT 完整回答，否则最终事实会永远烂在 MindState 里。
       */
      const active = session.active;
      const shouldReplaceActive =
        active !== undefined &&
        input.mindState.stateVersion > active.baseStateVersion &&
        (hasVerifiedCompletion || input.triggerReason === "PROACTIVE");
      if (shouldReplaceActive && active !== undefined) {
        const stance = this.stanceForResponse(
          session,
          input.mindState,
          hasVerifiedCompletion ? "DIRECT" : active.stance.posture,
        );
        if (stance !== undefined) {
          await this.startResponse(session, {
            stance,
            mindState: input.mindState,
            userText: session.latestUserText ?? active.userText,
            consumedSparkIds: active.consumedSparkIds,
            abortReason: `${input.triggerReason}_VERSION_FENCE`,
          });
        }
        return;
      }

      if (
        hasVerifiedCompletion &&
        active === undefined &&
        (session.latestStance?.posture === "HOLD" ||
          session.latestStance?.posture === "BRIDGE")
      ) {
        const stance = this.stanceForResponse(session, input.mindState, "DIRECT");
        if (stance !== undefined) {
          await this.startResponse(session, {
            stance,
            mindState: input.mindState,
            userText: session.latestUserText,
            consumedSparkIds: [],
            abortReason: "WORKER_DONE_AFTER_BRIDGE",
          });
        }
      }
    });
  }

  public onUserBargeIn(sessionId: string, actualSpokenText?: string): Promise<void> {
    return this.enqueue(sessionId, async (session) => {
      // 统一熔断入口：turn 作用域同步中止，HOLD 定时器与 Talker 流一起作废。
      this.disposeTurnScope(session, "USER_BARGE_IN");
      const active = session.active;
      session.bargeInOverride = actualSpokenText !== undefined && active !== undefined
        ? {
            utteranceId: active.utteranceId,
            text: Array.from(actualSpokenText).slice(0, MAX_BARGE_IN_TEXT_CHARS).join(""),
          }
        : undefined;
      // generation 在 cancelActive 内递增。旧流即使在 abort 后又产出一个
      // chunk，也会在 await 后的 token 检查处退出，不能再 push/finish。
      await this.cancelActive(session, "USER_BARGE_IN");
    });
  }

  public onIdleTick(
    sessionId: string,
    idleMs: number,
    mindState: MindState,
  ): Promise<void> {
    return this.enqueue(sessionId, async (session) => {
      if (!this.acceptMindState(session, mindState)) {
        return;
      }
      if (idleMs < this.gateway.idlePushThresholdMs || session.active !== undefined) {
        return;
      }
      const spark = this.selectIdleSpark(mindState, session);
      if (spark === undefined) {
        return;
      }
      this.disposeTurnScope(session, "IDLE_SPARK");
      await this.startSparkResponse(session, mindState, spark, "IDLE_SPARK");
    });
  }

  public async dispose(): Promise<void> {
    // 幂等：重复调用复用同一个销毁 Promise；父域停机时同一清理项也会跑一遍。
    this.disposed = true;
    await this.gateScope.dispose("speech gate disposed");
  }

  /** dispose 主体：登记为 gate 作用域的清理项，父域停机同样触发。 */
  private async shutdown(): Promise<void> {
    this.disposed = true;
    const sessions = [...this.sessions.values()];
    for (const session of sessions) {
      this.disposeTurnScope(session, "DISPOSE");
    }
    // dispose 不进入各 session 队列：队列可能正等旧流退出，而这里正需要
    // 直接 abort 来让它退出。Cancel 操作本身仍以 active.done 作为写屏障。
    await Promise.all(
      sessions.map(async (session) => {
        await this.cancelActive(session, "DISPOSE");
        await session.queue.catch(() => undefined);
      }),
    );
    await Promise.all([...this.pendingDeliveries]);
    this.sessions.clear();
  }

  private enqueue(
    sessionId: string,
    operation: (session: SessionState) => Promise<void>,
  ): Promise<void> {
    if (this.stopped) {
      return Promise.resolve();
    }
    const session = this.getSession(sessionId);
    const run = session.queue.catch(() => undefined).then(() => operation(session));
    session.queue = run;
    return run;
  }

  private getSession(sessionId: string): SessionState {
    let session = this.sessions.get(sessionId);
    if (session === undefined) {
      session = {
        sessionId,
        scope: this.gateScope.fork(`speech:${sessionId}`),
        queue: Promise.resolve(),
        generation: 0,
        latestMindState: undefined,
        latestStance: undefined,
        latestUserText: undefined,
        pendingHold: undefined,
        turnScope: undefined,
        turnDisposal: undefined,
        active: undefined,
        bargeInOverride: undefined,
        consumedSparkIds: new Set<string>(),
        deliveredUtteranceIds: new Set<string>(),
      };
      this.sessions.set(sessionId, session);
    }
    return session;
  }

  private acceptMindState(session: SessionState, mindState: MindState): boolean {
    if (mindState.sessionId !== session.sessionId) {
      return false;
    }
    if (
      session.latestMindState !== undefined &&
      mindState.stateVersion < session.latestMindState.stateVersion
    ) {
      return false;
    }
    session.latestMindState = mindState;
    return true;
  }

  private scheduleHold(
    session: SessionState,
    stance: StanceFrame,
    userText: string | undefined,
    consumedSparkIds: readonly string[],
  ): void {
    const id = ++this.holdSequence;
    const trace = getCurrentTurnTrace();
    // HOLD 等待期同样属于一个 turn：降级定时器由 turn 作用域托管，打断时随作用域
    // 一起销毁，不会留下幽灵 BRIDGE。
    const turnScope = session.scope.fork(`turn:${stance.turnId}`);
    session.turnScope = turnScope;
    const pending: PendingHold = {
      id,
      ...(userText !== undefined ? { userText } : {}),
      consumedSparkIds,
      ...(trace !== undefined ? { trace } : {}),
      scheduledAt: performance.now(),
    };
    turnScope.setTimeout(
      "hold-fallback",
      () => {
        // 定时器回调已脱离原 ALS 上下文：显式恢复保存的 trace，四段 TTFT 打点
        // 仍落在原 turn 上；回调重新进入同一 session 队列，不递归调用公开方法。
        const run = runWithSavedTrace(pending.trace, () =>
          this.enqueue(session.sessionId, async (current) => {
            if (current.pendingHold?.id !== id) {
              // 这一轮已被取消：兜底回收本定时器自己创建的子域，不误伤新 turn。
              if (current.turnScope === turnScope) {
                await this.disposeTurnScope(current, "HOLD_TIMEOUT_SUPERSEDED");
              }
              return;
            }
            this.recordHoldWait(pending);
            current.pendingHold = undefined;
            const latest = current.latestMindState;
            if (latest === undefined) {
              await this.disposeTurnScope(current, "HOLD_TIMEOUT_WITHOUT_MIND_STATE");
              return;
            }
            // HOLD 到期只把同一份决策改为 BRIDGE；turnId 保持不变，但 utterance
            // generation 会递增，后续 DONE 不会再次触发 DIRECT 完整回答。
            await this.startResponse(current, {
              stance: { ...stance, posture: "BRIDGE" },
              mindState: latest,
              userText: pending.userText,
              consumedSparkIds: pending.consumedSparkIds,
              abortReason: "HOLD_TIMEOUT",
            });
          }),
        );
        run.catch((error: unknown) => {
          this.reportError(error, { sessionId: session.sessionId, turnId: stance.turnId });
        });
      },
      stance.holdTimeoutMs,
    );
    session.pendingHold = pending;
  }

  private recordHoldWait(pending: PendingHold): void {
    if (pending.trace === undefined) {
      return;
    }
    pending.trace.holdWaitMs += Math.max(
      0,
      performance.now() - pending.scheduledAt,
    );
  }

  /**
   * 同步发起当前 turn 作用域的销毁：abort 在同一 tick 内生效（Talker 流立刻收到
   * 中止），但清理项（clearTimeout）在微任务里跑，所以这里只发起、不 await。
   * 调用方因此能保持「读 session.active → 递增 generation → abort → 同步调用
   * gateway.abortUtterance」之间没有任何 await 的时序。
   */
  private disposeTurnScope(
    session: SessionState,
    reason: string,
  ): Promise<DisposeReport> | undefined {
    const turnScope = session.turnScope;
    session.turnScope = undefined;
    session.pendingHold = undefined;
    if (turnScope === undefined) {
      return session.turnDisposal;
    }
    const disposing = turnScope.dispose(reason);
    session.turnDisposal = disposing;
    return disposing;
  }

  private stanceForResponse(
    session: SessionState,
    mindState: MindState,
    posture: StanceFrame["posture"],
  ): StanceFrame | undefined {
    const base = session.latestStance ?? session.active?.stance;
    if (base === undefined) {
      return undefined;
    }
    return {
      ...base,
      stateVersion: mindState.stateVersion,
      posture,
    };
  }

  private async startSparkResponse(
    session: SessionState,
    mindState: MindState,
    spark: SparkItem,
    abortReason: string,
  ): Promise<void> {
    const stance: StanceFrame = {
      turnId: `spark:${spark.sparkId}`,
      stateVersion: mindState.stateVersion,
      posture: "DIRECT",
      holdTimeoutMs: 0,
      // INTERRUPT 级 Spark 需要立即熔断当前发言；posture 仍只决定如何开口。
      interruptCurrentSpeech: spark.urgency === "INTERRUPT",
      inflightActions: [],
      missingCapabilities: [],
      forbidClaimingIncapacity: true,
      forbidGuessingFacts: true,
      suggestedAngle: spark.summary,
    };
    session.latestStance = stance;
    session.latestUserText = spark.summary;
    await this.startResponse(session, {
      stance,
      mindState,
      userText: spark.summary,
      consumedSparkIds: [spark.sparkId],
      abortReason,
    });
  }

  private async startResponse(
    session: SessionState,
    input: {
      readonly stance: StanceFrame;
      readonly mindState: MindState;
      readonly userText: string | undefined;
      readonly consumedSparkIds: readonly string[];
      readonly abortReason: string;
    },
  ): Promise<void> {
    // 版本栅栏/新姿态统一走 cancelActive：旧 turn 作用域在此同步中止。
    await this.cancelActive(session, input.abortReason);
    if (this.stopped) {
      return;
    }

    const generation = ++session.generation;
    const utteranceId = `${this.gateway.channelId}:${session.sessionId}:${++this.utteranceSequence}`;
    let resolveDone = (): void => undefined;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    // 本轮 utterance 的所有者：Talker 流的 signal 直接取自 turn 作用域，
    // 打断时与 HOLD 定时器、渠道截断对账一起原子中止。
    const turnScope = session.scope.fork(`turn:${input.stance.turnId}`);
    session.turnScope = turnScope;
    const active: ActiveUtterance = {
      sessionId: session.sessionId,
      utteranceId,
      turnId: input.stance.turnId,
      generation,
      baseStateVersion: input.mindState.stateVersion,
      stance: input.stance,
      mindState: input.mindState,
      ...(input.userText !== undefined ? { userText: input.userText } : {}),
      consumedSparkIds: [...new Set(input.consumedSparkIds)],
      turnScope,
      done,
      resolveDone,
      finalizing: false,
      interruptionRequested: false,
    };

    // begin 也处在协调队列内，其他事件不能抢先 begin 另一个 utterance。
    // dispose 可直接使 generation 失效，因此 begin 返回后必须再检查；若
    // 检查失败，要关闭刚 begin 的渠道句柄，不能留下永远无人 finish 的流。
    try {
      await this.gateway.beginUtterance(utteranceId, input.stance.turnId);
    } catch (error) {
      if (session.turnScope === turnScope) {
        session.turnScope = undefined;
      }
      active.resolveDone();
      await turnScope.dispose("BEGIN_UTTERANCE_FAILED");
      throw error;
    }
    if (this.stopped || generation !== session.generation) {
      active.interruptionRequested = true;
      try {
        const result = await this.gateway.abortUtterance(
          utteranceId,
          "GENERATION_SUPERSEDED_BEFORE_BEGIN",
        );
        this.scheduleDelivery(session, active, result, true);
      } catch (error) {
        this.reportError(error, DefaultSpeechGate.contextOf(active));
      } finally {
        if (session.turnScope === turnScope) {
          session.turnScope = undefined;
        }
        // 先放行 active.done，再回收子域：等待方不会被作用域销毁拖住。
        active.resolveDone();
        await turnScope.dispose("GENERATION_SUPERSEDED_BEFORE_BEGIN");
      }
      return;
    }

    session.active = active;
    for (const sparkId of active.consumedSparkIds) {
      session.consumedSparkIds.add(sparkId);
    }

    // 不 await pump：否则协调队列会被整个模型流占住，版本更新无法及时
    // abort。pump 内部的 finally 只负责自己的生命周期，不递归启动新流。
    void this.pump(session, active).catch((error: unknown) => {
      this.reportError(error, DefaultSpeechGate.contextOf(active));
      active.resolveDone();
      if (session.active === active) {
        session.active = undefined;
      }
    });
  }

  private async pump(session: SessionState, active: ActiveUtterance): Promise<void> {
    const guarded = new StreamingOutputGuard(
      this.outputGuard,
      active.stance,
      active.mindState,
    );
    let deliveredGuardedText = false;

    const pushGuarded = async (text: string): Promise<boolean> => {
      if (text.length === 0) {
        return true;
      }
      if (!this.isCurrent(session, active)) {
        return false;
      }
      await this.gateway.pushChunk({
        utteranceId: active.utteranceId,
        turnId: active.turnId,
        deltaText: text,
        isFinal: false,
      });
      deliveredGuardedText = true;
      return this.isCurrent(session, active);
    };

    try {
      const recentTurns = await this.recentTurns(active.sessionId);
      const request = {
        ...(active.userText !== undefined ? { userText: active.userText } : {}),
        stance: active.stance,
        mindState: active.mindState,
        recentTurns,
        signal: active.turnScope.signal,
      };
      const trace = getCurrentTurnTrace();
      if (trace !== undefined && trace.tTalkerDispatch === undefined) {
        trace.tTalkerDispatch = performance.now();
      }
      const reply = this.talker.streamReply(request);
      for await (const rawChunk of reply) {
        if (!this.isCurrent(session, active)) {
          return;
        }
        if (!(await pushGuarded(guarded.push(rawChunk)))) {
          return;
        }
      }
      if (!(await pushGuarded(guarded.flush()))) {
        return;
      }
      if (!this.isCurrent(session, active)) {
        return;
      }

      if (!deliveredGuardedText) {
        // 合法 slot 水合为空或 Talker 没有正文时，沿用确定性安全回退，
        // 避免 begin 后静默 finish；回退本身同样是普通非 final 增量。
        if (
          !(await pushGuarded(
            "请补充关键细节，以便基于已确认的信息准确回答。",
          ))
        ) {
          return;
        }
      }
      if (!this.isCurrent(session, active)) {
        return;
      }

      // finish 与 abort 可能和 barge-in 竞争。finalizing 让取消方知道不要
      // 并发调用 abort，而是 abort signal、等待 finish 返回渠道实际结果。
      active.finalizing = true;
      const result = await this.gateway.finishUtterance(active.utteranceId);
      const wasInterrupted =
        result.wasInterrupted || active.interruptionRequested;
      if (session.active === active) {
        session.active = undefined;
      }
      active.resolveDone();
      this.scheduleDelivery(session, active, result, wasInterrupted);
    } catch (error) {
      if (this.isCurrent(session, active) && !active.finalizing) {
        active.finalizing = true;
        try {
          const result = await this.gateway.abortUtterance(
            active.utteranceId,
            "TALKER_OR_GATEWAY_ERROR",
          );
          if (session.active === active) {
            session.active = undefined;
          }
          active.resolveDone();
          this.scheduleDelivery(session, active, result, true);
        } catch (abortError) {
          this.reportError(abortError, DefaultSpeechGate.contextOf(active));
        }
      }
      if (!active.turnScope.signal.aborted) {
        this.reportError(error, DefaultSpeechGate.contextOf(active));
      }
    } finally {
      // turn 作用域被父域停机直接销毁时不能在这里清掉 session.active：gate 的清理项
      // 还要靠它同步发起 gateway.abortUtterance 完成截断对账。cancelActive 自己
      // 走的路径已先一步清空，这里只是兜底覆盖 pump 自行退出的分支。
      if (
        session.active === active &&
        !active.finalizing &&
        !active.turnScope.signal.aborted &&
        !this.stopped
      ) {
        session.active = undefined;
      }
      // resolveDone 是幂等 Promise 解决操作；覆盖 return、异常和取消路径，
      // 让等待旧流退出的新 generation 永远不会被卡住。
      active.resolveDone();
      if (session.turnScope === active.turnScope) {
        session.turnScope = undefined;
      }
      // 正常结束也要回收子域，保持作用域树干净。dispose 幂等：与取消路径复用
      // 同一个 Promise（且在 resolveDone 之后），因此不会死锁。
      await active.turnScope.dispose("utterance completed");
    }
  }

  private async cancelActive(session: SessionState, reason: string): Promise<void> {
    const active = session.active;
    /*
     * 关键时序（下面第一条 await 之前不得再插入 await）：
     * dispose() 的 abort 是同步的，但返回一个 Promise，所以这里只同步发起销毁，
     * 让 turn 作用域的 signal 在同一 tick 内中止，随后继续同步走到
     * gateway.abortUtterance(...)。若中途 await，pump 可能抢先清空 session.active，
     * 截断对账（actualSpokenText / wasInterrupted）就会丢失。
     */
    const disposing = this.disposeTurnScope(session, reason);
    if (active === undefined) {
      session.generation += 1;
      await disposing;
      return;
    }
    session.generation += 1;
    active.interruptionRequested = true;

    if (active.finalizing) {
      // gateway.finish 已在进行，不能再对同一渠道并发 abort；等它给出
      // actualSpokenText/wasInterrupted，pump 会把该真实结果送到 sink。
      await active.done;
      await disposing;
      return;
    }

    if (session.active === active) {
      session.active = undefined;
    }
    let result: SpeechDeliveryResult;
    try {
      result = await this.gateway.abortUtterance(active.utteranceId, reason);
    } catch (error) {
      this.reportError(error, DefaultSpeechGate.contextOf(active));
      // abort 失败也不能伪造“旧写流已退出”。仍等待 pump 的 generation
      // 检查与 finally，避免新 begin 和旧 push 在渠道故障时交错。
      await active.done;
      await disposing;
      return;
    }
    // abort 已结束渠道写入；再等 pump 退出 async iterator，之后新流才能
    // begin。delivery 去重以 utteranceId 为键，同 turn 的重生成仍可分别记录。
    await active.done;
    await disposing;
    this.scheduleDelivery(session, active, result, true);
  }

  private isCurrent(session: SessionState, active: ActiveUtterance): boolean {
    return (
      !this.stopped &&
      session.active === active &&
      session.generation === active.generation &&
      !active.turnScope.signal.aborted
    );
  }

  private scheduleDelivery(
    session: SessionState,
    active: ActiveUtterance,
    result: SpeechDeliveryResult,
    wasInterrupted: boolean,
  ): void {
    /*
     * 对账绝不能在 session 协调队列内 await。常见桥接是 sink -> kernel ->
     * 同一 session 串行队列；若这里等待 sink，而 kernel 正等待 gate 回调，
     * 就会形成跨层死锁。delivery 只追踪到后台集合，dispose 时才统一等待。
     */
    const delivery = this.deliver(session, active, result, wasInterrupted);
    this.pendingDeliveries.add(delivery);
    void delivery
      .catch((error: unknown) => {
        this.reportError(error, DefaultSpeechGate.contextOf(active));
      })
      .finally(() => this.pendingDeliveries.delete(delivery));
  }

  private async deliver(
    session: SessionState,
    active: ActiveUtterance,
    result: SpeechDeliveryResult,
    wasInterrupted: boolean,
  ): Promise<void> {
    if (
      session.deliveredUtteranceIds.has(active.utteranceId) ||
      session.deliveredUtteranceIds.has(result.utteranceId)
    ) {
      return;
    }
    session.deliveredUtteranceIds.add(active.utteranceId);
    session.deliveredUtteranceIds.add(result.utteranceId);
    // 截断对账：渠道回传的实际已播文本优先于服务端已推送缓冲，保证
    // BotSpokeEvent 与用户真正听到/看到的内容一致。
    const override = session.bargeInOverride;
    const actualSpokenText = override !== undefined
      && (override.utteranceId === active.utteranceId || override.utteranceId === result.utteranceId)
      ? override.text
      : result.actualSpokenText;
    if (override !== undefined && override.utteranceId === active.utteranceId) {
      session.bargeInOverride = undefined;
    }
    await this.onBotSpoke({
      sessionId: active.sessionId,
      turnId: result.turnId,
      actualSpokenText,
      wasInterrupted,
      consumedSparkIds: active.consumedSparkIds,
    });
  }

  private selectSpark(
    session: SessionState,
    mindState: MindState,
    urgency?: SparkItem["urgency"],
  ): SparkItem | undefined {
    return mindState.pendingSparks.find(
      (spark) =>
        !session.consumedSparkIds.has(spark.sparkId) &&
        (urgency === undefined || spark.urgency === urgency),
    );
  }

  private selectIdleSpark(
    mindState: MindState,
    session: SessionState,
  ): SparkItem | undefined {
    const eligible = mindState.pendingSparks.filter(
      (spark) =>
        !session.consumedSparkIds.has(spark.sparkId) &&
        (spark.urgency === "OPPORTUNISTIC" || spark.urgency === "IDLE_PUSH"),
    );
    return (
      eligible.find((spark) => spark.urgency === "IDLE_PUSH") ?? eligible[0]
    );
  }

  private readonly reportError = (error: unknown, context?: SpeechErrorContext): void => {
    if (this.onError !== undefined) {
      this.onError(error, context);
    }
  };

  private static contextOf(active: ActiveUtterance): SpeechErrorContext {
    return {
      sessionId: active.sessionId,
      turnId: active.turnId,
      utteranceId: active.utteranceId,
    };
  }
}

function hasNewVerifiedInformation(
  previous: MindState | undefined,
  next: MindState,
): boolean {
  if (previous === undefined) {
    return (
      next.verifiedFacts.length > 0 ||
      Object.keys(next.passthroughSlots).length > 0
    );
  }
  const oldFacts = new Set(previous.verifiedFacts);
  if (next.verifiedFacts.some((fact) => !oldFacts.has(fact))) {
    return true;
  }
  return Object.entries(next.passthroughSlots).some(
    ([name, value]) => previous.passthroughSlots[name] !== value,
  );
}
