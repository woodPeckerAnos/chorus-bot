import type { TurnSettledReason } from "@chorus-bot/contracts";
import { publishTurnPresence } from "./turn-lifecycle.js";
import type {
  TurnCoordinatorPorts,
  TurnRuntime,
  TurnSettlement,
} from "./turn-coordinator-types.js";

/** 直接中止每个操作子域，保证 signal 当前 tick 失效；EffectScope 后续幂等 LIFO 清理。 */
export function abortTurnOperations(turn: TurnRuntime, reason: TurnSettledReason): void {
  if (turn.decisionScope !== undefined) void turn.decisionScope.dispose(`turn ${reason}`);
  if (turn.activeSpeech !== undefined) void turn.activeSpeech.scope.dispose(`turn ${reason}`);
  for (const worker of turn.activeWorkers.values()) {
    void worker.request.scope.dispose(`turn ${reason}`);
  }
  void turn.scope.dispose(`turn ${reason}`);
}

/** 唯一 SETTLED 出口；调用方负责先从活跃/退休索引摘除，确保事件至多一次。 */
export function settleTurn(
  turn: TurnRuntime,
  reason: TurnSettledReason,
  ports: Pick<TurnCoordinatorPorts, "onPresence" | "onSettled" | "onError">,
  now: () => number,
): void {
  if (turn.settled) return;
  turn.settled = true;
  turn.phase = "SETTLED";
  turn.pendingReentry = false;
  turn.pendingEvents = [];
  turn.decidingInFlight = false;
  turn.speechInFlight = false;
  turn.stallTimerCancel?.();
  turn.stallTimerCancel = undefined;
  turn.retireTimerCancel?.();
  turn.retireTimerCancel = undefined;
  abortTurnOperations(turn, reason);
  publishTurnPresence(turn, ports.onPresence, "idle", ports.onError);
  turn.trace.tSettled = now();
  turn.trace.settledReason = reason;
  const settlement: TurnSettlement = {
    sessionId: turn.sessionId,
    turnId: turn.turnId,
    reason,
    mindState: turn.mindState,
    facts: [...turn.facts.values()],
    spokenInThisTurn: turn.spokenInThisTurn.map((item) => ({ ...item })),
    reentryCount: turn.reentryCount,
    recallHopCount: turn.recallHopCount,
    utterCount: turn.utterCount,
    mindVersion: turn.mindVersion,
    lastSpokenMindVersion: turn.lastSpokenMindVersion,
    trace: turn.trace,
  };
  try {
    ports.onSettled(settlement);
  } catch (error) {
    try {
      ports.onError?.(error);
    } catch {
      // 观测错误不影响物理资源已经完成的释放。
    }
  }
}
