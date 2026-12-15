import type { DatabaseSync } from "node:sqlite";
import type {
  PragmaticTelemetryItem,
  PriorityDirective,
  WorkingCanvasProjection,
} from "@chorus-bot/contracts";
import type { LlmClient } from "@chorus-bot/llm";
import type { WorkingCanvasLimits } from "./working-canvas-manager.js";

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

export interface MemorySidecarOptions {
  /** 共享主库连接（如 chorus.db 的 `database.raw`）；传入时插件仅借用不关闭。 */
  readonly database?: DatabaseSync;
  /** 独立数据库路径，默认为 `:memory:`；若同时传入 `database` 则以 `database` 为准。 */
  readonly databasePath?: string;
  readonly llmClient?: MemoryExtractionClient;
  /** 工作记忆自由画布三档弹性水位（默认 target=1500, soft=1800, hard=2200）。 */
  readonly canvasLimits?: Partial<WorkingCanvasLimits>;
  /** 在线 Embedding 单次请求超时（毫秒，默认 1000）。 */
  readonly embedTimeoutMs?: number;
  /** 测试与嵌入方可注入时钟；生产默认使用系统时间。 */
  readonly now?: () => Date;
  /** 模型整理或在线 Embedding 失败时的观测回调（不会阻断降级）。 */
  readonly onExtractionError?: (error: unknown) => void;
  /** 画布超硬上限重试失败回滚时的告警回调。 */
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
  readonly missedAuditCount: number;
}
