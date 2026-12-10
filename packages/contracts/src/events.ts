import type { Posture } from "./mind-state.js";

/**
 * 领域事件的公共元数据。
 * seqId 由事件日志在追加时分配；事件本身不承载可变的认知状态副本。
 */
export interface BaseDomainEvent {
  readonly seqId?: number;
  eventId: string;
  sessionId: string;
  timestamp: string;
}

export interface UserSpokeEvent extends BaseDomainEvent {
  type: "USER_SPOKE";
  turnId: string;
  text: string;
  modality: "text" | "voice";
}

export interface BotSpokeEvent extends BaseDomainEvent {
  type: "BOT_SPOKE";
  turnId: string;
  actualSpokenText: string;
  wasInterrupted: boolean;
  consumedSparkIds: readonly string[];
}

export interface StanceIssuedEvent extends BaseDomainEvent {
  type: "STANCE_ISSUED";
  turnId: string;
  posture: Posture;
  /** 前台发声打断信号；与 posture 正交，见 docs/PREEMPT_SEMANTICS.md。 */
  readonly interruptCurrentSpeech: boolean;
  spawnedActionIds: readonly string[];
  cancelledActionIds: readonly string[];
}

export interface WorkerUpdateEvent extends BaseDomainEvent {
  type: "WORKER_UPDATE";
  actionId: string;
  capId: string;
  status: "STEP_CLUE" | "DONE" | "FAILED" | "CANCELLED";
  summary: string;
  errorCode?: string;
}

export interface ProactiveTriggerEvent extends BaseDomainEvent {
  type: "PROACTIVE_TRIGGER";
  source: string;
  payload: Readonly<Record<string, unknown>>;
}

/** 可进入领域事件日志的五类事实记录。 */
export type DomainEvent =
  | UserSpokeEvent
  | BotSpokeEvent
  | StanceIssuedEvent
  | WorkerUpdateEvent
  | ProactiveTriggerEvent;
