import { performance } from "node:perf_hooks";
import {
  EffectScope,
  createTurnLatencyTrace,
  runWithTurnTrace,
  type GateDecision,
  type MindState,
  type TurnDecisionInput,
  type TurnDecisionObservation,
  type TurnPhysicalState,
  type TurnReentryEvent,
  type TurnSettledReason,
  type TurnSpeechRequest,
  type TurnWorkerRequest,
  type WorkDirective,
  type TurnLatencyTrace,
} from "@chorus-bot/contracts";
import { safeTurnDecision } from "./turn-decision-gate.js";
import {
  completeTurnWorker,
  failTurnWorker,
  finishTurnSpeech,
  publishTurnPresence,
  seedTurnFacts,
  type SpeechCompletionInput,
} from "./turn-lifecycle.js";
import { buildTurnDecisionInput, sanitizeTurnDecision } from "./turn-decision-runtime.js";
import { abortTurnOperations, settleTurn } from "./turn-settlement.js";
import {
  recallQueryHash,
  queuePendingTurnEvent,
  takePendingTurnEvent,
  resolveTurnCoordinatorLimits,
  turnErrorText,
  type ActiveSpeech,
  type StartTurnInput,
  type TurnCoordinatorLimits,
  type TurnCoordinatorPorts,
  type TurnRuntime,
  type WorkerCompletionInput,
} from "./turn-coordinator-types.js";

export * from "./turn-coordinator-types.js";

/**
 * 单会话、单逻辑回合协调器。
 *
 * 关键不变量：
 * - Gate 与 Talker 都只在同步状态迁移之外运行；二者合计最多一个在途。
 * - worker 可并行，但同一 worker 的终态只被接受一次；turnId + workerId + scope 三重围栏。
 * - 在途 Gate/Talker 期间的终态只写台账并设置 pendingReentry，绝不并发启动第二个 Gate，
 *   也绝不为了新事实打断一条普通发言。
 * - 所有 timer、决策、worker 和发言均归属本 turn 的 EffectScope 子树。
 */
export class TurnCoordinator {
  readonly #ports: TurnCoordinatorPorts;
  readonly #parentScope: EffectScope;
  readonly #ownsScope: boolean;
  readonly #limits: Required<TurnCoordinatorLimits>;
  readonly #turns = new Map<string, TurnRuntime>();
  readonly #retiring = new Map<string, TurnRuntime>();
  readonly #now: () => number;

  public constructor(
    ports: TurnCoordinatorPorts,
    options: TurnCoordinatorLimits & {
      readonly parentScope?: EffectScope;
      readonly now?: () => number;
    } = {},
  ) {
    this.#ports = ports;
    this.#parentScope = options.parentScope ?? new EffectScope("turn-coordinator");
    this.#ownsScope = options.parentScope === undefined;
    this.#limits = resolveTurnCoordinatorLimits(options);
    this.#now = options.now ?? (() => performance.now());
  }

