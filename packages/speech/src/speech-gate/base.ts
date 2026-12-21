import {
  runWithTurnTrace,
  EffectScope,
  type ChannelGateway,
  type DisposeReport,
  type MindState,
  type ScopeSnapshot,
  type ScopeTimers,
  type TurnLatencyTrace,
} from "@chorus-bot/contracts";
import { DeterministicOutputGuard } from "../output-gate/output-guard.js";
import type {
  ActiveUtterance,
  DefaultSpeechGateOptions,
  DeliverySink,
  OutputGuard,
  RecentTurnsProvider,
  SessionState,
  SpeechErrorContext,
  SpeechErrorReporter,
  SpeechScheduler,
  SpeechTurnFailure,
  SpeechTurnFailureReporter,
  Talker,
} from "./types.js";

/** 渠道回传的文本来自客户端，必须限长才能进入事件日志与长期记忆。 */
export const MAX_BARGE_IN_TEXT_CHARS = 20_000;

/**
 * gate 停机清理项的预算：它要等会话队列与后台 delivery 收尾，真实 sink 可能慢于
 * EffectScope 默认的 3000ms 单步守卫；超时会让 dispose() 提前返回、丢对账。
 */
export const GATE_SHUTDOWN_TIMEOUT_MS = 30_000;

export const defaultScheduler: SpeechScheduler = {
  setTimeout(callback, timeoutMs) {
    return globalThis.setTimeout(callback, timeoutMs);
  },
  clearTimeout(handle) {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
  },
};

export function runWithSavedTrace<T>(trace: TurnLatencyTrace | undefined, operation: () => T): T {
  return trace === undefined ? operation() : runWithTurnTrace(trace, operation);
}

/** SpeechGate 各实例共享的状态、作用域生命周期与内部协调原语。 */
export abstract class SpeechGateBase {
  protected readonly gateway: ChannelGateway;
  protected readonly talker: Talker;
  protected readonly onBotSpoke: DeliverySink;
  protected readonly recentTurns: RecentTurnsProvider;
  protected readonly outputGuard: OutputGuard;
  protected readonly scheduler: SpeechScheduler;
  protected readonly onError?: SpeechErrorReporter;
  protected readonly onTurnFailure?: SpeechTurnFailureReporter;
  protected readonly gateScope: EffectScope;
  protected readonly sessions = new Map<string, SessionState>();
  protected readonly pendingDeliveries = new Set<Promise<void>>();
  protected utteranceSequence = 0;
  protected holdSequence = 0;
  protected disposed = false;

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
    if (options.onTurnFailure !== undefined) {
      this.onTurnFailure = options.onTurnFailure;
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
  protected get stopped(): boolean {
    return this.disposed || this.gateScope.signal.aborted;
  }

  public async dispose(): Promise<void> {
    // 幂等：重复调用复用同一个销毁 Promise；父域停机时同一清理项也会跑一遍。
    this.disposed = true;
    await this.gateScope.dispose("speech gate disposed");
  }

  /** dispose 主体：登记为 gate 作用域的清理项，父域停机同样触发。 */
  protected async shutdown(): Promise<void> {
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

  protected enqueue(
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

  protected getSession(sessionId: string): SessionState {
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

  protected acceptMindState(session: SessionState, mindState: MindState): boolean {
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

  /**
   * 同步发起当前 turn 作用域的销毁：abort 在同一 tick 内生效（Talker 流立刻收到
   * 中止），但清理项（clearTimeout）在微任务里跑，所以这里只发起、不 await。
   * 调用方因此能保持「读 session.active → 递增 generation → abort → 同步调用
   * gateway.abortUtterance」之间没有任何 await 的时序。
   */
  protected disposeTurnScope(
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

  protected readonly reportError = (error: unknown, context?: SpeechErrorContext): void => {
    if (this.onError !== undefined) {
      this.onError(error, context);
    }
  };

  protected readonly reportTurnFailure = (failure: SpeechTurnFailure): void => {
    if (this.onTurnFailure === undefined) return;
    try {
      void Promise.resolve(this.onTurnFailure(failure)).catch((error: unknown) => {
        this.reportError(error, {
          sessionId: failure.sessionId,
          turnId: failure.turnId,
          ...(failure.utteranceId === undefined ? {} : { utteranceId: failure.utteranceId }),
        });
      });
    } catch (error: unknown) {
      this.reportError(error, {
        sessionId: failure.sessionId,
        turnId: failure.turnId,
        ...(failure.utteranceId === undefined ? {} : { utteranceId: failure.utteranceId }),
      });
    }
  };

  protected static contextOf(active: ActiveUtterance): SpeechErrorContext {
    return {
      sessionId: active.sessionId,
      turnId: active.turnId,
      utteranceId: active.utteranceId,
    };
  }

  protected abstract cancelActive(session: SessionState, reason: string): Promise<void>;
}

export function hasNewVerifiedInformation(
  previous: MindState | undefined,
  next: MindState,
): boolean {
  if (previous === undefined) {
    return next.verifiedFacts.length > 0 || Object.keys(next.passthroughSlots).length > 0;
  }
  const oldFacts = new Set(previous.verifiedFacts);
  if (next.verifiedFacts.some((fact) => !oldFacts.has(fact))) {
    return true;
  }
  return Object.entries(next.passthroughSlots).some(
    ([name, value]) => previous.passthroughSlots[name] !== value,
  );
}
