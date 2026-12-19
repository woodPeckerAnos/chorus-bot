/**
 * Benchmark golden-set 准备流程模块入口。
 *
 * 导出 `prepareGoldenSet` 与相关公共类型，串联匿名化、候选切片、场景构造、报告生成与
 * 选择结果输出。各阶段实现及常量分别位于 `./prepare/` 下的 `anonymize.ts`、`signals.ts`、
 * `candidates.ts`、`scenarios.ts`、`synthetic.ts`、`report.ts` 与 `constants.ts`。
 */
import {
  BENCHMARK_CATEGORIES,
  validateScenario,
  type BenchmarkCategory,
  type BenchmarkScenario,
} from "./schema.js";
import { groupQqConversations, type QqSourceData } from "./qq-logs.js";
import { createQqAnonymizer } from "./prepare/anonymize.js";
import {
  eligible,
  sliceQqConversations,
  sourceTurnKey,
  type SliceCandidate,
} from "./prepare/candidates.js";
import {
  CATEGORY_REPLAY_BUDGET_MS,
  DEFAULT_CATEGORY_QUOTAS,
  DEFAULT_REAL_CAPS,
  MAX_REPLAY_BUDGET_MS,
  NEED_MAX_REPLAY_BUDGET_MS,
  type RealCapKey,
} from "./prepare/constants.js";
import { makeSelectionReport } from "./prepare/report.js";
import { buildHoldProbeScenarios, buildRealScenario } from "./prepare/scenarios.js";
import { buildSyntheticScenario } from "./prepare/synthetic.js";

export {
  ALLOWED_REQUIRED_CAPABILITIES,
  DEFAULT_CATEGORY_QUOTAS,
  DEFAULT_REAL_CAPS,
  type RealCapKey,
} from "./prepare/constants.js";
export {
  createQqAnonymizer,
  hasObviousSensitiveContent,
  loadOrCreateAnonymizationKey,
  maskQqText,
  type MaskedQqText,
  type QqAnonymizer,
} from "./prepare/anonymize.js";
export {
  classifyIntentCues,
  preemptIntent,
  type IntentCues,
} from "./prepare/signals.js";
export {
  sliceQqConversations,
  type SliceCandidate,
  type SliceOptions,
  type SliceResult,
  type SliceStats,
} from "./prepare/candidates.js";
export { buildHoldProbeScenarios } from "./prepare/scenarios.js";
export { percentile } from "./prepare/report.js";

export interface PrepareGoldenOptions {
  readonly sources: readonly QqSourceData[];
  readonly salt: Buffer;
  readonly quotas?: Readonly<Record<BenchmarkCategory, number>>;
  /** 每类最多选用的真实候选数；缺省时真实候选优先填满配额。 */
  readonly realCaps?: Readonly<Partial<Record<RealCapKey, number>>>;
  readonly includePrivate?: boolean;
  readonly allowSynthetic?: boolean;
}

export interface PreparedGoldenSet {
  readonly scenarios: readonly BenchmarkScenario[];
  readonly goldenJsonl: string;
  readonly selection: Readonly<Record<string, unknown>>;
  readonly selectionJson: string;
}

