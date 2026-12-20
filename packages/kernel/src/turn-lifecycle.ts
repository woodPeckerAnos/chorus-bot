import type {
  MindState,
  TurnReentryEvent,
  TurnSettledReason,
  VerifiedFactSnapshot,
} from "@chorus-bot/contracts";
import {
  seedFactId,
  seedNodeId,
  takePendingTurnEvent,
  type TurnCoordinatorPorts,
  type TurnRuntime,
  type WorkerCompletionInput,
} from "./turn-coordinator-types.js";

export function seedTurnFacts(
  mindState: MindState,
  maxTurnFacts: number,
): Map<string, VerifiedFactSnapshot> {
  const facts = new Map<string, VerifiedFactSnapshot>();
  for (const text of mindState.verifiedFacts) {
    if (facts.size >= maxTurnFacts) break;
    const factId = seedFactId(text);
    const nodeId = seedNodeId(text);
    facts.set(factId, {
      factId,
      text,
      workerId: "mindstate",
      kind: "tool_worker",
      ...(nodeId === undefined ? {} : { nodeId }),
      mindVersion: 0,
    });
  }
  return facts;
}

/** 单个 DONE 原子应用整批事实；同一 wave 的全部增量共享一个 mindVersion。 */
export function commitTurnFacts(
  turn: TurnRuntime,
  facts: readonly Omit<VerifiedFactSnapshot, "mindVersion">[],
): string[] {
  const deltaFactIds: string[] = [];
  const changed = new Map<string, Omit<VerifiedFactSnapshot, "mindVersion">>();
  for (const fact of facts) {
    const previous = turn.facts.get(fact.factId);
    if (previous?.text === fact.text) continue;
    if (previous === undefined && turn.facts.size >= turn.limits.maxTurnFacts) continue;
    changed.set(fact.factId, fact);
    deltaFactIds.push(fact.factId);
  }
  if (changed.size > 0) {
    const mindVersion = ++turn.mindVersion;
    for (const [factId, fact] of changed) turn.facts.set(factId, { ...fact, mindVersion });
  }
  return deltaFactIds;
}

export function completeRecallHopTrace(
  turn: TurnRuntime,
  workerId: string,
  atMs: number,
  deltaFactIds: readonly string[],
): void {
  const hop = turn.trace.recallHops.find((item) => item.workerId === workerId);
  if (hop === undefined) return;
  hop.endedAt = atMs;
  hop.durationMs = Math.max(0, atMs - hop.startedAt);
  hop.deltaFactIds = [...deltaFactIds];
  hop.hitNodeIds = [...turn.facts.values()].flatMap((fact) =>
    fact.workerId === workerId && fact.nodeId !== undefined ? [fact.nodeId] : [],
  );
}

export function completeTurnWorker(
  turn: TurnRuntime | undefined,
  input: WorkerCompletionInput,
  now: () => number,
  queueReentry: (turn: TurnRuntime, event: TurnReentryEvent) => void,
): { readonly accepted: boolean; readonly deltaFactIds: readonly string[] } {
  const active = turn?.activeWorkers.get(input.workerId);
  if (turn === undefined || active === undefined || turn.settled || turn.scope.signal.aborted) {
    return { accepted: false, deltaFactIds: [] };
  }
  const atMs = input.atMs ?? now();
  turn.mindState = input.mindState;
  turn.activeWorkers.delete(input.workerId);
  void active.request.scope.dispose("worker completed");
  const deltaFactIds = commitTurnFacts(turn, input.facts ?? []);
  if (active.request.kind === "memory_recall") {
    completeRecallHopTrace(turn, input.workerId, atMs, deltaFactIds);
    // STEP_CLUE 永不进入这里；空 DONE 且无其它活跃 worker 才熔断。
    if (deltaFactIds.length === 0 && turn.activeWorkers.size === 0) turn.recallExhausted = true;
  }
  queueReentry(turn, {
    type: "WORKER_DONE",
    workerId: input.workerId,
    kind: active.request.kind,
    deltaFactIds,
    atMs,
  });
  return { accepted: true, deltaFactIds };
}

