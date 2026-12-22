/**
 * Freehand 事件化常驻控制面（Executive Control Plane）公共类型与桥接契约。
 *
 * 本模块定义：
 * - `InboxEvent`：统一收口到单调递增事件收件箱的全部外部与异步事件；
 * - `TranscriptItem` / `TranscriptFile`：会话级 append-only 持久化对话记录结构；
 * - `ExecutiveLoopProgressEvent` / `ExecutiveLoopStateSnapshot`：实时 SSE 与 Inspector 观测快照；
 * - `ExecutiveSpeechDirective` 与四大内建命令桥接端口（记忆冷库、独立 Talker、后台任务、强交互）。
 *
 * 架构边界：本包属于 Ring 0，严禁反向依赖 `@chorus-bot/speech` 或 `plugins/*`，所有跨层协作
 * 均通过显式窄端口注入完成。
 */
import type {
  EffectScope,
  InputEnvelope,
  InteractionKind,
  InteractionOption,
  PriorityDirective,
  WorkingCanvasChapter,
  WorkingCanvasProjection,
} from "@chorus-bot/contracts";
import type { LlmClient, LlmMessage, LlmToolDefinition, ModelProfile } from "@chorus-bot/llm";
import type { EpochFlipController, EpochFlipTriggerReason } from "../epoch-flip-controller.js";

/** 轻量多模态媒体指纹票根（严禁把原始 base64 或大文件字节灌入主循环上下文）。 */
export interface MediaTicket {
  readonly kind: "image" | "audio" | "video";
  readonly assetId: string;
  readonly mimeType?: string;
  readonly durationMs?: number;
  readonly fastSummary?: string;
  readonly fingerprint: string;
}

/** 统一收口到 `EventInbox` 的单调序列事件载荷（不含 seq/timestamp 元数据）。 */
export type InboxEventInput =
  | {
      readonly type: "USER_SPOKE";
      readonly turnId: string;
      readonly text: string;
      readonly envelope?: InputEnvelope;
      /** 经 ContextCompiler 编译后的只读安全文本（含转义后的 thread_log 块与毒丸隔离）。 */
      readonly compiledText?: string;
      readonly mediaTickets?: readonly MediaTicket[];
      readonly ambientNotes?: readonly string[];
    }
  | {
      readonly type: "JOB_PROGRESS";
      readonly jobId: string;
      readonly capability: string;
      readonly summary: string;
      readonly elapsedMs: number;
    }
  | {
      readonly type: "JOB_FINISHED";
      readonly jobId: string;
      readonly capability: string;
      readonly exitCode: number;
      readonly output: string;
      readonly fullOutputPath?: string;
      readonly durationMs: number;
      readonly artifactUrls?: readonly string[];
    }
  | {
      readonly type: "JOB_FAILED";
      readonly jobId: string;
      readonly capability: string;
      readonly error: string;
      readonly exitCode?: number;
      readonly durationMs: number;
    }
  | {
      readonly type: "JOB_TIMEOUT";
      readonly jobId: string;
      readonly capability: string;
      readonly timeoutMs: number;
      readonly partialOutput?: string;
      readonly fullOutputPath?: string;
    }
  | {
      readonly type: "INTERACTION_RESOLVED";
      readonly interactionId: string;
      readonly turnId: string;
      readonly status: "resolved" | "expired" | "cancelled";
      readonly response?: unknown;
    }
  | {
      readonly type: "SCHEDULED_TICK";
      readonly triggerId: string;
      readonly source: string;
      readonly payload: Readonly<Record<string, unknown>>;
    };

/** 带有会话内单调递增 `seq` 与 ISO 时间戳的持久化入队事件。 */
export type InboxEvent = InboxEventInput & {
  readonly seq: number;
  readonly timestamp: string;
};

