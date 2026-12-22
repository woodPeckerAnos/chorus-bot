import type { FailureTaxonomy, InputEnvelope, MessageVisibility } from "./io-protocol.js";
import type { Posture } from "./mind-state.js";
import type { PresenceState, TurnSettledReason } from "./turn-protocol.js";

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
  /** 审计视图与模型输入视图隔离标记；缺省等价于 "normal"。 */
  readonly visibility?: MessageVisibility;
  /** 被隔离（quarantined）时的原因码或说明。 */
  readonly quarantineReason?: string;
  /** 可选标准化输入信封（含多模态、thread_log、ambient 等）。 */
  readonly inputEnvelope?: InputEnvelope;
}

export interface BotSpokeEvent extends BaseDomainEvent {
  type: "BOT_SPOKE";
  turnId: string;
  /**
   * 归属单条独立发声气泡的唯一 utteranceId。
   * 同一 turnId 可能产生多条气泡（例如派发安抚气泡 + 后台任务结果汇报气泡），
   * 固化该字段后，页面刷新与历史回放可严格按 utteranceId 隔离思考条与气泡状态；
   * 历史已落盘事件缺省时由消费方安全容忍。
   */
  readonly utteranceId?: string;
  actualSpokenText: string;
  wasInterrupted: boolean;
  consumedSparkIds: readonly string[];
  /**
   * 本轮消费掉的 Spark 所携带的产物地址（按消费顺序去重，只含安全白名单地址）。
   *
   * 固化在事件里，EventLog 因此自包含：页面刷新或服务重启后，历史气泡仍能
   * 渲染图片预览，而不必回查已被清空的 MindState.pendingSparks。
   * 可选：历史已落盘事件与既有夹具没有该字段，消费方必须容忍缺省。
   */
  readonly artifactUrls?: readonly string[];
  /** ACK 只是过渡体感，不进入长期记忆或稳定对话前缀；历史事件缺省按 utter 解读。 */
  readonly speechKind?: "ack" | "utter";
  /** 单次发言对应的逻辑回合事实版本，供在途重入对账。 */
  readonly mindVersion?: number;
  /** 审计视图与模型输入视图隔离标记；缺省等价于 "normal"。 */
  readonly visibility?: MessageVisibility;
  /** 被隔离（quarantined）时的原因码或说明。 */
  readonly quarantineReason?: string;
}

/** 等待期的零模型成本协议态；不参与 recentTurns 或长期记忆。 */
export interface PresenceUpdatedEvent extends BaseDomainEvent {
  type: "PRESENCE_UPDATED";
  turnId: string;
  state: PresenceState;
}

/** 逻辑回合的唯一终局标记；与单条 utterance 的 BOT_SPOKE 严格区分。 */
export interface TurnSettledEvent extends BaseDomainEvent {
  type: "TURN_SETTLED";
  turnId: string;
  reason: TurnSettledReason;
  mindVersion: number;
  lastSpokenMindVersion: number;
  reentryCount: number;
  recallHopCount: number;
  utterCount: number;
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

/** 统一失败通知事件（风控拦截、上游瞬态失败或工具/契约失败）。 */
export interface FailureNoticeEvent extends BaseDomainEvent {
  type: "FAILURE_NOTICE";
  turnId: string;
  code: FailureTaxonomy;
  retryable: boolean;
  userHint: string;
  readonly quarantinedNodeIds?: readonly string[];
}

/** 可进入领域事件日志的事实记录。 */
export type DomainEvent =
  | UserSpokeEvent
  | BotSpokeEvent
  | StanceIssuedEvent
  | WorkerUpdateEvent
  | ProactiveTriggerEvent
  | PresenceUpdatedEvent
  | TurnSettledEvent
  | FailureNoticeEvent;
