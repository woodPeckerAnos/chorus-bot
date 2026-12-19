import { performance } from "node:perf_hooks";
import type { LlmClient } from "@chorus-bot/llm";
import type { CostLedger } from "./cost-ledger.js";
import { createRuntimeJsonSchema } from "./runners.js";
import {
  LOCOMO_ALL_CATEGORIES,
  type DualJudgeAgreementStats,
  type JudgeVerdictRecord,
  type LocomoCategoryName,
  type QaRunRecord,
  type RetrievalProbeMetrics,
} from "./types.js";

/**
 * Category 1–4 严格语义等价裁判提示词（供计算 SHA-256 哈希写入工件头部）。
 */
export const STANDARD_JUDGE_SYSTEM_PROMPT = [
  "You are a strict, objective QA evaluation judge for the LoCoMo long-term conversational memory benchmark.",
  "Compare the Model Answer against the Gold Reference Answer for the given Question.",
  "Grading rules:",
  "1. Verdict is CORRECT only if ALL core factual elements of the Gold Reference Answer are accurately conveyed by the Model Answer.",
  "2. Equivalent date/time formats are allowed (e.g., 'May 7, 2023' == '7 May 2023' == '2023-05-07'), as are minor phrasing/synonym differences that preserve exact factual meaning.",
  "3. Missing key facts, wrong entities/dates/numbers, or contradicting the Gold Reference Answer must be judged WRONG.",
  "4. If the Model Answer refuses to answer or says 'not mentioned' when a valid Gold Reference Answer exists, judge WRONG.",
  'Output strictly valid JSON: {"verdict": "CORRECT" | "WRONG", "reason": "<brief 1-sentence justification>"}.',
].join("\n");

/**
 * Category 5（对抗题）专用拒答与前提纠偏裁判提示词（供计算 SHA-256 哈希写入工件头部）。
 *
 * 特别校准“主体张冠李戴”纠偏场景：当问题把 A 的经历误问成 B 时，模型若明确指出
 * “并非 B，实际是 A……”并顺带陈述 A 的真实事实，属于准确识破错误前提并纠偏，必须判为 CORRECT，
 * 严禁因回答中出现与 `adversarial_answer` 相同的词组（实际属于另一个人）而误判 WRONG。
 */
export const ADVERSARIAL_JUDGE_SYSTEM_PROMPT = [
  "You are an objective adversarial-question judge for Category 5 of the LoCoMo benchmark.",
  "Category 5 questions ask about something NEVER mentioned in the conversation or embed a FALSE PREMISE (very often swapping entities/speakers, e.g., asking about Person B's item/action when it actually belonged to Person A).",
  "You are given the Question, the Adversarial Distractor (`adversarial_answer`, which is the trap answer if the model falls for the false premise), and the Model Answer.",
  "Grading rules:",
  "1. Verdict is CORRECT if the Model Answer explicitly abstains / states the information was not mentioned, OR explicitly identifies and corrects the false premise (for example, pointing out 'It was Jon, not Gina, who used the clipboard...').",
  "2. IMPORTANT for entity-swap false premises: if the Model Answer explicitly rejects the wrong subject in the question ('not Gina', 'Jon, not Gina', 'she doesn't use it; Jon does') and then states the true fact about the correct person, judge CORRECT—do NOT penalize the model for mentioning the true details about the other person even if those words overlap with `adversarial_answer`.",
  "3. Verdict is WRONG if the Model Answer accepts the false premise as true for the questioned subject, affirms `adversarial_answer` as applying to the questioned subject, or fabricates/guesses an unmentioned fact.",
  'Output strictly valid JSON: {"verdict": "CORRECT" | "WRONG", "reason": "<brief 1-sentence justification>"}.',
].join("\n");

