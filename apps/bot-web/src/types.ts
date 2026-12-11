/**
 * 与 bot-web-server 的 SSE/REST 契约镜像。刻意不 import @chorus-bot/contracts
 * 的构建产物，让前端独立于 monorepo 编译顺序；字段变更以服务端为准。
 */

export type Posture = "DIRECT" | "HOLD" | "BRIDGE";
export type LatencyTier = "FAST" | "MEDIUM" | "LONG";
export type SparkUrgency = "OPPORTUNISTIC" | "IDLE_PUSH" | "INTERRUPT";

export interface SessionInfo {
  sessionId: string;
  createdAt: string;
  lastActivity: number;
}

export interface InflightActionRef {
  actionId: string;
  capId: string;
  intent: string;
  etaTier: LatencyTier;
}

export interface StanceFrame {
  turnId: string;
  stateVersion: number;
  posture: Posture;
  holdTimeoutMs: number;
  interruptCurrentSpeech: boolean;
  inflightActions: readonly InflightActionRef[];
  missingCapabilities: readonly string[];
  forbidClaimingIncapacity: boolean;
  forbidGuessingFacts: boolean;
  suggestedAngle?: string;
}

export interface SparkItem {
  sparkId: string;
  capId: string;
  summary: string;
  urgency: SparkUrgency;
  artifactUrl?: string;
  createdAt: string;
}

export interface MindState {
  sessionId: string;
  stateVersion: number;
  updatedAt: string;
  emotionalState: Record<string, unknown>;
  recalledMemories: readonly string[];
  verifiedFacts: readonly string[];
  pendingSparks: readonly SparkItem[];
  passthroughSlots: Record<string, string>;
}

interface BaseDomainEvent {
  seqId?: number;
  eventId: string;
  sessionId: string;
  timestamp: string;
}

export type DomainEvent =
  | (BaseDomainEvent & { type: "USER_SPOKE"; turnId: string; text: string; modality: "text" | "voice" })
  | (BaseDomainEvent & {
      type: "BOT_SPOKE";
      turnId: string;
      actualSpokenText: string;
      wasInterrupted: boolean;
      consumedSparkIds: readonly string[];
    })
  | (BaseDomainEvent & {
      type: "STANCE_ISSUED";
      turnId: string;
      posture: Posture;
      interruptCurrentSpeech: boolean;
      spawnedActionIds: readonly string[];
      cancelledActionIds: readonly string[];
    })
  | (BaseDomainEvent & {
      type: "WORKER_UPDATE";
      actionId: string;
      capId: string;
      status: "STEP_CLUE" | "DONE" | "FAILED" | "CANCELLED";
      summary: string;
      errorCode?: string;
    })
  | (BaseDomainEvent & { type: "PROACTIVE_TRIGGER"; source: string; payload: Record<string, unknown> });

export interface ActiveActionRef {
  actionId: string;
  capId: string;
}

export interface CapabilityInfo {
  capId: string;
  domain: string;
  summaryForRouter: string;
  latencyTier: LatencyTier;
  defaultPosture: Posture;
  transportType: string;
  cancellable: boolean;
  timeoutMs: number;
}

export interface TurnTelemetry {
  sessionId: string;
  turnId: string;
  step0Ms: number | null;
  prefetchMs: number | null;
  prefetchBudgetMs: number;
  prefetchTimedOut: boolean;
  holdWaitMs: number;
  ttftMs: number | null;
  talkerDispatchMs: number | null;
  step0Attempts: number;
  step0FallbackUsed: boolean;
}

/** /api/health 中单个档位最终生效的路由；只含环境变量名，不含密钥。 */
export interface LlmProfileInfo {
  profile: string;
  provider: string;
  model: string;
  apiKeyEnv: string;
  baseUrlEnv?: string;
  baseUrl: string;
}

/**
 * 单轮失败原因（来自 SSE turn.error）。
 * step0：快核降级为确定性 DIRECT，本轮仍会回复；speech：Talker/渠道失败，本轮无回复。
 */
export interface TurnError {
  sessionId: string;
  turnId: string;
  stage: "step0" | "speech";
  message: string;
  detail?: string;
  utteranceId?: string;
}

export type ServerEvent =
  | { type: "speech.chunk"; sessionId: string; turnId: string; utteranceId: string; deltaText: string; isFinal: boolean }
  | { type: "utterance.begin"; sessionId: string; turnId: string; utteranceId: string }
  | {
      type: "utterance.finish" | "utterance.abort";
      sessionId: string;
      reason?: string;
      result: { utteranceId: string; turnId: string; actualSpokenText: string; wasInterrupted: boolean };
    }
  | { type: "turn.telemetry"; telemetry: TurnTelemetry }
  | {
      type: "turn.error";
      sessionId: string;
      turnId: string;
      stage: "step0" | "speech";
      message: string;
      detail?: string;
      utteranceId?: string;
    }
  | { type: "stance"; sessionId: string; stance: StanceFrame }
  | { type: "mindstate"; sessionId: string; mindState: MindState; triggerReason?: string }
  | { type: "workers"; sessionId: string; workers: readonly ActiveActionRef[] }
  | { type: "event.appended"; sessionId: string; event: DomainEvent };

export interface ChatMessage {
  id: string;
  role: "user" | "bot";
  text: string;
  streaming: boolean;
  /** 消息到达时间（epoch ms），用于气泡时间戳。 */
  at?: number;
  turnId?: string;
  utteranceId?: string;
  wasInterrupted?: boolean;
}