/** 持久化在 `transcript.json` 中的单条原子记录。 */
export type TranscriptItemKind =
  | "epoch_header"
  | "event_batch"
  | "assistant_step"
  | "tool_result"
  | "meter"
  | "compaction_summary";

export interface TranscriptItem {
  readonly id: string;
  readonly kind: TranscriptItemKind;
  readonly groupId: string;
  readonly createdAt: string;
  readonly message: LlmMessage;
  /** 可选关联的逻辑轮次 ID（用于用户气泡、Epoch 翻页与遥测关联）。 */
  readonly turnId?: string;
}

/** 磁盘 `transcript.json` 持久化格式（只允许内核与 EpochFlipController 写，严禁模型自改）。 */
export interface TranscriptFile {
  readonly version: 1;
  readonly sessionId: string;
  readonly epochIndex: number;
  readonly updatedAt: string;
  readonly items: readonly TranscriptItem[];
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

/** 推送给前端聊天占位气泡与 Inspector 的实时步进状态。 */
export interface ExecutiveLoopProgressEvent {
  readonly sessionId: string;
  readonly turnId?: string;
  readonly status: ExecutiveLoopStatus;
  readonly phase: ExecutiveLoopPhase;
  /** 面向用户的中文实时进度文案（如 `思考中…`、`检索记忆中…`、`已派发后台任务 #job_01`）。 */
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

/** Inspector 右侧 `Executive Loop` 面板消费的实时会话状态快照。 */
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

/** 后台任务快照（供 Meter 摘要、CLI 查询与前端 Background Jobs 面板共用）。 */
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

/**
 * 独立 Talker 单次发言的动态推理模式（由主循环经 `chorus speak --think off|on` 显式控制）。
 * 红线：此开关仅作用于独立 Talker，绝不影响 ExecutiveLoop 自身推理与变体 A 热缓存 Fork 整理。
 */
export type TalkerThinkMode = "off" | "on";

/** 主循环通过 `chorus speak` 发给独立 Talker 的结构化发言指令。 */
export interface ExecutiveSpeechDirective {
  readonly sessionId: string;
  readonly turnId: string;
  /** 归属的主循环步进临时关联键（如 `step-1`），便于前端在 `utterance.begin` 前后平滑绑定气泡。 */
  readonly stepId?: string;
  readonly intent: string;
  readonly facts: readonly string[];
  readonly tone?: string;
  readonly replyTo?: string;
  /** 独立 Talker 本次发言是否开启深度推理；默认严格为 `"off"`（低延迟、命中稳定无思考缓存桶）。 */
  readonly think: TalkerThinkMode;
  readonly yieldAfterSpeak: boolean;
  readonly artifactUrls?: readonly string[];
  readonly ambientNotes?: readonly string[];
}

/** 独立 Talker 完成发言并落盘 `BOT_SPOKE` 后回传给主循环的真实承诺回执。 */
export interface ExecutiveSpeechResult {
  readonly spokenText: string;
  readonly utteranceId?: string;
  readonly wasInterrupted: boolean;
  readonly skipped?: boolean;
}

/** 内建 `chorus-mem` 子命令的记忆读写与章节查证端口（同步秒返）。 */
export interface ExecutiveMemoryBridge {
  search(input: {
    readonly sessionId: string;
    readonly query: string;
    readonly topK?: number;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly mode: "hybrid_online" | "literal_fallback";
    readonly nodes: readonly {
      readonly nodeId: string;
      readonly content: string;
      readonly evidenceQuote: string;
      readonly eventTime?: string;
      readonly createdAt: string;
      readonly annotations?: readonly { readonly note: string; readonly createdAt: string }[];
    }[];
  }>;

  readChapter(input: {
    readonly sessionId: string;
    readonly chapterIndex: number;
  }): Promise<WorkingCanvasChapter | null>;

  /** Epoch 静态头部组装时只读获取最新画布、章节目录与 Priority 硬约束。 */
  getEpochHeaderContext?(sessionId: string): Promise<{
    readonly priorityDirectives?: readonly PriorityDirective[];
    readonly workingCanvas?: WorkingCanvasProjection;
    readonly archivedChapters?: readonly WorkingCanvasChapter[];
  }>;
}

/** 独立 Talker 发言端口（与大脑物理分离，负责加载角色卡/世界书/情绪槽位并流式对外发声）。 */
export interface ExecutiveTalkerBridge {
  speak(directive: ExecutiveSpeechDirective, signal?: AbortSignal): Promise<ExecutiveSpeechResult>;
}

/** `chorus interact` 强交互挂起卡片端口（对接 Ring0Gateway / InteractionManager）。 */
export interface ExecutiveInteractionBridge {
  requestInteraction(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly kind: InteractionKind;
    readonly title: string;
    readonly prompt: string;
    readonly options?: readonly InteractionOption[];
    readonly schema?: Readonly<Record<string, unknown>>;
    readonly ttlMs?: number;
  }): Promise<{ readonly interactionId: string }>;
}

/** `chorus job` 与通用长命令后台化端口（对接 BackgroundJobRegistry）。 */
export interface ExecutiveJobBridge {
  startCapabilityJob(input: {
    readonly sessionId: string;
    readonly capability: string;
    readonly toolName?: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly timeoutMs?: number;
  }): Promise<
    | { readonly ok: true; readonly job: BackgroundJobSnapshot }
    | { readonly ok: false; readonly error: string }
  >;