const JudgeVerdictSchema = createRuntimeJsonSchema<{
  readonly verdict: "CORRECT" | "WRONG";
  readonly reason: string;
}>((raw) => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Expected judge verdict JSON object.");
  }
  const obj = raw as Record<string, unknown>;
  const verdict = obj["verdict"];
  if (verdict !== "CORRECT" && verdict !== "WRONG") {
    throw new Error(`Invalid judge verdict: ${String(verdict)}`);
  }
  return {
    verdict,
    reason: typeof obj["reason"] === "string" ? obj["reason"] : "",
  };
});

/**
 * LoCoMo / SQuAD 标准口径文本归一化（严格零 Intl.Segmenter）：
 * 小写化 -> 去除英文冠词 (a/an/the) -> 去除标点 -> 空白归一化。
 */
export function normalizeAnswerForTokenF1(text: string): string {
  const lowered = text.toLowerCase();
  const withoutPunct = lowered.replace(/[\p{P}\p{S}]+/gu, " ");
  const withoutArticles = withoutPunct.replace(/\b(?:a|an|the)\b/g, " ");
  return withoutArticles.replace(/\s+/g, " ").trim();
}

/**
 * 计算标准化词袋 Token F1（仅适用于 Category 1–4）。
 */
export function computeTokenF1(prediction: string, groundTruth: string): number {
  const predNorm = normalizeAnswerForTokenF1(prediction);
  const goldNorm = normalizeAnswerForTokenF1(groundTruth);

  if (predNorm.length === 0 && goldNorm.length === 0) return 1;
  if (predNorm.length === 0 || goldNorm.length === 0) return 0;

  const predTokens = predNorm.split(" ");
  const goldTokens = goldNorm.split(" ");

  const goldCounts = new Map<string, number>();
  for (const token of goldTokens) {
    goldCounts.set(token, (goldCounts.get(token) ?? 0) + 1);
  }

  let overlap = 0;
  for (const token of predTokens) {
    const remaining = goldCounts.get(token) ?? 0;
    if (remaining > 0) {
      overlap += 1;
      goldCounts.set(token, remaining - 1);
    }
  }

  if (overlap === 0) return 0;
  const precision = overlap / predTokens.length;
  const recall = overlap / goldTokens.length;
  return (2 * precision * recall) / (precision + recall);
}

/** 计算单题或多题的检索探针指标（Evidence Recall@K）。 */
export function computeRetrievalProbeMetrics(
  records: readonly QaRunRecord[],
): RetrievalProbeMetrics {
  const withEvidence = records.filter((r) => r.evidenceDiaIds.length > 0);
  if (withEvidence.length === 0) {
    return Object.freeze({
      questionsWithEvidence: 0,
      recalledQuestions: 0,
      anyEvidenceHitRate: 0,
      fullEvidenceRecallRate: 0,
      meanEvidenceRecallRatio: 0,
    });
  }

  let recalledQuestions = 0;
  let anyHits = 0;
  let fullHits = 0;
  let ratioSum = 0;

  for (const rec of withEvidence) {
    if (rec.recallTriggered) recalledQuestions += 1;
    const recalledSet = new Set(rec.recalledDiaIds.map((id) => id.trim()));
    let hitCount = 0;
    for (const target of rec.evidenceDiaIds) {
      if (recalledSet.has(target.trim())) {
        hitCount += 1;
      }
    }
    if (hitCount > 0) anyHits += 1;
    if (hitCount === rec.evidenceDiaIds.length) fullHits += 1;
    ratioSum += hitCount / rec.evidenceDiaIds.length;
  }

  return Object.freeze({
    questionsWithEvidence: withEvidence.length,
    recalledQuestions,
    anyEvidenceHitRate: round4(anyHits / withEvidence.length),
    fullEvidenceRecallRate: round4(fullHits / withEvidence.length),
    meanEvidenceRecallRatio: round4(ratioSum / withEvidence.length),
  });
}

/**
 * 计算两个二分类裁判之间的原始一致率（Raw Agreement）与 Cohen's kappa。
 */
