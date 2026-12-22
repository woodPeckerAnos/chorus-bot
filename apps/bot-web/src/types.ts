/**
 * 与 bot-web-server 的 SSE/REST 契约镜像。刻意不 import @chorus-bot/contracts
 * 的构建产物，让前端独立于 monorepo 编译顺序；字段变更以服务端为准。
 */

export type Posture = "DIRECT" | "HOLD" | "BRIDGE";
export type LatencyTier = "FAST" | "MEDIUM" | "LONG";
export type SparkUrgency = "OPPORTUNISTIC" | "IDLE_PUSH" | "INTERRUPT";
export type MessageVisibility = "normal" | "quarantined";
export type FailureTaxonomy =
  "INPUT_BLOCKED" | "OUTPUT_BLOCKED" | "UPSTREAM_TRANSIENT" | "TOOL_OR_SCHEMA_FAIL";
export type CircuitBreakerState = "CLOSED" | "OPEN" | "HALF_OPEN" | "ROLLBACK";
export type MediaKind = "image" | "video" | "audio";
export type LocationPrecision = "city" | "poi";

export interface TextInputPart {
  type: "text";
  content: string;
}

export interface MediaInputPart {
  type: "media";
  kind: MediaKind;
  assetId: string;
  mimeType?: string;
  durationMs?: number;
  fastSummary?: string;
}

export interface ThreadLogMessage {
  sender: string;
  ts: string | number;
  text: string;
}

export interface ThreadLogInputPart {
  type: "thread_log";
  title?: string;
  messages: readonly ThreadLogMessage[];
}

export type InputPart = TextInputPart | MediaInputPart | ThreadLogInputPart;

export interface AmbientLocation {
  label: string;
  coords?: readonly [number, number];
  precision: LocationPrecision;
}

export interface InputAmbient {
  location?: AmbientLocation;
  clientSurface: string;
  quotedTurnId?: string;
}

export interface InputEnvelope {
  turnId: string;
  sessionId: string;
  idempotencyKey: string;
  parts: readonly InputPart[];
  ambient?: InputAmbient;
}

export interface CharacterCardMetadata {
  name: string;
  spec: "chara_card_v2" | "chara_card_v3" | "legacy_yaml";
  specVersion: string;
  sourceFormat: "json" | "png" | "yaml";
  description: string;
  tags: readonly string[];
  creator: string;
  hasLorebook: boolean;
  lorebookEntryCount: number;
  hasPostHistoryInstructions: boolean;
}

export interface ManagedCharacterCardItem {
  id: string;
  filename: string;
  source: "builtin" | "uploaded";
  active: boolean;
  metadata: CharacterCardMetadata;
}

export interface CharacterCardListResponse {
  activeCardId: string | null;
  activeCard: ManagedCharacterCardItem | null;
  cards: readonly ManagedCharacterCardItem[];
}

export interface SendMessageOptions {
  readonly parts?: readonly InputPart[];
  readonly ambient?: InputAmbient;
  readonly idempotencyKey?: string;
  readonly turnId?: string;
  readonly coalesceMsOverride?: number;
  /** 供前端乐观渲染消息情景徽章的完整信封快照。 */
  readonly envelopePreview?: InputEnvelope;
}

export interface FailureNotice {
  code: FailureTaxonomy;
  turnId: string;
  retryable: boolean;
  userHint: string;
  quarantinedNodeIds?: readonly string[];
}

export interface InteractionOption {
  id: string;
  label: string;
  description?: string;
}

export interface InteractionRequestedPayload {
  interactionId: string;
  kind: "confirm" | "select" | "form";
  title: string;
  prompt: string;
  options?: readonly InteractionOption[];
  schema?: Record<string, unknown>;
  expiresAt: number;
}

