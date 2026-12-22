import { createHash } from "node:crypto";
import type {
  EffectScope,
  GateDecision,
  MindState,
  SpokenInThisTurn,
  TurnContextSnapshot,
  TurnDecisionGate,
  TurnDecisionObservation,
  TurnPhysicalState,
  TurnReentryEvent,
  TurnSettledReason,
  TurnLatencyTrace,
  TurnSpeechRequest,
  TurnWorkerRequest,
  VerifiedFactSnapshot,
} from "@chorus-bot/contracts";

export const DEFAULT_MAX_REENTRIES = 6;
export const DEFAULT_MAX_RECALL_HOPS = 3;
export const DEFAULT_MAX_UTTERANCES = 2;
export const DEFAULT_MAX_ACKS = 1;
export const DEFAULT_STALL_PULSE_MS = 4_500;
export const DEFAULT_WORKER_HARD_TIMEOUT_MS = 15_000;
export const DEFAULT_TURN_WALL_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_TURN_FACTS = 20;
export const DEFAULT_RETIRE_GRACE_MS = 1_000;

export interface TurnCoordinatorLimits {
  readonly maxReentries?: number;
  readonly maxRecallHops?: number;
  readonly maxUtterances?: number;
  readonly maxAcks?: number;
  readonly stallPulseMs?: number;
  readonly workerHardTimeoutMs?: number;
  readonly turnWallTimeoutMs?: number;
  readonly maxTurnFacts?: number;
  readonly retireGraceMs?: number;
}

export interface TurnSpeechPort {
  start(request: TurnSpeechRequest): void;
  cancel(sessionId: string, turnId: string, reason: string): void | Promise<void>;
}

export interface TurnWorkerPort {
  start(request: TurnWorkerRequest): void;
  cancel(workerId: string, reason: string): void | Promise<void>;
}

export interface TurnSettlement {
  readonly sessionId: string;
  readonly turnId: string;
  readonly reason: TurnSettledReason;
  readonly mindState: MindState;
  readonly facts: readonly VerifiedFactSnapshot[];
  readonly spokenInThisTurn: TurnContextSnapshot["spokenInThisTurn"];
  readonly reentryCount: number;
  readonly recallHopCount: number;
  readonly utterCount: number;
  readonly mindVersion: number;
  readonly lastSpokenMindVersion: number;
  readonly trace: TurnLatencyTrace;
}

export interface TurnCoordinatorPorts {
  readonly gate: TurnDecisionGate;
  readonly speech: TurnSpeechPort;
  readonly workers: TurnWorkerPort;
  readonly memoryRecallAvailable: () => boolean;
  readonly allowedCapabilities: () => readonly string[];
  readonly onPresence: (input: {
    sessionId: string;
    turnId: string;
    state: "recalling" | "working" | "idle";
  }) => void;
  readonly onSettled: (settlement: TurnSettlement) => void;
  readonly onDecision?: (observation: TurnDecisionObservation) => void;
  readonly onWorkerTimeout?: (request: TurnWorkerRequest, reason: string) => void | Promise<void>;
  readonly onError?: (error: unknown) => void;
}

export interface ActiveWorker {
  readonly request: TurnWorkerRequest;
  readonly startedAtMs: number;
}

export interface ActiveSpeech {
  readonly speechId: string;
  readonly directive: Extract<GateDecision["speech"], { kind: "ACK" | "UTTER" }>;
  readonly mindVersion: number;
  readonly scope: EffectScope;
}

