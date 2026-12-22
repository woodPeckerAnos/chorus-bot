import type { WorkingCanvasProjection } from "@chorus-bot/contracts";
import type {
  LlmClient,
  LlmMessage,
  LlmToolDefinition,
  LlmUsage,
  ModelProfile,
} from "@chorus-bot/llm";
import type { MemoryColdStore } from "../memory-cold-store.js";
import type { MemoryDatabase } from "../memory-db.js";
import type { CanvasEditOutcome } from "../types.js";
import type { WorkingCanvasManager } from "../working-canvas-manager.js";

/**
 * 与 `@chorus-bot/speech` 中 `TalkerStablePrefix` 结构完全同构的 Wire 层稳定前缀契约。
 *
 * 通过结构化类型解耦，保持 `plugins/sidecar-memory` 不反向依赖 `@chorus-bot/speech`
 * （满足 `pnpm check:deps` 架构红线），同时保证父 `Talker` 与 Fork 整理在 Wire 层的
 * `persona → priorityDirectives → committed recentTurns` 与 `tools` 100% 逐字节一致。
 */
export interface ForkStablePrefix {
  /** 与主循环一致的模型路由档位（缺省回退 `"talker_chat"` 以兼容既有调用方）。 */
  readonly profile?: ModelProfile;
  /**
   * 变体 A 热缓存铁律：必须与主循环保持 100% 一致的推理开关。
   * 严禁把开启思考的主循环在 Fork 时切换为 `disableReasoning: true`（实测会令缓存命中率直接归零）。
   */
  readonly disableReasoning?: boolean;
  /** 会话级前缀缓存路由键（与主循环共享 `prompt_cache_key` 头）。 */
  readonly promptCacheKey?: string;
  /** 会话级亲和 ID（与主循环共享 `session_id` / `x-session-id` 头）。 */
  readonly sessionId?: string;
  readonly cacheableSystemPrefix: string;
  readonly prioritySystemContext?: string;
  readonly messages: readonly LlmMessage[];
  readonly tools?: readonly LlmToolDefinition[];
}

/**
 * 大跨度 Epoch 翻页 `seal_and_fork` 默认最大轻装精简重试次数（V2.2a）。
 * 首轮与第 1 次轻装重试仍严格校验 `<= forkCarryOverMaxTokens (1000)`；
 * 仅在第 2 次（末次）轻装重试返回时启用物理兜底起步线 `epochForkCarryOverFallbackTokens (默认 softLimitTokens = 1200)`。
 */
export const DEFAULT_EPOCH_FORK_MAX_RETRIES = 2;

export interface CacheSafeForkConsolidatorOptions {
  /** 与父 Talker 共享的 LlmClient（必须支持 `streamChat` 并配置 `talker_chat` 档位）。 */
  readonly llmClient: Pick<LlmClient, "streamChat">;
  /** 直接复用 V2.1.3a 的 WorkingCanvasManager（含 seal_and_fork、forkCarryOverMaxTokens 与章节隔离）。 */
  readonly canvasManager: WorkingCanvasManager;
  /** 直接复用 V2.1.3a 的 MemoryColdStore（支持 archiveNodes / annotateNodes）。 */
  readonly coldStore: MemoryColdStore;
  /** 可选数据库句柄，用于统计 `memory_nodes` 真实节点数注入 `[meter]`。 */
  readonly database?: MemoryDatabase;
  /** 安全阀原地收缩重试上限（默认 1，与 V2.1.3a 保持一致）。 */
  readonly maxInPlaceShrinkRetries?: number;
  /** 大跨度 Epoch 翻页 `seal_and_fork` 轻装精简最大重试次数（默认 2）。 */
  readonly maxForkRetries?: number;
  /**
   * Epoch 场景专属的可选物理兜底起步线（默认等于 `canvasManager.limits.softLimitTokens`，即 1200 tokens）：
   * 仅在第 2 次（末次）轻装重试返回时生效，仍确保新页距 `hardLimitTokens = 2000` 至少留出 800 tokens 净成长空间；
   * 若仍超过此兜底线或任何路径超过 `hardLimitTokens`，依然严格 Fail-Closed 回滚。
   */
  readonly epochForkCarryOverFallbackTokens?: number;
  /** 可注入时钟，便于确定性单测与历史时间回放。 */
  readonly now?: () => Date;
  /** 停机或上游取消信号（例如 `EffectScope.signal`）。 */
  readonly signal?: AbortSignal;
  /** 可选单次 Fork 内部 LLM 调用的用量观察钩子（含真实 `cachedPromptTokens`）。 */
  readonly onUsage?: (usage: LlmUsage) => void;
  /** 模型输出解析或调用失败时的观测回调（不会阻断 Fail-Closed 回退）。 */
  readonly onExtractionError?: (error: unknown) => void;
  /** 画布编辑被拒或安全阀回滚时的告警回调。 */
  readonly onCanvasWarning?: (warning: string) => void;
}