  /** 新输入先同步作废旧回合并 abort，再创建新 turn；旧 LLM 写回会因身份不符而无效。 */
  public startTurn(input: StartTurnInput): {
    readonly turnId: string;
    readonly state: TurnPhysicalState;
  } {
    this.preempt(input.sessionId, "SUPERSEDED");
    const scope = this.#parentScope.fork(`turn:${input.turnId}`);
    const facts = seedTurnFacts(input.mindState, this.#limits.maxTurnFacts);
    const turn: TurnRuntime = {
      sessionId: input.sessionId,
      turnId: input.turnId,
      startedAtMs: this.#now(),
      userMessage: input.userText,
      recentHistory: input.recentHistory.map((turn) => ({ ...turn })),
      hasMediaInput: input.hasMediaInput === true,
      ambientNotes: input.ambientNotes !== undefined ? [...input.ambientNotes] : [],
      scope,
      trace: createTurnLatencyTrace(input.sessionId, input.turnId),
      limits: this.#limits,
      facts,
      activeWorkers: new Map(),
      seenQueryHashes: new Set(),
      triedRecallQueries: [],
      spokenInThisTurn: [],
      mindState: input.mindState,
      mindVersion: 0,
      lastSpokenMindVersion: 0,
      phase: "DECIDING",
      decidingInFlight: false,
      decisionScope: undefined,
      applyingDecision: false,
      decisionSequence: 0,
      speechInFlight: false,
      activeSpeech: undefined,
      pendingReentry: false,
      pendingEvents: [],
      recallHopCount: 0,
      recallExhausted: false,
      ackCount: 0,
      utterCount: 0,
      reentryCount: 0,
      stallPulseEmitted: false,
      stallTimerCancel: undefined,
      lastSpeechAtMs: undefined,
      wallExpired: false,
      retireReason: undefined,
      retireTimerCancel: undefined,
      settled: false,
      workerSequence: 0,
    };
    this.#turns.set(input.sessionId, turn);
    scope.setTimeout(
      "turn-wall-timeout",
      () => this.#onWallTimeout(turn),
      turn.limits.turnWallTimeoutMs,
    );
    this.#requestDecision(turn, { type: "USER_INPUT", text: input.userText, atMs: this.#now() });
    return { turnId: input.turnId, state: "DECIDING" };
  }

  /** Barge-in/新输入共用的同步抢占边界。 */
  public preempt(
    sessionId: string,
    reason: "SUPERSEDED" | "INTERRUPTED" | "SHUTDOWN" = "SUPERSEDED",
  ): boolean {
    const turn = this.#turns.get(sessionId);
    if (turn === undefined) return false;
    if (turn.activeSpeech !== undefined) this.#retire(turn, reason);
    else this.#settle(turn, reason);
    return true;
  }

  public async dispose(): Promise<void> {
    for (const turn of [...this.#turns.values(), ...this.#retiring.values()]) {
      this.#settle(turn, "SHUTDOWN");
    }
    if (this.#ownsScope) await this.#parentScope.dispose("turn coordinator disposed");
  }

  public currentTurnId(sessionId: string): string | undefined {
    return this.#turns.get(sessionId)?.turnId;
  }

  /** 退休回合只允许完成既有发言对账，不允许 worker/决策写回。 */
  public expectsSpeech(sessionId: string, turnId: string): boolean {
    const active = this.#turns.get(sessionId);
    if (active?.turnId === turnId) return true;
    return this.#retiring.get(sessionId)?.turnId === turnId;
  }

  public workerTurnId(sessionId: string, workerId: string): string | undefined {
    const turn = this.#turns.get(sessionId);
    return turn?.activeWorkers.has(workerId) ? turn.turnId : undefined;
  }

  public workerKind(
    sessionId: string,
    workerId: string,
  ): "memory_recall" | "tool_worker" | undefined {
    const turn = this.#turns.get(sessionId);
    return turn?.activeWorkers.get(workerId)?.request.kind;
  }

  public getTrace(sessionId: string, turnId: string): TurnLatencyTrace | undefined {
    const turn = this.#turns.get(sessionId);
    return turn?.turnId === turnId ? turn.trace : undefined;
  }

  /** 供内核派发慢速工具 Worker 时读取当前回合的只读历史与低权重环境参考（如 ambient.location）。 */
  public getTurnContextHints(
    sessionId: string,
    turnId: string,
  ):
    | {
        readonly recentHistory: TurnRuntime["recentHistory"];
        readonly ambientNotes: readonly string[];
      }
    | undefined {
    const turn = this.#turns.get(sessionId);
    if (turn?.turnId !== turnId) return undefined;
    return {
      recentHistory: turn.recentHistory,
      ambientNotes: turn.ambientNotes,
    };
  }

  public completeWorker(input: WorkerCompletionInput) {
    return completeTurnWorker(this.#turns.get(input.sessionId), input, this.#now, (turn, event) =>
      this.#queueReentry(turn, event),
    );
  }

  public failWorker(
    sessionId: string,
    workerId: string,
    mindState: MindState,
    reason: string,
    atMs = this.#now(),
  ): boolean {
    return failTurnWorker(
      this.#turns.get(sessionId),
      workerId,
      mindState,
      reason,
      atMs,
      (turn, event) => this.#queueReentry(turn, event),
    );
  }

  public finishSpeech(input: SpeechCompletionInput): boolean {
    const active = this.#turns.get(input.sessionId);
    const turn = active?.turnId === input.turnId ? active : this.#retiring.get(input.sessionId);
    if (turn?.turnId !== input.turnId) return false;
    return finishTurnSpeech(turn, input, this.#now, {
      requestDecision: (current, event) => this.#requestDecision(current, event),
      settleIfQuiescent: (current) => this.#settleIfQuiescent(current),
      settle: (current, reason) => this.#settle(current, reason),
      scheduleStallPulse: (current) => this.#scheduleStallPulse(current),
    });
  }

  /** 可显式重入 STALL_PULSE；生产由 scope 内的一次性 timer 调用。 */
  public emitStallPulse(sessionId: string, turnId: string): boolean {
    const turn = this.#turns.get(sessionId);
    if (turn === undefined || turn.turnId !== turnId || turn.activeWorkers.size === 0) return false;
    const event: TurnReentryEvent = { type: "STALL_PULSE", atMs: this.#now() };
    if (turn.decidingInFlight || turn.speechInFlight) {
      queuePendingTurnEvent(turn, event);
      return true;
    }
    this.#requestDecision(turn, event);
    return true;
  }

  #queueReentry(turn: TurnRuntime, event: TurnReentryEvent): void {
    queuePendingTurnEvent(turn, event);
    if (turn.decidingInFlight || turn.speechInFlight || turn.applyingDecision) return;
    this.#requestDecision(turn, takePendingTurnEvent(turn, event));
  }

  #requestDecision(turn: TurnRuntime, event: TurnReentryEvent, forceFallback = false): void {
    if (turn.settled || turn.decidingInFlight || turn.speechInFlight || turn.applyingDecision) {
      queuePendingTurnEvent(turn, event);
      return;
    }
    if (turn.reentryCount >= turn.limits.maxReentries) {
      turn.pendingReentry = false;
      turn.pendingEvents = [];
      this.#settleIfQuiescent(turn);
      return;
    }
    turn.reentryCount += 1;
    turn.trace.decisionAttempts += 1;
    turn.phase = "DECIDING";
    turn.decidingInFlight = true;
    const decisionScope = turn.scope.fork(`decision:${turn.reentryCount}`);
    const decisionSequence = ++turn.decisionSequence;
    turn.decisionScope = decisionScope;
    const reentryTrace = {
      index: turn.reentryCount,
      eventType: event.type,
      startedAt: this.#now(),
    };
    turn.trace.reentries.push(reentryTrace);
    const input = buildTurnDecisionInput(turn, event, decisionScope.signal, this.#now, this.#ports);
    const fallbackBefore = turn.trace.decisionFallbackCount;
    const startedAt = this.#now();
    turn.trace.tStep0Start ??= startedAt;

    // 不在任何 session 互斥锁里 await LLM。完成后的所有写回都经过 isCurrent 身份围栏。
    const operation = runWithTurnTrace(turn.trace, () =>
      forceFallback || turn.wallExpired
        ? Promise.resolve(safeTurnDecision(input))
        : this.#ports.gate.decide(input),
    );
    void operation
      .then((rawDecision) => {
        if (!this.#isCurrent(turn) || decisionSequence !== turn.decisionSequence) return;
        const fallbackUsed = turn.trace.decisionFallbackCount > fallbackBefore;
        const decision = sanitizeTurnDecision(turn, input, rawDecision);
        this.#finishDecision(turn, decision, input, startedAt, fallbackUsed);
      })
      .catch((error: unknown) => {
        if (!this.#isCurrent(turn) || decisionSequence !== turn.decisionSequence) return;
        if (!decisionScope.signal.aborted) this.#report(error);
        this.#finishDecision(turn, safeTurnDecision(input), input, startedAt, true);
      });
  }

  #finishDecision(
    turn: TurnRuntime,
    decision: GateDecision,
    input: TurnDecisionInput,
    startedAt: number,
    fallbackUsed: boolean,
  ): void {
    turn.decidingInFlight = false;
    turn.applyingDecision = true;
    const scope = turn.decisionScope;
    turn.decisionScope = undefined;
    if (scope !== undefined) void scope.dispose("decision finished");
    const endedAt = this.#now();
    turn.trace.tStep0End = endedAt;
    const trace = turn.trace.reentries.find((item) => item.index === turn.reentryCount);
    if (trace !== undefined) {
      trace.endedAt = endedAt;
      trace.decisionDurationMs = Math.max(0, endedAt - startedAt);
      trace.fallbackUsed = fallbackUsed;
      trace.speechKind = decision.speech.kind;
      trace.workKinds = decision.work.map((work) => work.kind);
      trace.rationale = decision.rationale;
    }
    const observation: TurnDecisionObservation = {
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      atMs: endedAt,
      event: input.event,
      meter: input.meter,
      constraints: input.constraints,
      decision,
      durationMs: Math.max(0, endedAt - startedAt),
      fallbackUsed,
    };
    try {
      this.#ports.onDecision?.(observation);
    } catch (error) {
      this.#report(error);
    }

    for (const work of decision.work) this.#startWork(turn, work);
    if (decision.speech.kind !== "SILENT") this.#startSpeech(turn, input, decision.speech);
    turn.applyingDecision = false;
    turn.phase = turn.decidingInFlight ? "DECIDING" : "ACTIVE";

    if (turn.pendingEvents.length > 0 && !turn.speechInFlight && !turn.decidingInFlight) {
      const next = takePendingTurnEvent(turn, input.event);
      this.#requestDecision(turn, next, turn.wallExpired);
      return;
    }
    publishTurnPresence(turn, this.#ports.onPresence, undefined, this.#ports.onError);
    this.#settleIfQuiescent(turn);
    if (!turn.settled) this.#scheduleStallPulse(turn);
  }

  #startWork(turn: TurnRuntime, directive: WorkDirective): void {
    if (turn.settled || turn.wallExpired) return;
    if (directive.kind === "MEMORY_RECALL") {
      if (turn.recallExhausted || turn.recallHopCount >= turn.limits.maxRecallHops) return;
      turn.recallHopCount += 1;
    }
    const workerId = `${turn.turnId}:worker:${++turn.workerSequence}`;
    const scope = turn.scope.fork(`worker:${workerId}`);
    const querySummary =
      directive.kind === "MEMORY_RECALL" ? directive.queries.join(" | ") : directive.capability;
    const request: TurnWorkerRequest = {
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      workerId,
      kind: directive.kind === "MEMORY_RECALL" ? "memory_recall" : "tool_worker",
      querySummary,
      scope,
      directive,
    };
    turn.activeWorkers.set(workerId, { request, startedAtMs: this.#now() });
    if (directive.kind === "MEMORY_RECALL") {
      for (const query of directive.queries) {
        turn.seenQueryHashes.add(recallQueryHash(query));
        turn.triedRecallQueries.push(query);
      }
      turn.trace.recallHops.push({
        hop: turn.recallHopCount,
        workerId,
        queries: [...directive.queries],
        startedAt: this.#now(),
      });
    }
    scope.setTimeout(
      "worker-hard-timeout",
      () => {
        this.#onWorkerTimeout(turn, request);
      },
      turn.limits.workerHardTimeoutMs,
    );
    try {
      runWithTurnTrace(turn.trace, () => this.#ports.workers.start(request));
    } catch (error) {
      // 同步派发失败也走统一 WORKER_FAILED 重入，不留一个永远 ACTIVE 的空 worker。
      const reason = turnErrorText(error);
      this.#report(error);
      this.failWorker(turn.sessionId, workerId, turn.mindState, reason);
    }
  }

  #startSpeech(
    turn: TurnRuntime,
    decisionInput: TurnDecisionInput,
    directive: Extract<GateDecision["speech"], { kind: "ACK" | "UTTER" }>,
  ): void {
    if (turn.speechInFlight || turn.decidingInFlight || turn.settled || turn.wallExpired) return;
    const scope = turn.scope.fork(`speech:${turn.utterCount + turn.ackCount + 1}`);
    const speechId = `${turn.turnId}:speech:${turn.utterCount + turn.ackCount + 1}`;
    const active: ActiveSpeech = {
      speechId,
      directive,
      mindVersion: decisionInput.meter.mindVersion,
      scope,
    };
    turn.activeSpeech = active;
    turn.speechInFlight = true;
    if (directive.kind === "ACK") turn.ackCount += 1;
    else turn.utterCount += 1;
    this.#cancelStallTimer(turn);
    const required =
      directive.kind === "UTTER" ? new Set(directive.requiredFactIds) : new Set<string>();
    const verifiedFacts = decisionInput.mindState.verifiedFacts.filter(
      (fact) => directive.kind === "UTTER" && required.has(fact.factId),
    );
    const request: TurnSpeechRequest = {
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      speechId,
      directive,
      mindState: turn.mindState,
      verifiedFacts,
      turnContext: decisionInput.turnContext,
      mindVersion: active.mindVersion,
      scope,
    };
    try {
      runWithTurnTrace(turn.trace, () => this.#ports.speech.start(request));
    } catch (error) {
      this.#report(error);
      turn.speechInFlight = false;
      turn.activeSpeech = undefined;
      void scope.dispose("speech dispatch failed");
      this.#queueReentry(turn, {
        type: "SPEECH_FINISHED",
        spokenMindVersion: active.mindVersion,
        atMs: this.#now(),
      });
    }
  }

  #settleIfQuiescent(turn: TurnRuntime): void {
    if (
      turn.settled ||
      turn.decidingInFlight ||
      turn.speechInFlight ||
      turn.activeWorkers.size > 0 ||
      turn.pendingReentry
    ) {
      return;
    }
    let reason: TurnSettledReason = "COMPLETED";
    if (turn.wallExpired) reason = "WALL_TIMEOUT";
    else if (turn.reentryCount >= turn.limits.maxReentries) reason = "QUOTA_EXHAUSTED";
    // Gate 已审查 unspokenFactIds 并明确选择 SILENT：对齐版本表示“无待表达增量”，
    // 而不是伪造一段并未发生的发言。ACK 永远不会走这条对齐路径。
    if (turn.mindVersion > turn.lastSpokenMindVersion)
      turn.lastSpokenMindVersion = turn.mindVersion;
    this.#settle(turn, reason);
  }

  #retire(turn: TurnRuntime, reason: TurnSettledReason): void {
    turn.retireReason = reason;
    turn.pendingReentry = false;
    turn.pendingEvents = [];
    turn.decidingInFlight = false;
    turn.decisionSequence += 1;
    this.#cancelStallTimer(turn);
    this.#turns.delete(turn.sessionId);
    this.#retiring.set(turn.sessionId, turn);
    // 先同步 abort，再向渠道请求实际已播文本；Gate/worker 此时已失去写回资格。
    abortTurnOperations(turn, reason);
    void Promise.resolve(this.#ports.speech.cancel(turn.sessionId, turn.turnId, reason)).catch(
      (error) => this.#report(error),
    );
    turn.retireTimerCancel = this.#parentScope.setTimeout(
      "retire-grace",
      () => this.#settle(turn, reason),
      turn.limits.retireGraceMs,
    );
  }

  #settle(turn: TurnRuntime, reason: TurnSettledReason): void {
    if (turn.settled) return;
    if (this.#turns.get(turn.sessionId) === turn) this.#turns.delete(turn.sessionId);
    if (this.#retiring.get(turn.sessionId) === turn) this.#retiring.delete(turn.sessionId);
    settleTurn(turn, reason, this.#ports, this.#now);
  }

  #scheduleStallPulse(turn: TurnRuntime): void {
    if (
      turn.settled ||
      turn.wallExpired ||
      turn.stallPulseEmitted ||
      turn.activeWorkers.size === 0 ||
      turn.speechInFlight ||
      turn.stallTimerCancel !== undefined
    ) {
      return;
    }
    turn.stallPulseEmitted = true;
    turn.stallTimerCancel = turn.scope.setTimeout(
      "stall-pulse",
      () => {
        turn.stallTimerCancel = undefined;
        runWithTurnTrace(turn.trace, () => this.emitStallPulse(turn.sessionId, turn.turnId));
      },
      turn.limits.stallPulseMs,
    );
  }

  #cancelStallTimer(turn: TurnRuntime): void {
    turn.stallTimerCancel?.();
    turn.stallTimerCancel = undefined;
  }

  #onWorkerTimeout(turn: TurnRuntime, request: TurnWorkerRequest): void {
    if (!this.#isCurrent(turn) || !turn.activeWorkers.has(request.workerId)) return;
    const reason = `Worker ${request.workerId} exceeded ${turn.limits.workerHardTimeoutMs}ms`;
    const callback = this.#ports.onWorkerTimeout;
    // 先从协调态摘除并发起失败重入，再执行观测/取消。即使底层 executor 完全不合作，
    // 物理超时也不会把回合卡死在 ACTIVE。
    this.failWorker(turn.sessionId, request.workerId, turn.mindState, reason);
    if (callback !== undefined) {
      void Promise.resolve(runWithTurnTrace(turn.trace, () => callback(request, reason))).catch(
        (error: unknown) => this.#report(error),
      );
    }
    void Promise.resolve(this.#ports.workers.cancel(request.workerId, reason)).catch((error) =>
      this.#report(error),
    );
    void request.scope.dispose("worker hard timeout");
  }

  #onWallTimeout(turn: TurnRuntime): void {
    if (!this.#isCurrent(turn)) return;
    turn.wallExpired = true;
    const reason = `Turn ${turn.turnId} exceeded ${turn.limits.turnWallTimeoutMs}ms`;
    if (turn.decidingInFlight) {
      // 作废旧 Promise 写回；不合作的 Gate 实现也不能越过墙钟继续改状态。
      turn.decisionSequence += 1;
      turn.decidingInFlight = false;
      if (turn.decisionScope !== undefined) void turn.decisionScope.dispose(reason);
      turn.decisionScope = undefined;
    }
    for (const worker of [...turn.activeWorkers.values()])
      this.#onWorkerTimeout(turn, worker.request);
    if (turn.speechInFlight) {
      void Promise.resolve(this.#ports.speech.cancel(turn.sessionId, turn.turnId, reason)).catch(
        (error) => this.#report(error),
      );
      // wall 是硬上限：取消是 best-effort，但不能等待不合作 Talker 的对账。
      this.#settle(turn, "WALL_TIMEOUT");
      return;
    }
    if (!turn.decidingInFlight && !turn.speechInFlight && turn.activeWorkers.size === 0) {
      this.#requestDecision(turn, { type: "STALL_PULSE", atMs: this.#now() }, true);
    }
  }

  #isCurrent(turn: TurnRuntime): boolean {
    return !turn.settled && this.#turns.get(turn.sessionId) === turn && !turn.scope.signal.aborted;
  }

  #report(error: unknown): void {
    try {
      this.#ports.onError?.(error);
    } catch {
      // 观测回调不能破坏状态迁移。
    }
  }
}