/** 内部可变状态只在本模块族内共享；对外仍只暴露只读快照与事件。 */
export interface TurnRuntime {
  readonly sessionId: string;
  readonly turnId: string;
  readonly startedAtMs: number;
  readonly userMessage: string;
  readonly recentHistory: TurnContextSnapshot["recentHistory"];
  readonly hasMediaInput: boolean;
  readonly ambientNotes: readonly string[];
  readonly scope: EffectScope;
  readonly trace: TurnLatencyTrace;
  readonly limits: Required<TurnCoordinatorLimits>;
  readonly facts: Map<string, VerifiedFactSnapshot>;
  readonly activeWorkers: Map<string, ActiveWorker>;
  readonly seenQueryHashes: Set<string>;
  readonly triedRecallQueries: string[];
  readonly spokenInThisTurn: SpokenInThisTurn[];
  mindState: MindState;
  mindVersion: number;
  lastSpokenMindVersion: number;
  phase: TurnPhysicalState;
  decidingInFlight: boolean;
  applyingDecision: boolean;
  decisionSequence: number;
  decisionScope: EffectScope | undefined;
  speechInFlight: boolean;
  activeSpeech: ActiveSpeech | undefined;
  pendingReentry: boolean;
  pendingEvents: TurnReentryEvent[];
  recallHopCount: number;
  recallExhausted: boolean;
  ackCount: number;
  utterCount: number;
  reentryCount: number;
  stallPulseEmitted: boolean;
  stallTimerCancel: (() => void) | undefined;
  lastSpeechAtMs: number | undefined;
  wallExpired: boolean;
  retireReason: TurnSettledReason | undefined;
  retireTimerCancel: (() => void) | undefined;
  settled: boolean;
  presence?: "recalling" | "working" | "idle";
  workerSequence: number;
}

export interface StartTurnInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly userText: string;
  readonly mindState: MindState;
  readonly recentHistory: TurnContextSnapshot["recentHistory"];
  readonly hasMediaInput?: boolean;
  readonly ambientNotes?: readonly string[];
}

export interface WorkerCompletionInput {
  readonly sessionId: string;
  readonly workerId: string;
  readonly mindState: MindState;
  readonly facts?: readonly Omit<VerifiedFactSnapshot, "mindVersion">[];
  readonly atMs?: number;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return value === undefined ? fallback : Math.max(0, Math.floor(value));
}

export function resolveTurnCoordinatorLimits(
  options: TurnCoordinatorLimits,
): Required<TurnCoordinatorLimits> {
  return {
    maxReentries: positiveInteger(options.maxReentries, DEFAULT_MAX_REENTRIES),
    maxRecallHops: positiveInteger(options.maxRecallHops, DEFAULT_MAX_RECALL_HOPS),
    maxUtterances: positiveInteger(options.maxUtterances, DEFAULT_MAX_UTTERANCES),
    maxAcks: positiveInteger(options.maxAcks, DEFAULT_MAX_ACKS),
    stallPulseMs: positiveInteger(options.stallPulseMs, DEFAULT_STALL_PULSE_MS),
    workerHardTimeoutMs: positiveInteger(
      options.workerHardTimeoutMs,
      DEFAULT_WORKER_HARD_TIMEOUT_MS,
    ),
    turnWallTimeoutMs: positiveInteger(options.turnWallTimeoutMs, DEFAULT_TURN_WALL_TIMEOUT_MS),
    maxTurnFacts: positiveInteger(options.maxTurnFacts, DEFAULT_MAX_TURN_FACTS),
    retireGraceMs: positiveInteger(options.retireGraceMs, DEFAULT_RETIRE_GRACE_MS),
  };
}

export function normalizeRecallQuery(query: string): string {
  return query.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

export function recallQueryHash(query: string): string {
  return createHash("sha256").update(normalizeRecallQuery(query)).digest("hex");
}

export function seedFactId(text: string): string {
  const memoryId = /(?:^|\[|\|)\s*factId=(memory:[^ |\]]+)/u.exec(text)?.[1];
  if (memoryId !== undefined) return memoryId;
  return `fact:${createHash("sha256").update(text).digest("hex").slice(0, 20)}`;
}

export function seedNodeId(text: string): string | undefined {
  return /(?:^|\[|\|)\s*node=([^ |\]]+)/u.exec(text)?.[1];
}

export function turnErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function queuePendingTurnEvent(turn: TurnRuntime, event: TurnReentryEvent): void {
  // 同一静默期重复的 STALL 可合并；worker 终态（尤其 FAILED）绝不合并或覆盖。
  if (event.type === "STALL_PULSE" && turn.pendingEvents.at(-1)?.type === "STALL_PULSE") return;
  turn.pendingEvents.push(event);
  turn.pendingReentry = true;
}

export function takePendingTurnEvent(
  turn: TurnRuntime,
  fallback: TurnReentryEvent,
): TurnReentryEvent {
  const next = turn.pendingEvents.shift() ?? fallback;
  turn.pendingReentry = turn.pendingEvents.length > 0;
  return next;
}
