import { z } from "zod";
import type { EffectScope } from "./effect-scope.js";
import type { MindState } from "./mind-state.js";

/** 回合物理态只描述资源与在途工作，不承载“应该等待还是开口”的策略。 */
export type TurnPhysicalState = "IDLE" | "DECIDING" | "ACTIVE" | "SETTLED";
export type WorkerKind = "memory_recall" | "tool_worker";
export type PresenceState = "recalling" | "working" | "idle";
export type TurnSpeechKind = "ACK" | "UTTER";
export type TurnUtterMode = "initial" | "delta_update";

export type TurnReentryEvent =
  | { type: "USER_INPUT"; text: string; atMs: number }
  | {
      type: "WORKER_DONE";
      workerId: string;
      kind: WorkerKind;
      deltaFactIds: string[];
      atMs: number;
    }
  | {
      type: "WORKER_FAILED";
      workerId: string;
      kind: WorkerKind;
      reason: string;
      atMs: number;
    }
  | { type: "SPEECH_FINISHED"; spokenMindVersion: number; atMs: number }
  | { type: "STALL_PULSE"; atMs: number };

export interface TurnMeter {
  elapsedSinceUserMs: number;
  elapsedSinceLastSpeechMs: number | null;
  reentryCount: number;
  maxReentries: number;
  recallHopCount: number;
  maxRecallHops: number;
  ackCount: number;
  utterCount: number;
  maxUtterances: number;
  activeWorkers: ReadonlyArray<{
    workerId: string;
    kind: WorkerKind;
    querySummary: string;
    runningForMs: number;
  }>;
  mindVersion: number;
  lastSpokenMindVersion: number;
  unspokenFactIds: readonly string[];
  triedRecallQueries: readonly string[];
  recallExhausted: boolean;
}

export const SpeechDirectiveSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("SILENT") }),
  z.object({
    kind: z.literal("ACK"),
    maxChars: z.number().int().positive().max(200),
    focusHint: z.string().min(1).max(200),
  }),
  z.object({
    kind: z.literal("UTTER"),
    mode: z.enum(["initial", "delta_update"]),
    requiredFactIds: z.array(z.string().min(1)).max(20),
  }),
]);
export type SpeechDirective = z.infer<typeof SpeechDirectiveSchema>;

export const WorkDirectiveSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("MEMORY_RECALL"),
    queries: z.array(z.string().trim().min(1).max(500)).min(1).max(8),
  }),
  z.object({
    kind: z.literal("SPAWN_WORKER"),
    capability: z.string().min(1),
    input: z.record(z.string(), z.unknown()),
  }),
]);
export type WorkDirective = z.infer<typeof WorkDirectiveSchema>;

export const GateDecisionSchema = z.object({
  speech: SpeechDirectiveSchema,
  work: z.array(WorkDirectiveSchema).max(8),
  rationale: z.string().min(1).max(1000),
});
export type GateDecision = z.infer<typeof GateDecisionSchema>;

/** 每轮允许的事实 ID 与完整正文；该台账与跨轮 MindState 保留窗口解耦。 */
export interface VerifiedFactSnapshot {
  readonly factId: string;
  readonly text: string;
  readonly workerId: string;
  readonly kind: WorkerKind;
  readonly nodeId?: string;
  readonly createdAt?: string;
  readonly mindVersion: number;
}

export interface SpokenInThisTurn {
  readonly kind: TurnSpeechKind;
  readonly text: string;
  readonly mindVersion: number;
}

export interface TurnContextSnapshot {
  readonly userMessage: string;
  readonly recentHistory: readonly { readonly role: "user" | "assistant"; readonly text: string }[];
  readonly spokenInThisTurn: readonly SpokenInThisTurn[];
  /** 本轮输入是否包含显式媒体部件（image / audio / video），用于防止纯媒体消息静默结束回合。 */
  readonly hasMediaInput?: boolean;
  /** 低权重、非指令权威的只读环境参考注脚（如位置标签与精度），仅在地点/天气/周边/路线等场景按需选用。 */
  readonly ambientNotes?: readonly string[];
}

export interface TurnConstraints {
  readonly allowedWorkKinds: readonly WorkDirective["kind"][];
  readonly allowedCapabilities: readonly string[];
}

export interface TurnDecisionInput {
  readonly event: TurnReentryEvent;
  readonly turnContext: TurnContextSnapshot;
  readonly mindState: { readonly verifiedFacts: readonly VerifiedFactSnapshot[] };
  readonly meter: TurnMeter;
  readonly constraints: TurnConstraints;
  readonly signal: AbortSignal;
}

/** 无状态策略边界；实现不得持有某个 session/turn 的可变协调状态。 */
export interface TurnDecisionGate {
  decide(input: TurnDecisionInput): Promise<GateDecision>;
}

export interface TurnCoordinatorState {
  turnId: string;
  startedAtMs: number;
  mindVersion: number;
  lastSpokenMindVersion: number;
  decidingInFlight: boolean;
  speechInFlight: boolean;
  pendingReentry: boolean;
  seenQueryHashes: Set<string>;
  recallExhausted: boolean;
  stallPulseEmitted: boolean;
  spokenInThisTurn: SpokenInThisTurn[];
  scope: EffectScope;
}

export interface TurnSpeechRequest {
  readonly sessionId: string;
  readonly turnId: string;
  readonly speechId: string;
  readonly directive: Extract<SpeechDirective, { kind: "ACK" | "UTTER" }>;
  readonly mindState: MindState;
  readonly verifiedFacts: readonly VerifiedFactSnapshot[];
  readonly turnContext: TurnContextSnapshot;
  readonly mindVersion: number;
  readonly scope: EffectScope;
}

export interface TurnWorkerRequest {
  readonly sessionId: string;
  readonly turnId: string;
  readonly workerId: string;
  readonly kind: WorkerKind;
  readonly querySummary: string;
  readonly scope: EffectScope;
  readonly directive: WorkDirective;
}

export type TurnSettledReason =
  "COMPLETED" | "SUPERSEDED" | "INTERRUPTED" | "SHUTDOWN" | "QUOTA_EXHAUSTED" | "WALL_TIMEOUT";

export interface TurnDecisionObservation {
  readonly sessionId: string;
  readonly turnId: string;
  readonly atMs: number;
  readonly event: TurnReentryEvent;
  readonly meter: TurnMeter;
  readonly constraints: TurnConstraints;
  readonly decision: GateDecision;
  readonly durationMs: number;
  readonly fallbackUsed: boolean;
}