  listJobs(sessionId: string): readonly BackgroundJobSnapshot[];

  getJob(jobId: string): BackgroundJobSnapshot | undefined;

  cancelJob(jobId: string, reason: string): Promise<boolean>;

  /** 通用 bash 命令的 600ms 快慢双轨执行入口。 */
  runShellCommand?(input: {
    readonly sessionId: string;
    readonly command: string;
    readonly timeoutMs?: number;
    readonly graceMs?: number;
    readonly workdir?: string;
    readonly signal?: AbortSignal;
  }): Promise<
    | {
        readonly promoted: false;
        readonly exitCode: number;
        readonly output: string;
        readonly fullOutputPath?: string;
        readonly durationMs: number;
      }
    | {
        readonly promoted: true;
        readonly job: BackgroundJobSnapshot;
      }
  >;
}

/** 单次 `bash` 工具调用执行回执。 */
export interface BashCommandExecutionResult {
  /** 严格作为 `role: "tool"` 写回 `transcript.json` 的文本结果。 */
  readonly output: string;
  /** 当包含 `chorus speak --yield` 时置 true；若收件箱为空主循环直接休眠，省去空转 LLM 调用。 */
  readonly yielded: boolean;
  /** 若本次命令触发了发声，回传 Talker 实际说出口的原文，供 Epoch/侧车记账。 */
  readonly spokenText?: string;
  /** 本次命令异步派发出的后台任务 ID 列表。 */
  readonly dispatchedJobIds: readonly string[];
  /** 若触发了 `chorus interact`，记录挂起交互 ID。 */
  readonly pendingInteractionId?: string;
}

/** 供 `CacheSafeForkConsolidator` 使用的变体 A 逐字节对齐热前缀快照。 */
export interface ExecutiveForkStablePrefix {
  readonly profile: ModelProfile;
  readonly disableReasoning: boolean;
  readonly promptCacheKey: string;
  readonly sessionId: string;
  readonly cacheableSystemPrefix: string;
  readonly messages: readonly LlmMessage[];
  readonly tools: readonly LlmToolDefinition[];
}

/** Epoch 翻页触发回调：组合根借此调用 `CacheSafeForkConsolidator` 并更新画布。 */
export type ExecutiveEpochConsolidateHandler = (input: {
  readonly sessionId: string;
  readonly watermarkTurnId: string;
  readonly triggerReason: EpochFlipTriggerReason;
  readonly triggerSeq: number;
  readonly stablePrefix: ExecutiveForkStablePrefix;
  readonly signal?: AbortSignal;
}) => Promise<boolean>;

export interface ExecutiveLoopConfig {
  /** 主循环使用的 LLM 路由档位（默认 `"slow_planner"`）。 */
  readonly profile?: ModelProfile;
  /** 主循环推理开关（默认 `false` 即开启推理，并与 Fork 整理 100% 保持一致）。 */
  readonly disableReasoning?: boolean;
  /** 单次唤醒最大步进数防死循环护栏（默认 8）。 */
  readonly maxStepsPerWake?: number;
  /** 工具输出头尾截断字符上限（默认 16_000；超长全文落盘临时文件并返回路径）。 */
  readonly toolOutputMaxChars?: number;
  /** 通用命令同步宽限期毫秒数（默认 600ms）。 */
  readonly shellGraceMs?: number;
  /** 通用命令默认总超时毫秒数（默认 60_000ms）。 */
  readonly defaultShellTimeoutMs?: number;
  /** 紧急 413 兜底压缩保留的最近 Token 估算（默认 12_000）。 */
  readonly emergencyCompactKeepTokens?: number;
  /** 可选模型窗口硬上限，仅用于 Meter 展示与紧急 413 兜底。 */
  readonly contextWindowTokens?: number;
  /** 会话 `transcript.json` 与超长工具输出落盘根目录；省略时纯内存运行（便于单测）。 */
  readonly dataDirectory?: string;
  /** 通用 bash 命令工作目录（默认 `process.cwd()`）。 */
  readonly workdir?: string;
}

export interface ExecutiveLoopOptions {
  readonly llmClient: LlmClient;
  readonly memoryBridge?: ExecutiveMemoryBridge;
  readonly talkerBridge?: ExecutiveTalkerBridge;
  readonly interactionBridge?: ExecutiveInteractionBridge;
  readonly jobBridge?: ExecutiveJobBridge;
  readonly epochController?: EpochFlipController;
  readonly onEpochConsolidate?: ExecutiveEpochConsolidateHandler;
  /** 返回当前健康可用能力清单摘要（注入 Epoch 静态头，不污染系统提示前缀）。 */
  readonly listAvailableCapabilities?: () => readonly {
    readonly capId: string;
    readonly domain: string;
    readonly summary: string;
    readonly tools: readonly string[];
  }[];
  readonly parentScope?: EffectScope;
  readonly config?: ExecutiveLoopConfig;
  readonly onProgress?: (event: ExecutiveLoopProgressEvent) => void;
  readonly onStateChange?: (snapshot: ExecutiveLoopStateSnapshot) => void;
  readonly onThoughtDelta?: (event: {
    readonly sessionId: string;
    readonly turnId?: string;
    readonly stepId?: string;
    /** 同一 step 内模型重试的单调 attempt ID（如 step-1:attempt-2），用于替换旧推理而非重复拼接。 */
    readonly attemptId?: string;
    readonly deltaText: string;
  }) => void;
  /**
   * 单个主循环步进完整收口（含工具调用）后的通知。
   * 用于丢弃该步未等到 `chorus speak` 的临时 stepId 思考占位；已绑定 utteranceId 的气泡不受影响。
   */
  readonly onStepCompleted?: (event: {
    readonly sessionId: string;
    readonly turnId?: string;
    readonly stepId: string;
  }) => void;
  readonly onTurnCommitted?: (event: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly userText: string;
    readonly spokenText: string;
  }) => void | Promise<void>;
  /** 可选轻量警告回调（例如 `chorus speak --think` 收到非法值回退 `off` 时记录诊断日志）。 */
  readonly onWarning?: (message: string) => void;
  readonly onError?: (
    error: unknown,
    context: { readonly sessionId: string; readonly turnId?: string },
  ) => void;
  readonly now?: () => Date;
  readonly createId?: () => string;
}
