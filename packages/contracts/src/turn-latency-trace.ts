import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";

export interface ExtensionCallLatency {
  readonly extensionId: string;
  readonly method: string;
  readonly durationMs: number;
  readonly ok: boolean;
  readonly fallbackUsed: boolean;
  readonly buildRef?: string;
  readonly error?: string;
}

export interface TurnReentryLatency {
  readonly index: number;
  readonly eventType: string;
  readonly startedAt: number;
  endedAt?: number;
  decisionDurationMs?: number;
  fallbackUsed?: boolean;
  speechKind?: string;
  workKinds?: readonly string[];
  rationale?: string;
}

export interface RecallHopLatency {
  readonly hop: number;
  readonly workerId: string;
  readonly queries: readonly string[];
  readonly startedAt: number;
  endedAt?: number;
  durationMs?: number;
  deltaFactIds?: readonly string[];
  hitNodeIds?: readonly string[];
}

/** 单次 turn 的可就地更新时延轨迹；时间戳均来自同一单调时钟。 */
export interface TurnLatencyTrace {
  sessionId: string;
  turnId: string;
  /** 跨进程 IPC 链路追踪标识；缺省回退至 turnId。 */
  traceId?: string;
  tIngress: number;
  step0Attempts: number;
  step0FallbackUsed: boolean;
  decisionAttempts: number;
  decisionFallbackUsed: boolean;
  decisionFallbackCount: number;
  reentries: TurnReentryLatency[];
  recallHops: RecallHopLatency[];
  extensionCalls?: ExtensionCallLatency[];
  tSettled?: number;
  settledReason?: string;
  holdWaitMs: number;
  droppedReasoningChars: number;
  outputGuardBufferedChars: number;
  tStep0Start?: number;
  tStep0End?: number;
  tTalkerDispatch?: number;
  tLlmFirstRawSse?: number;
  tLlmFirstContent?: number;
  tGatewayFirstChunk?: number;
}

const storage = new AsyncLocalStorage<TurnLatencyTrace>();

export function createTurnLatencyTrace(sessionId: string, turnId: string): TurnLatencyTrace {
  return {
    sessionId,
    turnId,
    traceId: turnId,
    tIngress: performance.now(),
    step0Attempts: 0,
    step0FallbackUsed: false,
    decisionAttempts: 0,
    decisionFallbackUsed: false,
    decisionFallbackCount: 0,
    reentries: [],
    recallHops: [],
    extensionCalls: [],
    holdWaitMs: 0,
    droppedReasoningChars: 0,
    outputGuardBufferedChars: 0,
  };
}

export function runWithTurnTrace<T>(trace: TurnLatencyTrace, fn: () => T): T {
  return storage.run(trace, fn);
}

export function getCurrentTurnTrace(): TurnLatencyTrace | undefined {
  return storage.getStore();
}