export function failTurnWorker(
  turn: TurnRuntime | undefined,
  workerId: string,
  mindState: MindState,
  reason: string,
  atMs: number,
  queueReentry: (turn: TurnRuntime, event: TurnReentryEvent) => void,
): boolean {
  const active = turn?.activeWorkers.get(workerId);
  if (turn === undefined || active === undefined || turn.settled || turn.scope.signal.aborted) {
    return false;
  }
  turn.mindState = mindState;
  turn.activeWorkers.delete(workerId);
  void active.request.scope.dispose("worker failed");
  queueReentry(turn, {
    type: "WORKER_FAILED",
    workerId,
    kind: active.request.kind,
    reason,
    atMs,
  });
  return true;
}

export interface SpeechCompletionInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly speechId?: string;
  readonly kind: "ack" | "utter";
  readonly text: string;
  readonly spokenMindVersion: number;
  readonly wasInterrupted: boolean;
  readonly atMs?: number;
}

interface SpeechLifecycleHandlers {
  readonly requestDecision: (turn: TurnRuntime, event: TurnReentryEvent) => void;
  readonly settleIfQuiescent: (turn: TurnRuntime) => void;
  readonly settle: (turn: TurnRuntime, reason: TurnSettledReason) => void;
  readonly scheduleStallPulse: (turn: TurnRuntime) => void;
}

/** 发言完成只在渠道实际文本落账后调用；ACK 不覆盖未发言事实版本。 */
export function finishTurnSpeech(
  turn: TurnRuntime | undefined,
  input: SpeechCompletionInput,
  now: () => number,
  handlers: SpeechLifecycleHandlers,
): boolean {
  const active = turn?.activeSpeech;
  if (turn === undefined || active === undefined || turn.settled) return false;
  if (input.speechId !== undefined && input.speechId !== active.speechId) return false;
  const atMs = input.atMs ?? now();
  turn.speechInFlight = false;
  turn.activeSpeech = undefined;
  turn.lastSpeechAtMs = atMs;
  void active.scope.dispose("speech finished");
  const kind = active.directive.kind;
  if (input.text.length > 0) {
    // 只追加渠道确认文本，绝不保存 Talker 未送达的 raw draft。
    const spoken = { kind, text: input.text, mindVersion: active.mindVersion } as const;
    const exists = turn.spokenInThisTurn.some(
      (item) =>
        item.kind === spoken.kind &&
        item.mindVersion === spoken.mindVersion &&
        item.text === spoken.text,
    );
    if (!exists) turn.spokenInThisTurn.push(spoken);
  }
  if (kind === "UTTER") {
    turn.lastSpokenMindVersion = Math.max(turn.lastSpokenMindVersion, input.spokenMindVersion);
  }
  turn.stallPulseEmitted = false;
  turn.stallTimerCancel?.();
  turn.stallTimerCancel = undefined;

  if (turn.retireReason !== undefined) {
    // 已收到退休回合的真实对账，按原抢占原因只 finalize 一次，绝不重入新策略。
    handlers.settle(turn, turn.retireReason);
    return true;
  }
  if (input.wasInterrupted) {
    handlers.settle(turn, "INTERRUPTED");
    return true;
  }
  const dirty = turn.mindVersion > turn.lastSpokenMindVersion;
  if (turn.pendingEvents.length > 0 || dirty) {
    const event = takePendingTurnEvent(turn, {
      type: "SPEECH_FINISHED",
      spokenMindVersion: input.spokenMindVersion,
      atMs,
    });
    handlers.requestDecision(turn, event);
    return true;
  }
  handlers.settleIfQuiescent(turn);
  if (!turn.settled) handlers.scheduleStallPulse(turn);
  return true;
}

export function publishTurnPresence(
  turn: TurnRuntime,
  onPresence: TurnCoordinatorPorts["onPresence"],
  forced?: "idle",
  onError?: (error: unknown) => void,
): void {
  const state =
    forced ??
    ([...turn.activeWorkers.values()].some((worker) => worker.request.kind === "memory_recall")
      ? "recalling"
      : turn.activeWorkers.size > 0
        ? "working"
        : "idle");
  if (turn.presence === state) return;
  turn.presence = state;
  try {
    onPresence({ sessionId: turn.sessionId, turnId: turn.turnId, state });
  } catch (error) {
    try {
      onError?.(error);
    } catch {
      // 观测回调不能破坏状态迁移。
    }
  }
}