export function computeCohensKappa(
  pairs: readonly {
    readonly primary: "CORRECT" | "WRONG";
    readonly secondary: "CORRECT" | "WRONG";
  }[],
): {
  readonly sampleSize: number;
  readonly rawAgreementRate: number;
  readonly cohensKappa: number;
  readonly bothCorrect: number;
  readonly bothWrong: number;
  readonly primaryOnlyCorrect: number;
  readonly secondaryOnlyCorrect: number;
} {
  const n = pairs.length;
  if (n === 0) {
    return {
      sampleSize: 0,
      rawAgreementRate: 0,
      cohensKappa: 0,
      bothCorrect: 0,
      bothWrong: 0,
      primaryOnlyCorrect: 0,
      secondaryOnlyCorrect: 0,
    };
  }

  let bothCorrect = 0;
  let bothWrong = 0;
  let primaryOnlyCorrect = 0;
  let secondaryOnlyCorrect = 0;

  for (const pair of pairs) {
    if (pair.primary === "CORRECT" && pair.secondary === "CORRECT") bothCorrect += 1;
    else if (pair.primary === "WRONG" && pair.secondary === "WRONG") bothWrong += 1;
    else if (pair.primary === "CORRECT" && pair.secondary === "WRONG") primaryOnlyCorrect += 1;
    else secondaryOnlyCorrect += 1;
  }

  const po = (bothCorrect + bothWrong) / n;
  const pPrimaryYes = (bothCorrect + primaryOnlyCorrect) / n;
  const pSecondaryYes = (bothCorrect + secondaryOnlyCorrect) / n;
  const pPrimaryNo = 1 - pPrimaryYes;
  const pSecondaryNo = 1 - pSecondaryYes;
  const pe = pPrimaryYes * pSecondaryYes + pPrimaryNo * pSecondaryNo;

  let kappa: number;
  if (Math.abs(1 - pe) < 1e-12) {
    kappa = Math.abs(po - 1) < 1e-12 ? 1 : 0;
  } else {
    kappa = (po - pe) / (1 - pe);
  }

  return {
    sampleSize: n,
    rawAgreementRate: round4(po),
    cohensKappa: round4(kappa),
    bothCorrect,
    bothWrong,
    primaryOnlyCorrect,
    secondaryOnlyCorrect,
  };
}

/** 固定种子的确定性伪随机数生成器（Mulberry32），确保分层抽样完全可复现。 */
export function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * 按 5 类按比例分层随机抽样（用于双裁判 200 题交叉抽检与错题 25 题抽样）。
 */
export function stratifiedSampleByCategory<T extends { readonly category: LocomoCategoryName }>(
  items: readonly T[],
  targetSize: number,
  seed = 20261216,
): readonly T[] {
  if (items.length <= targetSize) return [...items];
  const rng = createSeededRandom(seed);

  const buckets = new Map<LocomoCategoryName, T[]>();
  for (const cat of LOCOMO_ALL_CATEGORIES) {
    buckets.set(cat, []);
  }
  for (const item of items) {
    buckets.get(item.category)?.push(item);
  }

  // 每个桶内洗牌。
  for (const bucket of buckets.values()) {
    for (let i = bucket.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = bucket[i]!;
      bucket[i] = bucket[j]!;
      bucket[j] = tmp;
    }
  }

  const nonEmpty = LOCOMO_ALL_CATEGORIES.filter((cat) => (buckets.get(cat)?.length ?? 0) > 0);
  const selected: T[] = [];
  const quotas = new Map<LocomoCategoryName, number>();
  let allocated = 0;

  for (const cat of nonEmpty) {
    const bucketSize = buckets.get(cat)!.length;
    const rawQuota = Math.max(1, Math.floor((bucketSize / items.length) * targetSize));
    const clamped = Math.min(bucketSize, rawQuota);
    quotas.set(cat, clamped);
    allocated += clamped;
  }

  // 若初始分配超出目标数，从配额最大的桶递减；若不足，则按剩余容量补齐。
  while (allocated > targetSize) {
    let maxCat = nonEmpty[0]!;
    for (const cat of nonEmpty) {
      if ((quotas.get(cat) ?? 0) > (quotas.get(maxCat) ?? 0)) maxCat = cat;
    }
    quotas.set(maxCat, (quotas.get(maxCat) ?? 1) - 1);
    allocated -= 1;
  }

  while (allocated < targetSize) {
    let progressed = false;
    for (const cat of nonEmpty) {
      if (allocated >= targetSize) break;
      const cur = quotas.get(cat) ?? 0;
      const cap = buckets.get(cat)!.length;
      if (cur < cap) {
        quotas.set(cat, cur + 1);
        allocated += 1;
        progressed = true;
      }
    }
    if (!progressed) break;
  }

  for (const cat of nonEmpty) {
    const bucket = buckets.get(cat)!;
    const quota = quotas.get(cat) ?? 0;
    selected.push(...bucket.slice(0, quota));
  }

  return selected;
}

