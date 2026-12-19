import type { DatabaseSync } from "node:sqlite";
import type {
  ConsolidationStrategy,
  PragmaticTelemetryItem,
  PriorityDirective,
  WorkingCanvasProjection,
} from "@chorus-bot/contracts";
import type { LlmClient } from "@chorus-bot/llm";
import type { WorkingCanvasLimitsInput } from "./working-canvas-manager.js";

/** 热路径预算常量（兼容旧导出；V2 记忆热读为 0ms 同步投影）。 */
export const MEMORY_PREFETCH_BUDGET_MS = 80;

/** 记忆侧车依赖的窄 LLM 接口：结构化整理 + 可选在线 Embedding。 */
export type MemoryExtractionClient = Pick<LlmClient, "generateStructured">
  & Partial<Pick<LlmClient, "embed" | "isEmbeddingConfigured">>;

export interface MemoryV2MindStateProjection {
  readonly priorityDirectives: readonly PriorityDirective[];
  readonly workingCanvas?: WorkingCanvasProjection;
  readonly pragmaticTelemetry: readonly PragmaticTelemetryItem[];
}

/**
 * 单轮自由画布整理结果的互斥归因分类（彻底拆解未变更遥测，消灭静默失败黑洞）：
 * - `applied`：编辑合法且内容发生实质变更，已落盘新快照（另由 `canvasCompacted` 标明是否属于 COMPACT）；
 * - `intentionalNoOp`：模型主动返回空编辑、内容哈希未变或本轮无需整理；
 * - `hardLimitRollback`：候选画布撞破安全阀 `hardLimitTokens` 且原地裁切重试耗尽后被迫回滚；
 * - `replaceMiss`：`replace.oldText` 未精确命中当前画布导致未写入；
 * - `schemaFallback`：JSON 解析失败、Zod 校验失败或 LLM 调用异常降级。
 */
export type CanvasEditOutcome =
  | "applied"
  | "intentionalNoOp"
  | "hardLimitRollback"
  | "replaceMiss"
  | "schemaFallback";

/** 会话级自由画布累计运行态遥测快照。 */
export interface CanvasSessionTelemetry {
  readonly totalTurns: number;
  readonly applied: number;
  readonly compactApplied: number;
  readonly intentionalNoOp: number;
  readonly hardLimitRollback: number;
  readonly replaceMiss: number;
  readonly schemaFallback: number;
  /** 安全阀原地收缩重试：触发总次数与成功救回次数（恒满足 rescued <= triggered）。 */
  readonly inPlaceShrinkRetryTriggered: number;
  readonly inPlaceShrinkRetryRescued: number;
  /** 安全阀翻页接管/轻装重试：触发总次数与成功救回次数（恒满足 rescued <= triggered）。 */
  readonly safetyValveForkTriggered: number;
  readonly safetyValveForkRescued: number;
  /** @deprecated 等价于 `inPlaceShrinkRetryTriggered`，保留兼容旧消费方。 */
  readonly safetyValveRetryCount: number;
  /** @deprecated 等价于 `inPlaceShrinkRetryRescued`，保留兼容旧消费方（不再混算翻页救回）。 */
  readonly safetyValveRescuedCount: number;
  /** 当前会话在 `working_canvas_chapters` 中已封存的历史章节总数。 */
  readonly chapterCount: number;
  /** 模型在常规整理中主动发起 `seal_and_fork` 并首次即成功落盘的次数。 */
  readonly voluntaryForkCount: number;
  /** 安全阀翻页接管/轻装重试成功救回的翻页次数（等价于 `safetyValveForkRescued`）。 */
  readonly safetyValveForkCount: number;
}

export interface MemorySidecarOptions {
  /** 共享主库连接（如 chorus.db 的 `database.raw`）；传入时插件仅借用不关闭。 */
  readonly database?: DatabaseSync;
  /** 独立数据库路径，默认为 `:memory:`；若同时传入 `database` 则以 `database` 为准。 */
  readonly databasePath?: string;
  readonly llmClient?: MemoryExtractionClient;
  /**
   * 记忆整理策略开关（V2.2 双模式并存，默认 `"sidecar_async"`，零破坏 V2.1.3a 既有行为）：
   * - `"sidecar_async"`：沿用既有异构小模型异步旁路整理；
   * - `"talker_cache_safe_fork"`：交由同模型 `CacheSafeForkConsolidator` 复用主 Talker 热前缀整理。
   */
  readonly consolidationStrategy?: ConsolidationStrategy;
  /** 工作记忆自由画布三档弹性 Token 水位 + 翻页新页起步物理上限（默认 target=900, soft=1200, hard=2000, forkCarryOverMax=1000）。 */
  readonly canvasLimits?: WorkingCanvasLimitsInput;
  /** 安全阀超限原地收缩最大重试次数（默认 1；超限耗尽后自动转入安全阀翻页交接）。 */
  readonly maxInPlaceShrinkRetries?: number;
  /** @deprecated 请改用 `maxInPlaceShrinkRetries`（等价别名，默认 1）。 */
  readonly maxSafetyRetries?: number;
  /** 在线 Embedding 单次请求超时（毫秒，默认 1000）。 */
  readonly embedTimeoutMs?: number;
  /** 测试与嵌入方可注入时钟；生产默认使用系统时间。 */
  readonly now?: () => Date;
  /** 模型整理或在线 Embedding 失败时的观测回调（不会阻断降级）。 */
  readonly onExtractionError?: (error: unknown) => void;
  /** 画布编辑被拒或安全阀回滚时的告警回调。 */
  readonly onCanvasWarning?: (warning: string) => void;
  /**
   * 停机中止信号：中止在途的异步整理与在线 Embedding 请求，
   * 避免宿主停机时挂死。缺省不挂任何信号。
   */
  readonly extractionSignal?: AbortSignal;
}

export interface MemoryCommitPatch {
  readonly turnId: number;
  readonly remembered: boolean;
  readonly archivedNodeIds: readonly string[];
  readonly annotatedNodeIds: readonly string[];
  readonly canvasVersion: number;
  readonly canvasUpdated: boolean;
  readonly canvasCompacted: boolean;
  readonly canvasForked: boolean;
  readonly voluntaryForked: boolean;
  readonly safetyValveForked: boolean;
  readonly chapterCount: number;
  readonly canvasOutcome: CanvasEditOutcome;
  readonly inPlaceShrinkRetryTriggered: number;
  readonly inPlaceShrinkRetryRescued: number;
  readonly safetyValveForkTriggered: number;
  readonly safetyValveForkRescued: number;
  /** @deprecated 等价于 `inPlaceShrinkRetryTriggered`。 */
  readonly safetyValveRetries: number;
  /** @deprecated 仅表示原地收缩是否救回（等价于 `inPlaceShrinkRetryRescued > 0`）。 */
  readonly safetyValveRescued: boolean;
  readonly missedAuditCount: number;
}