export interface ForkConsolidateInput {
  readonly sessionId: string;
  /** 来自 `buildTalkerStablePrefix` 的完整稳定前缀（包含刚提交完本轮回复后的 recentTurns）。 */
  readonly stablePrefix: ForkStablePrefix;
  /** 触发本次整理的逻辑序号（用于画布快照 `trigger_seq` 与冷库备注 `created_seq`）。 */
  readonly triggerSeq: number;
  /** 触发原因标签（默认 `"epoch_fork_consolidation"`）。 */
  readonly triggerReason?: string;
  /**
   * 用于 `archiveNodes` 归属校验的用户原文集合。
   * 缺省时自动从 `stablePrefix.messages` 中提取全部 `role === "user"` 消息拼接。
   */
  readonly userUtteranceSource?: string;
  /**
   * 是否禁止本次 Fork 向冷库追加 `archiveNodes`（默认 `false`）。
   * LoCoMo 基准中共享冷库已由无损原始窗口建库，设为 `true` 可防止摘要副本污染冷库。
   */
  readonly disableArchiveNodes?: boolean;
  /** 单次调用级中止信号（与构造期 `signal` 合并，任一中止均立即 Fail-Closed）。 */
  readonly signal?: AbortSignal;
}

export interface ForkAccumulatedUsage {
  readonly calls: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly cachedPromptTokens: number;
  readonly cacheHitRate?: number;
}

export interface ForkConsolidationResult {
  /** 是否成功完成本轮整理且无异常中断（`applied` 或合法 `intentionalNoOp` 均为 true；中止/解析失败/硬回滚为 false）。 */
  readonly ok: boolean;
  readonly sessionId: string;
  readonly canvasVersion: number;
  readonly canvasUpdated: boolean;
  readonly canvasCompacted: boolean;
  readonly canvasForked: boolean;
  readonly voluntaryForked: boolean;
  readonly safetyValveForked: boolean;
  readonly chapterCount: number;
  readonly canvasOutcome: CanvasEditOutcome;
  readonly archivedNodeIds: readonly string[];
  readonly annotatedNodeIds: readonly string[];
  readonly inPlaceShrinkRetryTriggered: number;
  readonly inPlaceShrinkRetryRescued: number;
  readonly safetyValveForkTriggered: number;
  readonly safetyValveForkRescued: number;
  readonly receipt: string;
  readonly usage: ForkAccumulatedUsage;
  readonly workingCanvas?: WorkingCanvasProjection;
}

export interface MutableForkSessionTelemetry {
  totalTurns: number;
  applied: number;
  compactApplied: number;
  intentionalNoOp: number;
  hardLimitRollback: number;
  replaceMiss: number;
  schemaFallback: number;
  inPlaceShrinkRetryTriggered: number;
  inPlaceShrinkRetryRescued: number;
  safetyValveForkTriggered: number;
  safetyValveForkRescued: number;
  voluntaryForkCount: number;
}
