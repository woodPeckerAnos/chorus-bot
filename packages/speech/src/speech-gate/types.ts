import type {
  ChannelGateway,
  DisposeReport,
  EffectScope,
  FailureTaxonomy,
  MessageVisibility,
  MindState,
  SpeechDirective,
  StanceFrame,
  TurnContextSnapshot,
  TurnLatencyTrace,
  TurnSpeechRequest,
  VerifiedFactSnapshot,
} from "@chorus-bot/contracts";

/** 表达层使用的精简对话轮次，不依赖 kernel 的消息类型。 */
export interface SpeechConversationTurn {
  readonly role: "user" | "assistant";
  readonly text: string;
}

/**
 * 独立 Talker 单次发言的动态推理模式（与主循环 `chorus speak --think off|on` 对齐）。
 * - `"off"`：强制关闭本次 Talker 推理（`disableReasoning: true`），秒出首字并稳定命中无思考缓存桶；
 * - `"on"`：显式开启本次 Talker 推理（`disableReasoning: false`），保留复杂长回复表达质量。
 */
export type TalkerThinkMode = "off" | "on";

/**
 * 由常驻控制面（`FreehandExecutiveLoop`）通过 `chorus speak` 发给独立 Talker 的结构化发言指令。
 * 与大脑物理分离：Talker 仅消费此发言意图、已核实事实与语气提示，绝不接触主循环内部 bash 日志。
 */
export interface ExecutiveTalkerDirective {
  readonly intent: string;
  readonly facts: readonly string[];
  readonly tone?: string;
  readonly replyTo?: string;
  /** 本次 Talker 发言的推理模式；缺省时由队列与 Talker 严格按 `"off"` 处理。 */
  readonly think?: TalkerThinkMode;
}

export interface TalkerRequest {
  readonly userText?: string;
  readonly stance: StanceFrame;
  readonly mindState: MindState;
  readonly recentTurns: readonly SpeechConversationTurn[];
  readonly signal: AbortSignal;
  readonly speechDirective?: Extract<SpeechDirective, { kind: "ACK" | "UTTER" }>;
  /** 来自 Freehand 主循环 `chorus speak` 的解耦发言指令；存在时优先于旧版 StanceFrame/ACK 协议。 */
  readonly executiveDirective?: ExecutiveTalkerDirective;
  /**
   * 单次调用粒度的动态推理开关（优先于构造期默认 `disableReasoning`）：
   * `"off"` -> `disableReasoning: true`，`"on"` -> `disableReasoning: false`。
   */
  readonly think?: TalkerThinkMode;
  readonly verifiedFacts?: readonly VerifiedFactSnapshot[];
  readonly turnContext?: TurnContextSnapshot;
  readonly mindVersion?: number;
}

/** 只负责生成候选文本；交付、槽位水合与安全检查均不属于 Talker。 */
export type TalkerStreamEvent =
  | { readonly type: "thought"; readonly text: string }
  | { readonly type: "speech"; readonly text: string };

export interface Talker {
  streamReply(request: TalkerRequest): AsyncIterable<string>;
  /** 可选分轨事件流：thought 片段严禁经过 OutputGuard，仅 speech 片段受守卫保护。 */
  streamReplyEvents?(request: TalkerRequest): AsyncIterable<TalkerStreamEvent>;
}

export interface OutputGuardRequest {
  readonly rawText: string;
  readonly stance: StanceFrame;
  readonly mindState: MindState;
}

export interface OutputGuardResult {
  readonly ok: boolean;
  readonly text: string;
  readonly violationReason?: string;
}

/** 确定性地检查候选文本，并把 passthroughSlots 水合到模板中。 */
export interface OutputGuard {
  validateAndHydrate(request: OutputGuardRequest): OutputGuardResult;
}

export interface StanceFrameInput {
  readonly sessionId: string;
  readonly userText?: string;
  readonly stance: StanceFrame;
  readonly mindState: MindState;
}

export type SpeechUpdateTrigger = "WORKER_DONE" | "WORKER_CLUE" | "SPARK_ADDED" | "PROACTIVE";

export interface MindStateUpdatedInput {
  readonly sessionId: string;
  readonly mindState: MindState;
  readonly triggerReason: SpeechUpdateTrigger;
  readonly completedActionId?: string;
}

/** 表达门控的调用边界。所有方法均按 session 串行协调，但流式生成在协调队列外执行。 */
export interface SpeechGate {
  onStanceFrame(input: StanceFrameInput): Promise<void>;
  onMindStateUpdated(input: MindStateUpdatedInput): Promise<void>;
  /**
   * 用户打断。actualSpokenText 是渠道实际已经播出的文本（语音端截断对账）；
   * 传入时优先于服务端已推送缓冲，未传时回退到服务端缓冲。
   */
  onUserBargeIn(sessionId: string, actualSpokenText?: string): Promise<void>;
  onIdleTick(sessionId: string, idleMs: number, mindState: MindState): Promise<void>;
  dispose(): Promise<void>;
}