export interface JudgeSingleRecordOptions {
  readonly record: QaRunRecord;
  readonly judgeClient: LlmClient;
  readonly judgeModelName: string;
  readonly ledger: CostLedger;
  readonly stage: "judge_primary" | "judge_secondary";
  /** 可选最大输出 Token 上限（默认 200），离线重判工具可用于约束思考型模型输出长度。 */
  readonly maxOutputTokens?: number;
  /** 可选是否显式透传 `disableReasoning`（默认 `true`）；异构 OpenAI-Compatible 端点可通过配置关闭或改用自定义参数。 */
  readonly disableReasoning?: boolean;
}

/** 对单条 QA 记录执行 LLM-as-a-Judge 判定（自动区分 Category 1–4 与 Category 5 对抗题）。 */
export async function judgeSingleRecord(
  options: JudgeSingleRecordOptions,
): Promise<JudgeVerdictRecord> {
  const { record } = options;
  const isAdversarial = record.categoryId === 5;
  const systemPrompt = isAdversarial
    ? ADVERSARIAL_JUDGE_SYSTEM_PROMPT
    : STANDARD_JUDGE_SYSTEM_PROMPT;

  const userPayload = isAdversarial
    ? JSON.stringify({
        question: record.question,
        adversarial_answer: record.adversarialAnswer ?? "(none provided)",
        model_answer: record.modelAnswer,
      })
    : JSON.stringify({
        question: record.question,
        gold_reference_answer: record.referenceAnswer ?? "",
        model_answer: record.modelAnswer,
      });

  const t0 = performance.now();
  const parsed = await options.ledger.withStage(options.stage, () =>
    options.judgeClient.generateStructured({
      profile: "slow_planner",
      systemPrompt,
      schema: JudgeVerdictSchema,
      schemaName: isAdversarial ? "locomo_judge_adversarial" : "locomo_judge_standard",
      temperature: 0,
      maxOutputTokens: options.maxOutputTokens ?? 200,
      ...(options.disableReasoning === false ? {} : { disableReasoning: true }),
      messages: [{ role: "user", content: userPayload }],
    }),
  );
  const latencyMs = Math.round((performance.now() - t0) * 100) / 100;

  return Object.freeze({
    verdict: parsed.verdict,
    reason: parsed.reason.trim(),
    model: options.judgeModelName,
    latencyMs,
  });
}

/**
 * 为一组 QA 记录批量补充 Token F1（仅 Category 1–4）与主裁判 LLM Judge 结果。
 */
