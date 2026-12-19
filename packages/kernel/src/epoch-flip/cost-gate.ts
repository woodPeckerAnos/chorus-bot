import { estimateCanvasTokens } from "@chorus-bot/contracts";
import {
  DEFAULT_CACHE_WRITE_READ_RATIO,
  DEFAULT_EPOCH_COST_HORIZON_TURNS,
  DEFAULT_EPOCH_FLIP_TOKENS,
  DEFAULT_EPOCH_FLIP_TURNS,
  DEFAULT_EPOCH_HARD_CEILING_TOKENS,
  DEFAULT_EPOCH_OVERLAP_TURNS,
  type EpochCommittedTurn,
  type EpochCostGateEvaluation,
  type EpochFlipConfig,
  type EpochFlipConfigInput,
  type InFlightEpochFlip,
} from "./types.js";

export function resolveEpochFlipConfig(input?: EpochFlipConfigInput): EpochFlipConfig {
  const epochFlipTurns = Math.max(1, Math.floor(input?.epochFlipTurns ?? DEFAULT_EPOCH_FLIP_TURNS));
  const epochFlipTokens = Math.max(
    1,
    Math.floor(input?.epochFlipTokens ?? DEFAULT_EPOCH_FLIP_TOKENS),
  );
  const epochHardCeilingTokens = Math.max(
    epochFlipTokens,
    Math.floor(input?.epochHardCeilingTokens ?? DEFAULT_EPOCH_HARD_CEILING_TOKENS),
  );
  const epochOverlapTurns = Math.max(
    0,
    Math.floor(input?.epochOverlapTurns ?? DEFAULT_EPOCH_OVERLAP_TURNS),
  );
  const epochCostHorizonTurns = Math.max(
    1,
    Math.floor(input?.epochCostHorizonTurns ?? DEFAULT_EPOCH_COST_HORIZON_TURNS),
  );
  const cacheWriteReadRatio = Math.max(
    0,
    Number.isFinite(input?.cacheWriteReadRatio)
      ? (input!.cacheWriteReadRatio as number)
      : DEFAULT_CACHE_WRITE_READ_RATIO,
  );
  return Object.freeze({
    epochFlipTurns,
    epochFlipTokens,
    epochHardCeilingTokens,
    epochOverlapTurns,
    epochCostHorizonTurns,
    cacheWriteReadRatio,
  });
}

/**
 * 计算单轮对话的物理估算 Token（复用零依赖 `estimateCanvasTokens`）。
 */
export function estimateTurnTokens(userText: string | undefined, assistantText: string): number {
  const userTokens =
    userText !== undefined && userText.length > 0 ? estimateCanvasTokens(userText) : 0;
  const assistantTokens = assistantText.length > 0 ? estimateCanvasTokens(assistantText) : 0;
  return userTokens + assistantTokens;
}

/**
 * 纯函数物理 Cost Gate 数学评估器（便于独立单测与确定性审计）。
 */
export function evaluateEpochCostGate(input: {
  readonly turns: readonly EpochCommittedTurn[];
  readonly unpaidCacheDebt: number;
  readonly config: EpochFlipConfig;
  readonly inFlightFlip?: InFlightEpochFlip;
  readonly forceExternalTrigger?: boolean;
}): EpochCostGateEvaluation {
  const turnCount = input.turns.length;
  let totalTokens = 0;
  for (const turn of input.turns) {
    totalTokens += turn.estimatedTokens;
  }

  const keepCount = Math.min(turnCount, input.config.epochOverlapTurns);
  const evictableTurns = Math.max(0, turnCount - keepCount);
  let evictableTokens = 0;
  for (let i = 0; i < evictableTurns; i += 1) {
    evictableTokens += input.turns[i]!.estimatedTokens;
  }
  const keptOverlapTokens = Math.max(0, totalTokens - evictableTokens);

  // 若无可释放旧历史（evictableTurns === 0），不会发生窗口平移与前缀冷启动重写。
  const rewriteCost = evictableTurns > 0 ? keptOverlapTokens * input.config.cacheWriteReadRatio : 0;
  const projectedSavings = input.config.epochCostHorizonTurns * evictableTokens;
  const unpaidCacheDebt = Math.max(0, input.unpaidCacheDebt);
  const requiredThreshold = rewriteCost + unpaidCacheDebt;

  if (input.inFlightFlip !== undefined) {
    return Object.freeze({
      shouldFlip: false,
      reason: "flip_in_flight",
      turnCount,
      totalTokens,
      evictableTurns,
      evictableTokens,
      keptOverlapTokens,
      rewriteCost,
      projectedSavings,
      unpaidCacheDebt,
      requiredThreshold,
    });
  }

  // 1. 外部显式触发（例如跨夜长静默边界）：只要存在已提交轮次即无条件放行。
  if (input.forceExternalTrigger === true && turnCount > 0) {
    return Object.freeze({
      shouldFlip: true,
      reason: "external_trigger",
      turnCount,
      totalTokens,
      evictableTurns,
      evictableTokens,
      keptOverlapTokens,
      rewriteCost,
      projectedSavings,
      unpaidCacheDebt,
      requiredThreshold,
    });
  }

  // 2. 物理硬天花板：触达 `epochHardCeilingTokens` 无条件放行，直接绕过 Cost Gate。
  if (totalTokens >= input.config.epochHardCeilingTokens && turnCount > 0) {
    return Object.freeze({
      shouldFlip: true,
      reason: "hard_ceiling",
      turnCount,
      totalTokens,
      evictableTurns,
      evictableTokens,
      keptOverlapTokens,
      rewriteCost,
      projectedSavings,
      unpaidCacheDebt,
      requiredThreshold,
    });
  }

  // 3. 尚未触及常规评估水位（轮数与 Token 均低于阈值）：保持当前 Epoch 不翻页。
  const reachedEvalWatermark =
    turnCount >= input.config.epochFlipTurns || totalTokens >= input.config.epochFlipTokens;
  if (!reachedEvalWatermark) {
    return Object.freeze({
      shouldFlip: false,
      reason: "below_threshold",
      turnCount,
      totalTokens,
      evictableTurns,
      evictableTokens,
      keptOverlapTokens,
      rewriteCost,
      projectedSavings,
      unpaidCacheDebt,
      requiredThreshold,
    });
  }

  // 4. 虽达水位但不足以释放任何旧历史（例如总轮数 <= overlap）：无法通过翻页省出前缀。
  if (evictableTurns === 0 || evictableTokens <= 0) {
    return Object.freeze({
      shouldFlip: false,
      reason: "insufficient_evictable_turns",
      turnCount,
      totalTokens,
      evictableTurns,
      evictableTokens,
      keptOverlapTokens,
      rewriteCost,
      projectedSavings,
      unpaidCacheDebt,
      requiredThreshold,
    });
  }

  // 5. 纯物理 Cost Gate + 未偿缓存债务门控：仅当 G_save > C_rewrite + unpaidCacheDebt 时放行。
  if (projectedSavings > requiredThreshold) {
    return Object.freeze({
      shouldFlip: true,
      reason: "cost_gate_passed",
      turnCount,
      totalTokens,
      evictableTurns,
      evictableTokens,
      keptOverlapTokens,
      rewriteCost,
      projectedSavings,
      unpaidCacheDebt,
      requiredThreshold,
    });
  }

  return Object.freeze({
    shouldFlip: false,
    reason: "deferred_by_cost_gate",
    turnCount,
    totalTokens,
    evictableTurns,
    evictableTokens,
    keptOverlapTokens,
    rewriteCost,
    projectedSavings,
    unpaidCacheDebt,
    requiredThreshold,
  });
}