export interface BotSpokeDelivery {
  readonly sessionId: string;
  readonly turnId: string;
  /** 对应单条气泡的唯一发声 ID；持久化写入 BOT_SPOKE 供刷新页面后按气泡隔离还原。 */
  readonly utteranceId?: string;
  readonly actualSpokenText: string;
  readonly wasInterrupted: boolean;
  readonly consumedSparkIds: readonly string[];
  readonly speechKind?: "ack" | "utter";
  readonly mindVersion?: number;
  readonly speechId?: string;
  /** 若本轮在生成中途被安全策略掐断，携带隔离标记避免污染后续模型上下文。 */
  readonly visibility?: MessageVisibility;
  readonly quarantineReason?: string;
}

/** 表达链路统一失败通知（供内核执行毒丸隔离并发布 failure_notice）。 */
export interface SpeechTurnFailure {
  readonly sessionId: string;
  readonly turnId: string;
  readonly utteranceId?: string;
  readonly code: FailureTaxonomy;
  readonly retryable: boolean;
  readonly userHint: string;
  /** 是否在流式中途掐断并丢弃了半截草稿。 */
  readonly partialDiscarded: boolean;
}

export type SpeechTurnFailureReporter = (failure: SpeechTurnFailure) => void | Promise<void>;

export type DeliverySink = (delivery: BotSpokeDelivery) => Promise<void>;

export type RecentTurnsProvider = (
  sessionId: string,
) => readonly SpeechConversationTurn[] | Promise<readonly SpeechConversationTurn[]>;

/** 可注入的 timer 边界，测试无需等待真实时间。 */
export interface SpeechScheduler {
  setTimeout(callback: () => void, timeoutMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** onError 的定位信息：让组合根能把失败投递到正确的会话与轮次，而不是只打日志。 */
export interface SpeechErrorContext {
  readonly sessionId: string;
  readonly turnId?: string;
  readonly utteranceId?: string;
}

export type SpeechErrorReporter = (error: unknown, context?: SpeechErrorContext) => void;

export interface DefaultSpeechGateOptions {
  readonly gateway: ChannelGateway;
  readonly talker: Talker;
  readonly onBotSpoke: DeliverySink;
  readonly recentTurns: RecentTurnsProvider;
  readonly outputGuard?: OutputGuard;
  readonly scheduler?: SpeechScheduler;
  readonly onError?: SpeechErrorReporter;
  /** 可选统一失败回调（INPUT_BLOCKED / OUTPUT_BLOCKED / UPSTREAM_TRANSIENT / TOOL_OR_SCHEMA_FAIL）。 */
  readonly onTurnFailure?: SpeechTurnFailureReporter;
  /**
   * 可选父域：传入时 gate 作为它的 `speech-gate` 子域，父域停机会触发同一套收尾；
   * 未传入时内部自建独立作用域，既有调用方无需改动。
   */
  readonly parentScope?: EffectScope;
}

export interface PendingHold {
  readonly id: number;
  readonly userText?: string;
  readonly consumedSparkIds: readonly string[];
  readonly trace?: TurnLatencyTrace;
  readonly scheduledAt: number;
}

export interface ActiveUtterance {
  readonly sessionId: string;
  readonly utteranceId: string;
  readonly turnId: string;
  readonly generation: number;
  readonly baseStateVersion: number;
  readonly stance: StanceFrame;
  readonly mindState: MindState;
  readonly userText?: string;
  readonly consumedSparkIds: readonly string[];
  /** 本轮资源的所有者：Talker 流与 HOLD 定时器都挂在它下面，销毁即一并中止。 */
  readonly turnScope: EffectScope;
  readonly directiveRequest?: TurnSpeechRequest;
  readonly done: Promise<void>;
  resolveDone: () => void;
  /** gateway.pushChunk 已成功接受的文本；渠道 abort/finish 失败时的最佳已知对账依据。 */
  pushedText: string;
  finalizing: boolean;
  interruptionRequested: boolean;
}

export interface SessionState {
  readonly sessionId: string;
  /** 会话子域 `speech:<sessionId>`；turn 作用域从它派生。 */
  readonly scope: EffectScope;
  queue: Promise<void>;
  generation: number;
  latestMindState: MindState | undefined;
  latestStance: StanceFrame | undefined;
  latestUserText: string | undefined;
  pendingHold: PendingHold | undefined;
  /** 当前 turn 作用域 `turn:<turnId>`；每个会话同一时刻最多一个。 */
  turnScope: EffectScope | undefined;
  /** 最近一次已发起、但调用方尚未 await 的 turn 销毁，用于取消路径统一收口。 */
  turnDisposal: Promise<DisposeReport> | undefined;
  active: ActiveUtterance | undefined;
  /** barge-in 时渠道回传的实际已播文本；只对当时活跃的 utterance 生效一次。 */
  bargeInOverride: { readonly utteranceId: string; readonly text: string } | undefined;
  readonly consumedSparkIds: Set<string>;
  readonly deliveredUtteranceIds: Set<string>;
}