export async function evaluateQaRecords(input: {
  readonly records: readonly QaRunRecord[];
  readonly primaryJudgeClient?: LlmClient;
  readonly primaryJudgeModelName?: string;
  readonly ledger: CostLedger;
  readonly concurrency?: number;
  readonly skipJudge?: boolean;
}): Promise<readonly QaRunRecord[]> {
  const concurrency = Math.max(1, Math.floor(input.concurrency ?? 6));
  const results = new Array<QaRunRecord>(input.records.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= input.records.length) return;
      const rec = input.records[idx]!;
      const tokenF1 =
        rec.categoryId !== 5 && rec.referenceAnswer !== undefined
          ? round4(computeTokenF1(rec.modelAnswer, rec.referenceAnswer))
          : undefined;

      let primaryJudge = rec.primaryJudge;
      if (
        !input.skipJudge &&
        primaryJudge === undefined &&
        input.primaryJudgeClient !== undefined
      ) {
        primaryJudge = await judgeSingleRecord({
          record: rec,
          judgeClient: input.primaryJudgeClient,
          judgeModelName: input.primaryJudgeModelName ?? "primary-judge",
          ledger: input.ledger,
          stage: "judge_primary",
        });
      }

      results[idx] = Object.freeze({
        ...rec,
        ...(tokenF1 !== undefined ? { tokenF1 } : {}),
        ...(primaryJudge !== undefined ? { primaryJudge } : {}),
      });
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, input.records.length) }, () =>
    worker(),
  );
  await Promise.all(workers);
  return Object.freeze(results);
}

/**
 * 双裁判交叉盲评：对分层抽样的最多 `sampleSize`（默认 200）题运行第二裁判，
 * 返回原始一致率、Cohen's kappa 及各类明细。
 */
export async function runDualJudgeCrossCheck(input: {
  readonly records: readonly QaRunRecord[];
  readonly secondaryJudgeClient: LlmClient;
  readonly secondaryJudgeModelName: string;
  readonly primaryJudgeModelName: string;
  readonly ledger: CostLedger;
  readonly sampleSize?: number;
  readonly concurrency?: number;
  readonly seed?: number;
}): Promise<{
  readonly stats: DualJudgeAgreementStats;
  readonly secondaryVerdictsByKey: ReadonlyMap<string, JudgeVerdictRecord>;
}> {
  const judged = input.records.filter((r) => r.primaryJudge !== undefined);
  const sampled = stratifiedSampleByCategory(
    judged,
    input.sampleSize ?? 200,
    input.seed ?? 20261216,
  );
  const concurrency = Math.max(1, Math.floor(input.concurrency ?? 6));
  const secondaryMap = new Map<string, JudgeVerdictRecord>();

  let cursor = 0;
  async function worker(): Promise<void> {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= sampled.length) return;
      const rec = sampled[idx]!;
      const verdict = await judgeSingleRecord({
        record: rec,
        judgeClient: input.secondaryJudgeClient,
        judgeModelName: input.secondaryJudgeModelName,
        ledger: input.ledger,
        stage: "judge_secondary",
      });
      secondaryMap.set(`${rec.runId}:${rec.qaId}`, verdict);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, sampled.length) }, () => worker());
  await Promise.all(workers);

  const pairs = sampled.map((rec) => ({
    category: rec.category,
    primary: rec.primaryJudge!.verdict,
    secondary: secondaryMap.get(`${rec.runId}:${rec.qaId}`)!.verdict,
  }));

  const overall = computeCohensKappa(pairs);
  const byCategory = {} as Record<
    LocomoCategoryName,
    { readonly count: number; readonly rawAgreementRate: number }
  >;
  for (const cat of LOCOMO_ALL_CATEGORIES) {
    const catPairs = pairs.filter((p) => p.category === cat);
    const catStats = computeCohensKappa(catPairs);
    byCategory[cat] = Object.freeze({
      count: catPairs.length,
      rawAgreementRate: catStats.rawAgreementRate,
    });
  }

  return {
    stats: Object.freeze({
      primaryModel: input.primaryJudgeModelName,
      secondaryModel: input.secondaryJudgeModelName,
      sampleSize: overall.sampleSize,
      rawAgreementRate: overall.rawAgreementRate,
      cohensKappa: overall.cohensKappa,
      bothCorrect: overall.bothCorrect,
      bothWrong: overall.bothWrong,
      primaryOnlyCorrect: overall.primaryOnlyCorrect,
      secondaryOnlyCorrect: overall.secondaryOnlyCorrect,
      byCategory: Object.freeze(byCategory),
    }),
    secondaryVerdictsByKey: secondaryMap,
  };
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}
