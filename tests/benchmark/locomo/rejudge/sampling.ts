import { createSeededRandom } from "../evaluator.js";
import {
  DEFAULT_DISAGREEMENT_SAMPLE_LIMIT,
  DEFAULT_REJUDGE_SEED,
  type DisagreementCase,
  type RejudgeQuestionKey,
} from "./types.js";
import { LOCOMO_ALL_CATEGORIES } from "../types.js";

/**
 * 最大余额法（Hamilton method）按比例整数配额分配。
 * 保证所有桶配额之和严格等于 `min(targetTotal, sum(capacities))`，
 * 且在 `targetTotal >= nonEmptyCount` 时每个非空桶至少获得 1 个配额。
 */
function allocateProportionalQuotas(capacities: readonly number[], targetTotal: number): number[] {
  const totalCap = capacities.reduce((sum, c) => sum + c, 0);
  const clampedTarget = Math.max(0, Math.min(totalCap, Math.floor(targetTotal)));
  if (clampedTarget === 0) return capacities.map(() => 0);

  const nonEmptyIndices = capacities
    .map((cap, idx) => ({ cap, idx }))
    .filter((entry) => entry.cap > 0);
  const ensureMinOne = clampedTarget >= nonEmptyIndices.length;

  const quotas = capacities.map(() => 0);
  const remainders: { idx: number; frac: number }[] = [];
  let allocated = 0;

  for (const { cap, idx } of nonEmptyIndices) {
    const exact = (cap / totalCap) * clampedTarget;
    let base = Math.floor(exact);
    if (ensureMinOne && base < 1) {
      base = 1;
    }
    base = Math.min(cap, base);
    quotas[idx] = base;
    allocated += base;
    remainders.push({ idx, frac: exact - Math.floor(exact) });
  }

  // 若因保底至少 1 个导致超出目标数，从配额 > 1 且小数部分最小的桶回退。
  if (allocated > clampedTarget) {
    const shrinkOrder = [...remainders].sort((a, b) => a.frac - b.frac || a.idx - b.idx);
    while (allocated > clampedTarget) {
      let shrunk = false;
      for (const item of shrinkOrder) {
        if (allocated <= clampedTarget) break;
        if ((quotas[item.idx] ?? 0) > 1) {
          quotas[item.idx] = (quotas[item.idx] ?? 0) - 1;
          allocated -= 1;
          shrunk = true;
        }
      }
      if (!shrunk) break;
    }
  }

  // 若仍有剩余配额，按最大余数降序分配到未满桶。
  if (allocated < clampedTarget) {
    const growOrder = [...remainders].sort((a, b) => b.frac - a.frac || a.idx - b.idx);
    while (allocated < clampedTarget) {
      let grew = false;
      for (const item of growOrder) {
        if (allocated >= clampedTarget) break;
        if ((quotas[item.idx] ?? 0) < (capacities[item.idx] ?? 0)) {
          quotas[item.idx] = (quotas[item.idx] ?? 0) + 1;
          allocated += 1;
          grew = true;
        }
      }
      if (!grew) break;
    }
  }

  return quotas;
}

/**
 * 确定性二维分层抽样：按 5 个类别（`cat 1–5`）与各对话（`sampleId`）双维度严格等比抽样。
 *
 * 抽样粒度为唯一题号 `qaId`：先在共享题目池中抽取目标 `qaId` 集合，再将其同时映射到
 * `--runs` 指定的全部对照组（如 Run 0 / A / B），从而保证 Run B vs Run A 的配对 McNemar 检验
 * 在完全一致的题目集合上 100% 精确配对。
 */
export function stratifiedSampleQuestions(
  questions: readonly RejudgeQuestionKey[],
  sampleSize: number | "all",
  seed = DEFAULT_REJUDGE_SEED,
): readonly RejudgeQuestionKey[] {
  // 先做确定性字典序归一化，消除文件系统 readdir 顺序对抽样结果的影响。
  const canonical = [...questions].sort(
    (a, b) =>
      a.sampleId.localeCompare(b.sampleId) || a.index - b.index || a.qaId.localeCompare(b.qaId),
  );
  if (sampleSize === "all" || sampleSize >= canonical.length) {
    return Object.freeze(canonical);
  }

  const rng = createSeededRandom(seed);
  const byCategory = LOCOMO_ALL_CATEGORIES.map((category) =>
    canonical.filter((q) => q.category === category),
  );
  const catQuotas = allocateProportionalQuotas(
    byCategory.map((list) => list.length),
    sampleSize,
  );

  const selected: RejudgeQuestionKey[] = [];
  for (let catIdx = 0; catIdx < LOCOMO_ALL_CATEGORIES.length; catIdx += 1) {
    const catQuestions = byCategory[catIdx]!;
    const catQuota = catQuotas[catIdx] ?? 0;
    if (catQuota <= 0 || catQuestions.length === 0) continue;

    // 同一类别内再按对话 sampleId 分桶并等比分配配额，桶内确定性洗牌。
    const convIds = [...new Set(catQuestions.map((q) => q.sampleId))].sort((a, b) =>
      a.localeCompare(b),
    );
    const convBuckets = convIds.map((sampleId) => {
      const bucket = catQuestions.filter((q) => q.sampleId === sampleId);
      for (let i = bucket.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rng() * (i + 1));
        const tmp = bucket[i]!;
        bucket[i] = bucket[j]!;
        bucket[j] = tmp;
      }
      return bucket;
    });

    const convQuotas = allocateProportionalQuotas(
      convBuckets.map((b) => b.length),
      catQuota,
    );
    for (let c = 0; c < convBuckets.length; c += 1) {
      const q = convQuotas[c] ?? 0;
      if (q > 0) {
        selected.push(...convBuckets[c]!.slice(0, q));
      }
    }
  }

  selected.sort(
    (a, b) =>
      a.sampleId.localeCompare(b.sampleId) || a.index - b.index || a.qaId.localeCompare(b.qaId),
  );
  return Object.freeze(selected);
}

/** 平衡抽取最多 `limit`（默认 15）条主裁判与异构裁判判定相反的代表性案例，便于人工核查偏差方向。 */
export function selectRepresentativeDisagreements(
  disagreements: readonly DisagreementCase[],
  limit = DEFAULT_DISAGREEMENT_SAMPLE_LIMIT,
  seed = DEFAULT_REJUDGE_SEED,
): readonly DisagreementCase[] {
  if (disagreements.length <= limit) return Object.freeze([...disagreements]);
  const rng = createSeededRandom(seed ^ 0x51a3c9);
  const shuffle = <T>(items: readonly T[]): T[] => {
    const arr = [...items];
    for (let i = arr.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = arr[i]!;
      arr[i] = arr[j]!;
      arr[j] = tmp;
    }
    return arr;
  };

  // 双向交替抽取，确保两类相反分歧（主判对/异构判错 vs 主判错/异构判对）在样本中均衡呈现。
  const primaryYes = shuffle(disagreements.filter((d) => d.primaryVerdict === "CORRECT"));
  const heteroYes = shuffle(disagreements.filter((d) => d.heteroVerdict === "CORRECT"));
  const picked: DisagreementCase[] = [];
  let pIdx = 0;
  let hIdx = 0;
  while (picked.length < limit && (pIdx < primaryYes.length || hIdx < heteroYes.length)) {
    if (pIdx < primaryYes.length) {
      picked.push(primaryYes[pIdx]!);
      pIdx += 1;
    }
    if (picked.length < limit && hIdx < heteroYes.length) {
      picked.push(heteroYes[hIdx]!);
      hIdx += 1;
    }
  }
  return Object.freeze(picked);
}