export interface PendingInteractionRecord {
  interactionId: string;
  sessionId: string;
  turnId: string;
  status: "pending" | "resolved" | "expired" | "cancelled";
  payload: InteractionRequestedPayload;
  resolution?: unknown;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface ExtensionRuntimeSnapshot {
  extensionId: string;
  buildRef: string;
  lastKnownGoodRef?: string;
  bannedBuildRefs: readonly string[];
  state: CircuitBreakerState;
  /** 子进程实时存活布尔态；意外退出后立即置 false。 */
  alive: boolean;
  pid: number | null;
  rssBytes: number;
  pendingCount: number;
  failureCount: number;
  totalCalls: number;
  /** 生命周期累计调用次数（不随 60s 滑动窗归零）。 */
  lifetimeCalls: number;
  /** 最近一次调用耗时（毫秒）。 */
  lastLatencyMs: number | null;
  /** 意外退出累计次数。 */
  crashCount: number;
  /** 自愈重建累计次数。 */
  restartCount: number;
  failureRate: number;
  consecutiveFailures: number;
  consecutiveTimeouts: number;
  inCanary: boolean;
  canaryStartedAt?: number;
  openUntil?: number;
  lastError?: string;
  hooks: readonly string[];
}

export interface ConsumerCursorDiagnostic {
  consumerId: string;
  lastAckedSeq: number;
  latestSeq: number;
  unackedCount: number;
  lagging: boolean;
  updatedAt: number;
}

export interface ExtensionFaultSnapshot {
  snapshotId: string;
  extensionId: string;
  buildRef: string;
  rollbackToRef?: string;
  reason: string;
  circuitState: CircuitBreakerState;
  failedAt: string;
  inputSummary: string;
  stderrTail: readonly string[];
  failureCount: number;
  failureRate: number;
}

export interface ExtensionCallLatency {
  extensionId: string;
  method: string;
  durationMs: number;
  ok: boolean;
  fallbackUsed: boolean;
  buildRef?: string;
  error?: string;
}

export interface StyleTelemetrySnapshot {
  sessionId: string;
  turnId: string;
  activeCardId: string | null;
  activeCardName?: string;
  activeCardFilename?: string;
  matchedLorebookEntries: readonly string[];
  updatedAt: string;
}

export interface ExtensionsDebugSnapshot {
  extensions: readonly ExtensionRuntimeSnapshot[];
  cursors: readonly ConsumerCursorDiagnostic[];
  faultSnapshots: readonly ExtensionFaultSnapshot[];
  lastStyleTelemetry?: StyleTelemetrySnapshot | null;
}

export interface SessionInfo {
  sessionId: string;
  createdAt: string;
  lastActivity: number;
  /** 最近活跃时间（ISO）；服务端按它倒序返回会话列表。 */
  updatedAt: string;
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

export interface PriorityDirective {
  ruleId: string;
  ruleText: string;
  source: "USER_EXPLICIT" | "SYSTEM";
  createdAt: string;
}

export interface PragmaticTelemetryItem {
  cueKey: string;
  mentionsInLast3h: number;
  botMentionsInLast3h: number;
  mentionsInLast7d: number;
  lastMentionedAt?: string;
  lastInitiatedBy?: "user" | "bot";
}

export interface WorkingCanvasProjection {
  canvasVersion: number;
  sha256Hash: string;
  contentMarkdown: string;
  charCount: number;
  hardLimitChars: number;
  referencedNodeIds: readonly string[];
  updatedAt: string;
}

export interface MindState {
  sessionId: string;
  stateVersion: number;
  updatedAt: string;
  emotionalState: Record<string, unknown>;
  recalledMemories: readonly string[];
  priorityDirectives?: readonly PriorityDirective[];
  workingCanvas?: WorkingCanvasProjection;
  pragmaticTelemetry?: readonly PragmaticTelemetryItem[];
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
  | (BaseDomainEvent & {
      type: "USER_SPOKE";
      turnId: string;
      text: string;
      modality: "text" | "voice";
      visibility?: MessageVisibility;
      quarantineReason?: string;
      inputEnvelope?: InputEnvelope;
    })
  | (BaseDomainEvent & {
      type: "BOT_SPOKE";
      turnId: string;
      /** 归属单条独立气泡的唯一发声 ID；历史已落盘事件缺省时安全容忍。 */
      utteranceId?: string;
      actualSpokenText: string;
      wasInterrupted: boolean;
      consumedSparkIds: readonly string[];
      /**
       * 内核在消费 Spark 之前固化的产物地址（按消费顺序去重，只含安全白名单地址）。
       * 可选：历史已落盘事件与旧夹具没有该字段，缺省时回退到 consumedSparkIds 推导。
       */
      artifactUrls?: readonly string[];
      speechKind?: "ack" | "utter";
      mindVersion?: number;
      visibility?: MessageVisibility;
      quarantineReason?: string;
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
  | (BaseDomainEvent & {
      type: "PROACTIVE_TRIGGER";
      source: string;
      payload: Record<string, unknown>;
    })
  | (BaseDomainEvent & {
      type: "PRESENCE_UPDATED";
      turnId: string;
      state: "recalling" | "working" | "idle";
    })
  | (BaseDomainEvent & {
      type: "TURN_SETTLED";
      turnId: string;
      reason:
        | "COMPLETED"
        | "SUPERSEDED"
        | "INTERRUPTED"
        | "SHUTDOWN"
        | "QUOTA_EXHAUSTED"
        | "WALL_TIMEOUT";
      mindVersion: number;
      lastSpokenMindVersion: number;
      reentryCount: number;
      recallHopCount: number;
      utterCount: number;
    })
  | (BaseDomainEvent & {
      type: "FAILURE_NOTICE";
      turnId: string;
      code: FailureTaxonomy;
      retryable: boolean;
      userHint: string;
      quarantinedNodeIds?: readonly string[];
    });

export interface ActiveActionRef {
  actionId: string;
  capId: string;
}

export type ExecutiveLoopStatus = "SLEEP" | "ACTIVE";

export type ExecutiveLoopPhase =
  | "waking"
  | "thinking"
  | "memory_search"
  | "dispatching_job"
  | "running_command"
  | "speaking"
  | "interacting"
  | "epoch_flipping"
  | "sleeping"
  | "error";

export interface ExecutiveLoopProgressEvent {
  readonly sessionId: string;
  readonly turnId?: string;
  readonly status: ExecutiveLoopStatus;
  readonly phase: ExecutiveLoopPhase;
  readonly label: string;
  readonly detail?: string;
  readonly step: number;
  readonly maxStepsPerWake: number;
  readonly epochIndex: number;
  readonly contextTokensEst?: number;
  readonly cacheHitRate?: number;
  readonly activeJobsCount: number;
  readonly jobId?: string;
  readonly capability?: string;
  readonly timestamp: string;
}

export interface ExecutiveLoopStateSnapshot {
  readonly sessionId: string;
  readonly status: ExecutiveLoopStatus;
  readonly phase: ExecutiveLoopPhase;
  readonly phaseLabel: string;
  readonly epochIndex: number;
  readonly totalSteps: number;
  readonly stepsInCurrentWake: number;
  readonly maxStepsPerWake: number;
  readonly lastContextTokens: number;
  readonly totalInputTokens: number;
  readonly totalCachedTokens: number;
  readonly totalOutputTokens: number;
  readonly cacheHitRate: number | null;
  readonly activeJobsCount: number;
  readonly inboxDepth: number;
  readonly updatedAt: string;
}

export type BackgroundJobStatus = "running" | "finished" | "failed" | "timeout" | "cancelled";

export interface BackgroundJobSnapshot {
  readonly jobId: string;
  readonly sessionId: string;
  readonly capability: string;
  readonly commandSummary: string;
  readonly status: BackgroundJobStatus;
  readonly startedAt: string;
  readonly settledAt?: string;
  readonly elapsedMs: number;
  readonly timeoutMs: number;
  readonly exitCode?: number;
  readonly error?: string;
  readonly fullOutputPath?: string;
}

export type CapabilityHealthState = "HEALTHY" | "DEGRADED" | "DISABLED";

/**
 * 单项能力的探活快照。外部 MCP 是 fail-soft 的：缺密钥、超时或不可达只把能力
 * 标为 DEGRADED，不阻断进程启动。字段只允许出现环境变量“名字”，不含密钥值。
 */
export interface CapabilityHealthSnapshot {
  capId: string;
  domain: string;
  transportType: string;
  state: CapabilityHealthState;
  enabled: boolean;
  /** 该能力引用的全部环境变量名。 */
  requiredEnvVars: readonly string[];
  missingEnvVars: readonly string[];
  /** 探活后实际命中的工具列表。 */
  exposedTools: readonly string[];
  /** 最近一次探活耗时。 */
  latencyMs?: number;
  lastCheckedAt: string;
  /** DEGRADED / DISABLED 的原因摘要。 */
  error?: string;
}

/** /api/health 的能力健康摘要。 */
export interface CapabilitiesStatusSummary {
  total: number;
  healthy: number;
  degraded: number;
  disabled: number;
  lastReloadAt?: string;
  /** 最近一次重载失败时非空，此时后端仍沿用旧配置与旧连接。 */
  reloadError?: string;
  items: readonly CapabilityHealthSnapshot[];
}

/** /api/capabilities 的单项：路由卡片字段 + 探活快照（全部已配置能力，含不健康项）。 */
export interface CapabilityInfo extends CapabilityHealthSnapshot {
  summaryForRouter: string;
  latencyTier: LatencyTier;
  defaultPosture: Posture;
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
  decisionAttempts?: number;
  decisionFallbackUsed?: boolean;
  decisionFallbackCount?: number;
  reentries?: readonly unknown[];
  recallHops?: readonly unknown[];
  extensionCalls?: readonly ExtensionCallLatency[];
  activeCardId?: string;
  activeCardName?: string;
  activeCardFilename?: string;
  matchedLorebookEntries?: readonly string[];
  settledReason?: string;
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
 * step0：快核降级为确定性 DIRECT，本轮仍会回复；speech：Talker/渠道失败，本轮无回复；
 * ingress：聚合窗到期后派发失败，消息已接受但没能生成 turn。
 */
export interface TurnError {
  sessionId: string;
  turnId: string;
  stage: "step0" | "executive" | "speech" | "ingress";
  message: string;
  detail?: string;
  utteranceId?: string;
}

/**
 * 单条气泡独立归属的思考轨迹状态（严格按 utteranceId 或临时 stepId 索引，绝不按 turnId 合并）。
 */
export interface ThoughtEntry {
  readonly text: string;
  readonly streaming: boolean;
  readonly utteranceId?: string;
  readonly turnId?: string;
  readonly stepId?: string;
  readonly attemptId?: string;
}

/** 服务端有界静默回收 tombstone，供重连清理漏收 discard 的占位与思考。 */
export interface DiscardedUtterance {
  readonly utteranceId: string;
  readonly turnId: string;
  readonly stepId?: string;
}

export type ServerEvent =
  | {
      type: "speech.chunk";
      sessionId: string;
      turnId: string;
      utteranceId: string;
      stepId?: string;
      deltaText: string;
      isFinal: boolean;
    }
  | {
      type: "thought.delta";
      sessionId: string;
      turnId: string;
      /** 归属单条气泡的唯一发声 ID；若思考流在 utterance.begin 之前启动，可先省略并由 stepId 暂存。 */
      utteranceId?: string;
      /** 临时关联键（如 stepId）：收到携带同一 stepId 的 utterance.begin 时原子交接给 utteranceId。 */
      stepId?: string;
      attemptId?: string;
      /** true 表示清除旧 attempt；通常 deltaText 为空，随后紧接新 attempt 的真实增量。 */
      reset?: boolean;
      deltaText: string;
      chunkIndex: number;
    }
  | {
      type: "executive.progress";
      sessionId: string;
      progress: ExecutiveLoopProgressEvent;
    }
  | {
      type: "executive.state";
      sessionId: string;
      state: ExecutiveLoopStateSnapshot;
    }
  | {
      type: "jobs";
      sessionId: string;
      jobs: readonly BackgroundJobSnapshot[];
    }
  | {
      type: "utterance.discard";
      sessionId: string;
      turnId: string;
      utteranceId: string;
      stepId?: string;
      reason: string;
    }
  | {
      type: "interaction.requested";
      sessionId: string;
      turnId: string;
      interaction: PendingInteractionRecord;
    }
  | {
      type: "interaction.resolved";
      sessionId: string;
      turnId: string;
      interactionId: string;
      status: "resolved" | "expired" | "cancelled";
      response?: unknown;
    }
  | {
      type: "failure.notice";
      sessionId: string;
      failure: FailureNotice;
    }
  | {
      type: "utterance.begin";
      sessionId: string;
      turnId: string;
      utteranceId: string;
      stepId?: string;
    }
  | {
      type: "utterance.finish" | "utterance.abort" | "utterance.end";
      sessionId: string;
      reason?: string;
      result: {
        utteranceId: string;
        turnId: string;
        actualSpokenText: string;
        wasInterrupted: boolean;
        stepId?: string;
      };
    }
  | { type: "turn.telemetry"; telemetry: TurnTelemetry }
  | ({ type: "turn.error" } & TurnError)
  | { type: "stance"; sessionId: string; stance: StanceFrame }
  | { type: "mindstate"; sessionId: string; mindState: MindState; triggerReason?: string }
  | { type: "workers"; sessionId: string; workers: readonly ActiveActionRef[] }
  | { type: "event.appended"; sessionId: string; event: DomainEvent }
  /** 连接建立后紧随首帧心跳的对齐快照：mindState + workers，仅当版本不比本地旧时幂等应用。 */
  | {
      type: "snapshot";
      sessionId: string;
      stateVersion: number;
      mindState: MindState;
      workers: readonly ActiveActionRef[];
      jobs?: readonly BackgroundJobSnapshot[];
      executiveState?: ExecutiveLoopStateSnapshot | null;
      pendingInteractions?: readonly PendingInteractionRecord[];
      thoughtsByUtterance?: Readonly<Record<string, ThoughtEntry>>;
      pendingThoughtsByStep?: Readonly<Record<string, ThoughtEntry>>;
      discardedUtterances?: readonly DiscardedUtterance[];
      at: string;
    };

export interface ChatMessage {
  id: string;
  eventId?: string;
  role: "user" | "bot";
  text: string;
  streaming: boolean;
  /** 消息到达时间（epoch ms），用于气泡时间戳。 */
  at?: number;
  turnId?: string;
  utteranceId?: string;
  /** 临时关联键：当思考流早于 utterance.begin 启动时承载占位气泡，并在交接后保留稳定 React key。 */
  stepId?: string;
  wasInterrupted?: boolean;
  visibility?: MessageVisibility;
  quarantineReason?: string;
  /** 附带的标准化多模态/情景输入信封（用于气泡上方紧凑情景徽章展示）。 */
  inputEnvelope?: InputEnvelope;
  /** 本条回复消费的 Spark 产物地址（来自 BOT_SPOKE.artifactUrls）；图片直出，其余退化为链接。 */
  artifactUrl?: string;
  /** 本条回复的全部产物地址；artifactUrl 始终是其中第一个，兼容只读单值的旧渲染路径。 */
  artifactUrls?: readonly string[];
}
