/**
 * 前台 `recentTurns` Epoch 翻页的物理参数、配置、决策与快照类型。
 * 由 `epoch-flip-controller.ts` 统一再导出，既有导入路径保持不变。
 */
import type { LlmMessage } from "@chorus-bot/llm";

/**
 * 前台 `recentTurns` Epoch 整块翻页默认物理参数（纯物理量纲，严格零语义规则）。
 */
export const DEFAULT_EPOCH_FLIP_TURNS = 24;
export const DEFAULT_EPOCH_FLIP_TOKENS = 12_000;
export const DEFAULT_EPOCH_HARD_CEILING_TOKENS = 20_000;
export const DEFAULT_EPOCH_OVERLAP_TURNS = 6;
export const DEFAULT_EPOCH_COST_HORIZON_TURNS = 16;
export const DEFAULT_CACHE_WRITE_READ_RATIO = 10;

export interface EpochFlipConfig {
  /** 触发翻页评估的最小累计轮数（默认 24）。 */
  readonly epochFlipTurns: number;
  /** 触发翻页评估的估算 Token 水位（复用零依赖 `estimateCanvasTokens`，默认 12000）。 */
  readonly epochFlipTokens: number;
  /** 物理硬天花板（触达即无条件放行翻页，绕过 Cost Gate，默认 20000）。 */
  readonly epochHardCeilingTokens: number;
  /** 翻页后保留的最近连续性桥接轮数（默认 6）。 */
  readonly epochOverlapTurns: number;
  /** 用于估算预期未来收益的对话视野 H（默认 16）。 */
  readonly epochCostHorizonTurns: number;
  /** 未命中/重写单价相对缓存命中读取单价的倍率（默认 10）。 */
  readonly cacheWriteReadRatio: number;
}

export type EpochFlipConfigInput = Partial<EpochFlipConfig>;

export interface EpochCommittedTurn {
  readonly turnId: string;
  readonly userText?: string;
  readonly assistantText: string;
  /**
   * 可选原子工具调用闭环组消息序列（包含 `assistant(reasoning + content + tool_calls)`、
   * 全部配对的 `role: "tool"` 回执与 Meter 行），确保翻页裁切绝不撕裂工具协议对。
   */
  readonly messages?: readonly LlmMessage[];
  /** 复用零依赖 `estimateCanvasTokens` 计算的本轮物理 Token 估算值。 */
  readonly estimatedTokens: number;
  readonly committedSeq?: number;
}

export type EpochFlipTriggerReason = "cost_gate_passed" | "hard_ceiling" | "external_trigger";

export type EpochFlipDecisionReason =
  | EpochFlipTriggerReason
  | "below_threshold"
  | "insufficient_evictable_turns"
  | "deferred_by_cost_gate"
  | "flip_in_flight";

/**
 * 纯物理 Cost Gate 数学门控单次评估结果（借鉴 SoL-Pi 缓存债务模型）：
 * - $S_{\text{evict}}$：翻页可释放的旧历史体积；
 * - $S_{\text{keep}}$：翻页后新 Epoch 保留的连续性桥接体积；
 * - $C_{\text{rewrite}} = S_{\text{keep}} \times \text{cacheWriteReadRatio}$：新 Epoch 首帧冷启动重写成本；
 * - $G_{\text{save}} = H \times S_{\text{evict}}$：未来 $H$ 轮预期省下的缓存读取成本；
 * - 常规放行条件：$G_{\text{save}} > C_{\text{rewrite}} + \text{unpaidCacheDebt}$。
 */
export interface EpochCostGateEvaluation {
  readonly shouldFlip: boolean;
  readonly reason: EpochFlipDecisionReason;
  readonly turnCount: number;
  readonly totalTokens: number;
  readonly evictableTurns: number;
  readonly evictableTokens: number;
  readonly keptOverlapTokens: number;
  readonly rewriteCost: number;
  readonly projectedSavings: number;
  readonly unpaidCacheDebt: number;
  readonly requiredThreshold: number;
}

export interface InFlightEpochFlip {
  /** 发起翻页瞬间最后一条已提交轮次的 turnId，用于并发新消息隔离与防误裁。 */
  readonly flipWatermarkTurnId: string;
  readonly triggerReason: EpochFlipTriggerReason;
  readonly evictableTurnsAtStart: number;
  readonly evictableTokensAtStart: number;
  readonly keptOverlapTokensAtStart: number;
  readonly rewriteCostAtStart: number;
  readonly startedAt: string;
}

export interface CommitEpochFlipResult {
  readonly committed: boolean;
  readonly epochIndex: number;
  readonly evictedTurnIds: readonly string[];
  readonly keptOverlapTurnIds: readonly string[];
  readonly preservedPostWatermarkTurnIds: readonly string[];
  readonly evictedTokens: number;
  readonly keptOverlapTokens: number;
  readonly addedCacheDebt: number;
  readonly unpaidCacheDebt: number;
}

export interface EpochSessionSnapshot {
  readonly sessionId: string;
  readonly epochIndex: number;
  readonly turnCount: number;
  readonly totalTokens: number;
  readonly unpaidCacheDebt: number;
  readonly debtRepaymentPerTurn: number;
  readonly inFlightFlip?: InFlightEpochFlip;
  readonly flipCount: number;
  readonly deferredByCostGateCount: number;
  readonly failedFlipCount: number;
}