export function prepareGoldenSet(options: PrepareGoldenOptions): PreparedGoldenSet {
  const quotas = options.quotas ?? DEFAULT_CATEGORY_QUOTAS;
  for (const category of BENCHMARK_CATEGORIES) {
    const quota = quotas[category];
    if (!Number.isSafeInteger(quota) || quota < 0) throw new Error(`非法 ${category} quota`);
  }
  const realCaps = options.realCaps ?? DEFAULT_REAL_CAPS;
  const anonymizer = createQqAnonymizer(options.salt);
  const conversations = groupQqConversations(options.sources);
  const sliced = sliceQqConversations(conversations, {
    includePrivate: options.includePrivate === true,
  });
  const selected: { candidate: SliceCandidate; category: BenchmarkCategory }[] = [];
  const usedSourceTurns = new Set<string>();
  const conversationCounts = new Map<string, number>();
  const eligibleCounts = Object.fromEntries(BENCHMARK_CATEGORIES.map((category) => [category, 0]));

  // Allocate scarce signatures first so a recall/preemption window is not consumed as a generic burst.
  const selectionOrder: readonly BenchmarkCategory[] = [
    "preempt",
    "memory",
    "noise",
    "idle",
    "intent",
    "burst",
  ];
  const selectFromPool = (
    pool: readonly SliceCandidate[],
    category: BenchmarkCategory,
    wanted: number,
    maxBudgetMs = MAX_REPLAY_BUDGET_MS,
  ): number => {
    const categoryConversationCounts = new Map<string, number>();
    let cap = 1;
    let budgetMs = CATEGORY_REPLAY_BUDGET_MS[category];
    let count = 0;
    while (count < wanted) {
      let best: { candidate: SliceCandidate; adjusted: number } | undefined;
      let overBudgetExists = false;
      for (const candidate of pool) {
        if (selected.some((item) => item.candidate.key === candidate.key)) continue;
        if ((categoryConversationCounts.get(candidate.conversationKey) ?? 0) >= cap) continue;
        const refs = candidate.turns.map(sourceTurnKey);
        if (refs.some((ref) => usedSourceTurns.has(ref))) continue;
        if (candidate.estimatedReplayMs > budgetMs) {
          overBudgetExists = true;
          continue;
        }
        const adjusted =
          candidate.scores[category] * 1_000 -
          (conversationCounts.get(candidate.conversationKey) ?? 0) * 7 -
          (categoryConversationCounts.get(candidate.conversationKey) ?? 0) * 25;
        if (
          best === undefined ||
          adjusted > best.adjusted ||
          (adjusted === best.adjusted && candidate.key < best.candidate.key)
        ) {
          best = { candidate, adjusted };
        }
      }
      if (best === undefined) {
        // 先放宽时间预算，再放宽每会话配额：紧凑窗口优先于会话分散。
        if (overBudgetExists && budgetMs < maxBudgetMs) {
          budgetMs += 30_000;
          continue;
        }
        cap += 1;
        if (cap > wanted) break;
        continue;
      }
      selected.push({ candidate: best.candidate, category });
      for (const turn of best.candidate.turns) usedSourceTurns.add(sourceTurnKey(turn));
      categoryConversationCounts.set(
        best.candidate.conversationKey,
        (categoryConversationCounts.get(best.candidate.conversationKey) ?? 0) + 1,
      );
      conversationCounts.set(
        best.candidate.conversationKey,
        (conversationCounts.get(best.candidate.conversationKey) ?? 0) + 1,
      );
      count += 1;
    }
    return count;
  };

  // intent 必须同时覆盖“隐式真需求”和“领域词吐槽假阳性”，否则该类别测不到工具路由。
  const intentStrata: Record<string, number> = {};
  const intentPool = sliced.candidates.filter((candidate) => eligible(candidate, "intent"));
  eligibleCounts.intent = intentPool.length;
  const needPool = intentPool.filter((candidate) => candidate.toolCueCount > 0);
  const falsePositivePool = intentPool.filter(
    (candidate) => candidate.toolCueCount === 0 && candidate.topicOnlyCount > 0,
  );
  const needWanted = Math.ceil(quotas.intent / 2);
  const falsePositiveWanted = quotas.intent - needWanted;
  for (const category of selectionOrder) {
    if (category === "intent") {
      // 仍不足的名额留给同时含两类样本的合成模板，不用既无工具线索也无领域词的普通对话凑数。
      const needReal = selectFromPool(
        needPool,
        category,
        Math.min(needWanted, realCaps.intentNeed ?? needWanted),
        NEED_MAX_REPLAY_BUDGET_MS,
      );
      const falsePositiveReal = selectFromPool(
        falsePositivePool,
        category,
        Math.min(falsePositiveWanted, realCaps.intentFalsePositive ?? falsePositiveWanted),
      );
      Object.assign(intentStrata, {
        needWanted,
        falsePositiveWanted,
        needReal,
        falsePositiveReal,
        eligibleNeed: needPool.length,
        eligibleFalsePositive: falsePositivePool.length,
      });
      continue;
    }
    const pool = sliced.candidates.filter((candidate) => eligible(candidate, category));
    eligibleCounts[category] = pool.length;
    selectFromPool(
      pool,
      category,
      Math.min(quotas[category], realCaps[category] ?? quotas[category]),
    );
  }

  const scenarios: BenchmarkScenario[] = [];
  const byCategory = Object.fromEntries(
    BENCHMARK_CATEGORIES.map((category) => [category, { "qqbot-dsh": 0, synthetic: 0 }]),
  ) as Record<BenchmarkCategory, Record<"qqbot-dsh" | "synthetic", number>>;
  for (const category of BENCHMARK_CATEGORIES) {
    const real = selected.filter((item) => item.category === category);
    real.forEach((item, index) => {
      scenarios.push(buildRealScenario(item.candidate, category, index + 1, anonymizer));
      byCategory[category]["qqbot-dsh"] += 1;
    });
    const missing = quotas[category] - real.length;
    if (missing > 0 && options.allowSynthetic === false) {
      throw new Error(`${category} 真实候选不足：需要 ${quotas[category]}，只有 ${real.length}`);
    }
    for (let index = 1; index <= missing; index += 1) {
      scenarios.push(buildSyntheticScenario(category, index, anonymizer));
      byCategory[category].synthetic += 1;
    }
  }
  // HOLD 探针是配额之外的固定受控切片；每次 prepare 都追加，避免重建黄金集时丢失。
  const holdProbes = buildHoldProbeScenarios();
  scenarios.push(...holdProbes);
  byCategory.intent.synthetic += holdProbes.length;
  for (const scenario of scenarios) validateScenario(scenario, scenario.scenarioId);
  const goldenJsonl = `${scenarios.map((scenario) => JSON.stringify(scenario)).join("\n")}\n`;
  const selection = makeSelectionReport(
    options.sources,
    conversations,
    scenarios,
    byCategory,
    eligibleCounts,
    sliced.stats,
    goldenJsonl,
    quotas,
    realCaps,
    intentStrata,
  );
  return {
    scenarios,
    goldenJsonl,
    selection,
    selectionJson: `${JSON.stringify(selection, null, 2)}\n`,
  };
}
