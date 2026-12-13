import type { LlmClient } from "@chorus-bot/llm";

/** 热预取只读本地索引，预算与内核约定保持一致。 */
export const MEMORY_PREFETCH_BUDGET_MS = 80;

/** 只依赖 LLM 的结构化输出能力，便于注入完整客户端或窄接口 Fake。 */
export type MemoryExtractionClient = Pick<LlmClient, "generateStructured">;

export interface SqliteVecOptions {
  /** sqlite-vec 动态库的绝对路径；不配置时完全不加载扩展。 */
  readonly extensionPath: string;
  /** 扩展不可用时只报告并继续使用关键词索引，不让可选能力拖垮插件。 */
  readonly onLoadError?: (error: unknown) => void;
}

export interface MemorySidecarOptions {
  /** 默认为内存库；传入文件路径即可跨进程重启保留轮次与摘要。 */
  readonly databasePath?: string;
  readonly llmClient?: MemoryExtractionClient;
  readonly sqliteVec?: SqliteVecOptions;
  /** 单次预取最多返回的摘要数，默认 4，避免提示词无限增长。 */
  readonly maxPrefetchResults?: number;
  /** 冷启动时从 SQLite 读入的最近摘要上限，默认 64。 */
  readonly hotCandidateLimit?: number;
  /** 进程内保留热索引的会话上限，默认 128，采用 LRU 淘汰。 */
  readonly maxHotSessions?: number;
  /** 测试与嵌入方可注入时钟；生产默认使用系统时间。 */
  readonly now?: () => Date;
  /** LLM 失败会确定性降级，同时通过该钩子暴露可观测性。 */
  readonly onExtractionError?: (error: unknown) => void;
  /**
   * 停机中止信号：中止在途的 LLM 提取（立刻降级为本地确定性提取），
   * 避免宿主停机时傻等一次秒级网络调用。缺省不挂任何信号。
   */
  readonly extractionSignal?: AbortSignal;
}

export interface StoredMemory {
  readonly id: number;
  readonly sessionId: string;
  readonly summary: string;
  readonly keywords: readonly string[];
  readonly extractor: "llm" | "deterministic";
  readonly createdAt: string;
}

export interface MemoryCommitPatch {
  readonly turnId: number;
  readonly remembered: boolean;
  readonly extractor: "llm" | "deterministic" | "none";
  readonly keywords: readonly string[];
}
