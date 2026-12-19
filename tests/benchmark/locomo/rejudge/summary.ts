import { computeCohensKappa } from "../evaluator.js";
import { computeMcNemarTest, round4 } from "./metrics.js";
import { selectRepresentativeDisagreements } from "./sampling.js";
import {
  DEFAULT_DISAGREEMENT_SAMPLE_LIMIT,
  type DisagreementCase,
  type InterRaterAgreementEntry,
  type RejudgeQuestionKey,
  type RejudgeReport,
  type RejudgeTask,
  type RunRejudgeAccuracySummary,
} from "./types.js";
import {
  LOCOMO_ALL_CATEGORIES,
  type BenchmarkRunId,
  type JudgeVerdictRecord,
  type QaRunRecord,
} from "../types.js";

export interface RejudgeSummaryInput {
  readonly targetRuns: readonly BenchmarkRunId[];
  readonly tasks: readonly RejudgeTask[];
  readonly heteroVerdicts: ReadonlyMap<string, JudgeVerdictRecord>;
  readonly recordsByRun: ReadonlyMap<BenchmarkRunId, ReadonlyMap<string, QaRunRecord>>;
  readonly sampledQuestions: readonly RejudgeQuestionKey[];
  readonly seed: number;
}

export function buildRejudgeSummary(input: RejudgeSummaryInput) {
  const { targetRuns, tasks, heteroVerdicts, recordsByRun, sampledQuestions, seed } = input;

  // 1. 汇总主裁判 vs 异构裁判准确率对照表（分 Run 与 5 类别）。
  const accuracyComparison: RunRejudgeAccuracySummary[] = [];
  const interRaterAgreement: InterRaterAgreementEntry[] = [];
  const pooledPairs: {
    readonly primary: "CORRECT" | "WRONG";
    readonly secondary: "CORRECT" | "WRONG";
  }[] = [];
  const allDisagreements: DisagreementCase[] = [];

  for (const runId of targetRuns) {
    const runTasks = tasks.filter((t) => t.runId === runId);
    const std4Tasks = runTasks.filter((t) => t.record.categoryId !== 5);

    const calcRate = (
      items: readonly (typeof runTasks)[number][],
      pick: (t: (typeof runTasks)[number]) => "CORRECT" | "WRONG" | undefined,
    ): number | undefined => {
      const judged = items.map(pick).filter((v): v is "CORRECT" | "WRONG" => v !== undefined);
      if (judged.length === 0) return undefined;
      return round4(judged.filter((v) => v === "CORRECT").length / judged.length);
    };

    const primaryStd4 = calcRate(std4Tasks, (t) => t.record.primaryJudge?.verdict);
    const heteroStd4 = calcRate(std4Tasks, (t) => heteroVerdicts.get(t.key)?.verdict) ?? 0;
    const primaryAll5 = calcRate(runTasks, (t) => t.record.primaryJudge?.verdict);
    const heteroAll5 = calcRate(runTasks, (t) => heteroVerdicts.get(t.key)?.verdict) ?? 0;

    const catBreakdown = LOCOMO_ALL_CATEGORIES.map((category) => {
      const catTasks = runTasks.filter((t) => t.record.category === category);
      const pAcc = calcRate(catTasks, (t) => t.record.primaryJudge?.verdict);
      const hAcc = calcRate(catTasks, (t) => heteroVerdicts.get(t.key)?.verdict) ?? 0;
      return Object.freeze({
        category,
        count: catTasks.length,
        ...(pAcc !== undefined ? { primaryAcc: pAcc } : {}),
        heteroAcc: hAcc,
        ...(pAcc !== undefined ? { deltaAcc: round4(hAcc - pAcc) } : {}),
      });
    });

    accuracyComparison.push(
      Object.freeze({
        runId,
        sampledTotal: runTasks.length,
        sampledStandard4: std4Tasks.length,
        ...(primaryStd4 !== undefined
          ? {
              primaryStandard4Acc: primaryStd4,
              deltaStandard4Acc: round4(heteroStd4 - primaryStd4),
            }
          : {}),
        heteroStandard4Acc: heteroStd4,
        ...(primaryAll5 !== undefined
          ? { primaryAll5Acc: primaryAll5, deltaAll5Acc: round4(heteroAll5 - primaryAll5) }
          : {}),
        heteroAll5Acc: heteroAll5,
        byCategory: Object.freeze(catBreakdown),
      }),
    );

    // 2. 分 Run 计算裁判间一致率与 Cohen's kappa，并收集分歧案例。
    const runPairs: {
      readonly primary: "CORRECT" | "WRONG";
      readonly secondary: "CORRECT" | "WRONG";
    }[] = [];
    for (const t of runTasks) {
      const primary = t.record.primaryJudge;
      const hetero = heteroVerdicts.get(t.key);
      if (primary === undefined || hetero === undefined) continue;
      const pair = { primary: primary.verdict, secondary: hetero.verdict };
      runPairs.push(pair);
      pooledPairs.push(pair);

      if (primary.verdict !== hetero.verdict) {
        allDisagreements.push(
          Object.freeze({
            runId,
            qaId: t.record.qaId,
            sampleId: t.record.sampleId,
            category: t.record.category,
            recallTriggered: t.record.recallTriggered,
            question: t.record.question,
            ...(t.record.referenceAnswer !== undefined
              ? { referenceAnswer: t.record.referenceAnswer }
              : {}),
            ...(t.record.adversarialAnswer !== undefined
              ? { adversarialAnswer: t.record.adversarialAnswer }
              : {}),
            modelAnswer: t.record.modelAnswer,
            primaryVerdict: primary.verdict,
            primaryReason: primary.reason,
            heteroVerdict: hetero.verdict,
            heteroReason: hetero.reason,
          }),
        );
      }
    }

    const runKappa = computeCohensKappa(runPairs);
    interRaterAgreement.push(
      Object.freeze({
        scope: runId,
        sampleSize: runKappa.sampleSize,
        rawAgreementRate: runKappa.rawAgreementRate,
        cohensKappa: runKappa.cohensKappa,
        bothCorrect: runKappa.bothCorrect,
        bothWrong: runKappa.bothWrong,
        primaryOnlyCorrect: runKappa.primaryOnlyCorrect,
        heteroOnlyCorrect: runKappa.secondaryOnlyCorrect,
      }),
    );
  }

  const pooledKappa = computeCohensKappa(pooledPairs);
  interRaterAgreement.push(
    Object.freeze({
      scope: "ALL",
      sampleSize: pooledKappa.sampleSize,
      rawAgreementRate: pooledKappa.rawAgreementRate,
      cohensKappa: pooledKappa.cohensKappa,
      bothCorrect: pooledKappa.bothCorrect,
      bothWrong: pooledKappa.bothWrong,
      primaryOnlyCorrect: pooledKappa.primaryOnlyCorrect,
      heteroOnlyCorrect: pooledKappa.secondaryOnlyCorrect,
    }),
  );

  // 3. 配对 McNemar's Test（Run B vs Run A）：同时统计总体 4类/5类 及按 Run B recallTriggered 拆分。
  let pairedMcNemar: RejudgeReport["pairedMcNemar"];
  if (targetRuns.includes("A") && targetRuns.includes("B")) {
    const mapA = recordsByRun.get("A")!;
    const mapB = recordsByRun.get("B")!;
    const buildMcNemarBundle = (mode: "hetero" | "primary") => {
      const pairsAll5: {
        bCorrect: boolean;
        aCorrect: boolean;
        isStd4: boolean;
        recallTriggered: boolean;
      }[] = [];
      for (const q of sampledQuestions) {
        const recA = mapA.get(q.qaId);
        const recB = mapB.get(q.qaId);
        if (recA === undefined || recB === undefined) continue;
        const vA =
          mode === "hetero"
            ? heteroVerdicts.get(`A:${q.qaId}`)?.verdict
            : recA.primaryJudge?.verdict;
        const vB =
          mode === "hetero"
            ? heteroVerdicts.get(`B:${q.qaId}`)?.verdict
            : recB.primaryJudge?.verdict;
        if (vA === undefined || vB === undefined) continue;
        pairsAll5.push({
          aCorrect: vA === "CORRECT",
          bCorrect: vB === "CORRECT",
          isStd4: recB.categoryId !== 5,
          recallTriggered: recB.recallTriggered,
        });
      }
      if (pairsAll5.length === 0) return undefined;
      const std4 = pairsAll5.filter((p) => p.isStd4);
      return Object.freeze({
        standard4: computeMcNemarTest(std4),
        all5: computeMcNemarTest(pairsAll5),
        recallTriggeredTrueAll5: computeMcNemarTest(pairsAll5.filter((p) => p.recallTriggered)),
        recallTriggeredFalseAll5: computeMcNemarTest(pairsAll5.filter((p) => !p.recallTriggered)),
        recallTriggeredTrueStandard4: computeMcNemarTest(std4.filter((p) => p.recallTriggered)),
        recallTriggeredFalseStandard4: computeMcNemarTest(std4.filter((p) => !p.recallTriggered)),
      });
    };

    const heteroBundle = buildMcNemarBundle("hetero");
    const primaryBundle = buildMcNemarBundle("primary");
    if (heteroBundle !== undefined) {
      pairedMcNemar = Object.freeze({
        hetero: heteroBundle,
        ...(primaryBundle !== undefined ? { primary: primaryBundle } : {}),
      });
    }
  }

  const primaryCorrectHeteroWrong = allDisagreements.filter(
    (d) => d.primaryVerdict === "CORRECT",
  ).length;
  const primaryWrongHeteroCorrect = allDisagreements.filter(
    (d) => d.heteroVerdict === "CORRECT",
  ).length;
  const sampledCases = selectRepresentativeDisagreements(
    allDisagreements,
    DEFAULT_DISAGREEMENT_SAMPLE_LIMIT,
    seed,
  );

  return {
    accuracyComparison,
    interRaterAgreement,
    ...(pairedMcNemar !== undefined ? { pairedMcNemar } : {}),
    disagreementSummary: Object.freeze({
      totalDisagreements: allDisagreements.length,
      primaryCorrectHeteroWrong,
      primaryWrongHeteroCorrect,
      sampledCases,
    }),
  };
}
