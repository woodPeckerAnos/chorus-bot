/**
 * LoCoMo 报告模块入口。
 *
 * 导出报告构建、汇总与写盘函数，负责将 run artifact 与评分结果组装为结构化报告。
 * Markdown 渲染与错误解剖输出位于 `./reporter/markdown.ts`。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { calculateUsdCost, computePercentile, DEFAULT_PRICING_TABLE } from "./cost-ledger.js";
import {
  ADVERSARIAL_JUDGE_SYSTEM_PROMPT,
  computeRetrievalProbeMetrics,
  STANDARD_JUDGE_SYSTEM_PROMPT,
} from "./evaluator.js";
import {
  QA_SYSTEM_PROMPT,
  RUN_B_HOP2_SYSTEM_PROMPT,
  RUN_B_ROUTER_SYSTEM_PROMPT,
  sha256Hex,
} from "./runners.js";
import { buildErrorAutopsyMarkdown, formatLocomoReportMarkdown } from "./reporter/markdown.js";
import {
  LOCOMO_ALL_CATEGORIES,
  type BenchmarkRunId,
  type CategoryMetricSummary,
  type ConsolidateMode,
  type ConversationRunArtifact,
  type DualJudgeAgreementStats,
  type LocomoBenchmarkReport,
  type ModelPricingTable,
  type QaRunRecord,
  type RunAggregateSummary,
} from "./types.js";

export { buildErrorAutopsyMarkdown, formatLocomoReportMarkdown };
export { LOCOMO_STANDARD_CATEGORIES } from "./types.js";

export interface BuildReportOptions {
  readonly runTag: string;
  readonly dataPath: string;
  readonly totalConversationsInDataset: number;
  readonly runs: readonly BenchmarkRunId[];
  readonly consolidateMode: ConsolidateMode;
  readonly topK: number;
  readonly temperature: number;
  readonly qaModel: string;
  readonly embedModel: string;
  readonly primaryJudgeModel: string;
  readonly secondaryJudgeModel?: string;
  readonly artifacts: readonly ConversationRunArtifact[];
  readonly pricingTable?: ModelPricingTable;
  readonly dualJudgeAgreement?: DualJudgeAgreementStats;
  readonly errorAutopsySamplePath?: string;
}

/**
 * 完全基于落盘的原始 `ConversationRunArtifact` JSON 工件自动汇总评测报告（禁止手写拼数）。
 */
export function buildReportFromArtifacts(options: BuildReportOptions): LocomoBenchmarkReport {
  const pricing = options.pricingTable ?? DEFAULT_PRICING_TABLE;
  const conversationIdSet = new Set<string>();
  for (const art of options.artifacts) {
    conversationIdSet.add(art.sampleId);
  }
  const conversationIds = [...conversationIdSet];

  // 按 runId 分组工件，计算各对照组完整指标与全链路成本账单。
  const runSummaries: RunAggregateSummary[] = [];
  const costProjection10Conversations: {
    readonly runId: BenchmarkRunId;
    readonly observedConversations: number;
    readonly observedUsd: number;
    readonly projected10ConvUsd: number;
    readonly observedTotalTokens: number;
    readonly projected10ConvTokens: number;
  }[] = [];

  for (const runId of options.runs) {
    const runArtifacts = options.artifacts.filter((a) => a.runId === runId);
    if (runArtifacts.length === 0) continue;

    const allRecords: QaRunRecord[] = [];
    for (const art of runArtifacts) {
      allRecords.push(...art.records);
    }

    const standard4Records = allRecords.filter((r) => r.categoryId !== 5);
    const byCategory: CategoryMetricSummary[] = LOCOMO_ALL_CATEGORIES.map((category) => {
      const catRecords = allRecords.filter((r) => r.category === category);
      const f1Records = catRecords.filter((r) => r.tokenF1 !== undefined);
      const judgedRecords = catRecords.filter((r) => r.primaryJudge !== undefined);
      const correctCount = judgedRecords.filter(
        (r) => r.primaryJudge?.verdict === "CORRECT",
      ).length;

      return Object.freeze({
        category,
        count: catRecords.length,
        ...(category !== "adversarial" && f1Records.length > 0
          ? { meanTokenF1: round4(mean(f1Records.map((r) => r.tokenF1!))) }
          : {}),
        ...(judgedRecords.length > 0
          ? { judgeAccuracy: round4(correctCount / judgedRecords.length) }
          : {}),
        judgedCount: judgedRecords.length,
      });
    });

    // 4 类汇总（不含对抗）与 5 类全量汇总（含对抗，强制双汇总输出）。
    const stdF1List = standard4Records
      .filter((r) => r.tokenF1 !== undefined)
      .map((r) => r.tokenF1!);
    const stdJudged = standard4Records.filter((r) => r.primaryJudge !== undefined);
    const stdCorrect = stdJudged.filter((r) => r.primaryJudge?.verdict === "CORRECT").length;

    const allJudged = allRecords.filter((r) => r.primaryJudge !== undefined);
    const allCorrect = allJudged.filter((r) => r.primaryJudge?.verdict === "CORRECT").length;

    // 检索探针（Run A & Run B）。
    const retrievalProbe =
      runId === "A" || runId === "B" ? computeRetrievalProbeMetrics(allRecords) : undefined;

    // Run B 内部 V2 运行态观测指标。
    let v2RuntimeMetrics: RunAggregateSummary["v2RuntimeMetrics"];
    if (runId === "B") {
      const triggeredCount = allRecords.filter((r) => r.recallTriggered).length;
      const hop2Count = allRecords.filter((r) => r.recallHops >= 2).length;
      const literalFallbackCount = allRecords.reduce((sum, r) => sum + r.literalFallbackCount, 0);

      const canvasStatsList = runArtifacts
        .map((a) => a.ingestion?.v2CanvasStats)
        .filter((s): s is NonNullable<typeof s> => s !== undefined);
      const totalCompactCount = canvasStatsList.reduce((sum, s) => sum + s.compactCount, 0);
      const totalHardLimitBreaches = canvasStatsList.reduce(
        (sum, s) => sum + s.hardLimitBreaches,
        0,
      );
      const meanFinalCanvasChars =
        canvasStatsList.length > 0
          ? Math.round(mean(canvasStatsList.map((s) => s.finalCanvasChars)))
          : 0;
      const meanFinalCanvasTokens =
        canvasStatsList.length > 0
          ? Math.round(
              mean(
                canvasStatsList.map(
                  (s) => s.finalCanvasTokens ?? Math.ceil(s.finalCanvasChars / 4),
                ),
              ),
            )
          : 0;
      const totalConsolidations = canvasStatsList.reduce(
        (sum, s) => sum + s.totalConsolidations,
        0,
      );
      const totalStable = canvasStatsList.reduce((sum, s) => sum + s.sha256StableCount, 0);
      const inPlaceShrinkRetryTriggered = canvasStatsList.reduce(
        (sum, s) => sum + (s.inPlaceShrinkRetryTriggered ?? s.safetyValveRetryCount ?? 0),
        0,
      );
      const inPlaceShrinkRetryRescued = canvasStatsList.reduce(
        (sum, s) => sum + (s.inPlaceShrinkRetryRescued ?? s.safetyValveRescuedCount ?? 0),
        0,
      );
      const safetyValveForkRescued = canvasStatsList.reduce(
        (sum, s) => sum + (s.safetyValveForkRescued ?? s.safetyValveForkCount ?? 0),
        0,
      );
      const safetyValveForkTriggered = canvasStatsList.reduce(
        (sum, s) =>
          sum +
          (s.safetyValveForkTriggered ?? s.safetyValveForkRescued ?? s.safetyValveForkCount ?? 0),
        0,
      );
      const chapterCount = canvasStatsList.reduce((sum, s) => sum + (s.chapterCount ?? 0), 0);
      const voluntaryForkCount = canvasStatsList.reduce(
        (sum, s) => sum + (s.voluntaryForkCount ?? 0),
        0,
      );
      const safetyValveForkCount = safetyValveForkRescued;
      const outcomeBreakdown = Object.freeze({
        applied: canvasStatsList.reduce(
          (sum, s) => sum + (s.appliedCount ?? s.sha256ChangedCount),
          0,
        ),
        intentionalNoOp: canvasStatsList.reduce(
          (sum, s) => sum + (s.intentionalNoOpCount ?? s.sha256StableCount),
          0,
        ),
        hardLimitRollback: canvasStatsList.reduce(
          (sum, s) => sum + (s.hardLimitRollbackCount ?? 0),
          0,
        ),
        replaceMiss: canvasStatsList.reduce((sum, s) => sum + (s.replaceMissCount ?? 0), 0),
        schemaFallback: canvasStatsList.reduce((sum, s) => sum + (s.schemaFallbackCount ?? 0), 0),
      });

      v2RuntimeMetrics = Object.freeze({
        recallTriggerRate: allRecords.length > 0 ? round4(triggeredCount / allRecords.length) : 0,
        multiHop2Rate: allRecords.length > 0 ? round4(hop2Count / allRecords.length) : 0,
        totalConsolidations,
        totalCompactCount,
        totalHardLimitBreaches,
        meanFinalCanvasTokens,
        meanFinalCanvasChars,
        inPlaceShrinkRetryTriggered,
        inPlaceShrinkRetryRescued,
        safetyValveForkTriggered,
        safetyValveForkRescued,
        safetyValveRetryCount: inPlaceShrinkRetryTriggered,
        safetyValveRescuedCount: inPlaceShrinkRetryRescued,
        chapterCount,
        voluntaryForkCount,
        safetyValveForkCount,
        outcomeBreakdown,
        sha256StableRatio: totalConsolidations > 0 ? round4(totalStable / totalConsolidations) : 0,
        literalFallbackCount,
      });
    }

    // 延迟分布（P50 / P95）。
    const qaLatencies = allRecords.map((r) => r.latencyMs);
    const recallLatencies = allRecords
      .filter((r) => r.recallTriggered)
      .map((r) => r.recallTotalLatencyMs);

    // 成本账单汇总：离线建库 + 在线 QA。
    const ingestEmbedTokens =
      runId === "A" || runId === "B"
        ? runArtifacts.reduce((sum, a) => sum + (a.ingestion?.coldEmbedTokens ?? 0), 0)
        : 0;
    const ingestSidecarPromptTokens =
      runId === "B"
        ? runArtifacts.reduce((sum, a) => sum + (a.ingestion?.sidecarTokens.promptTokens ?? 0), 0)
        : 0;
    const ingestSidecarCachedPromptTokens =
      runId === "B"
        ? runArtifacts.reduce(
            (sum, a) => sum + (a.ingestion?.sidecarTokens.cachedPromptTokens ?? 0),
            0,
          )
        : 0;
    const ingestSidecarCompletionTokens =
      runId === "B"
        ? runArtifacts.reduce(
            (sum, a) => sum + (a.ingestion?.sidecarTokens.completionTokens ?? 0),
            0,
          )
        : 0;

    const qaStep0PromptTokens = allRecords.reduce((sum, r) => sum + r.step0PromptTokens, 0);
    const qaStep0CachedPromptTokens = allRecords.reduce(
      (sum, r) => sum + (r.step0CachedPromptTokens ?? 0),
      0,
    );
    const qaStep0CompletionTokens = allRecords.reduce((sum, r) => sum + r.step0CompletionTokens, 0);
    const qaRecallEmbedTokens = allRecords.reduce((sum, r) => sum + r.recallEmbedTokens, 0);
    const qaGeneratePromptTokens = allRecords.reduce((sum, r) => sum + r.promptTokens, 0);
    const qaGenerateCachedPromptTokens = allRecords.reduce(
      (sum, r) => sum + (r.cachedPromptTokens ?? 0),
      0,
    );
    const qaGenerateCompletionTokens = allRecords.reduce((sum, r) => sum + r.completionTokens, 0);

    const totalPromptTokens =
      ingestSidecarPromptTokens + qaStep0PromptTokens + qaGeneratePromptTokens;
    const totalCachedPromptTokens =
      ingestSidecarCachedPromptTokens + qaStep0CachedPromptTokens + qaGenerateCachedPromptTokens;
    const totalCompletionTokens =
      ingestSidecarCompletionTokens + qaStep0CompletionTokens + qaGenerateCompletionTokens;
    const totalEmbedTokens = ingestEmbedTokens + qaRecallEmbedTokens;

    const llmUsd = calculateUsdCost(
      totalPromptTokens,
      totalCompletionTokens,
      options.qaModel,
      pricing,
    );
    const embedUsd = calculateUsdCost(totalEmbedTokens, 0, options.embedModel, pricing);
    const estimatedUsd = round6(llmUsd + embedUsd);
    const convCount = Math.max(1, runArtifacts.length);
    const perConversationAvgUsd = round6(estimatedUsd / convCount);

    runSummaries.push(
      Object.freeze({
        runId,
        totalQuestions: allRecords.length,
        standard4Questions: standard4Records.length,
        standard4: Object.freeze({
          meanTokenF1: stdF1List.length > 0 ? round4(mean(stdF1List)) : 0,
          ...(stdJudged.length > 0 ? { judgeAccuracy: round4(stdCorrect / stdJudged.length) } : {}),
        }),
        all5: Object.freeze({
          ...(allJudged.length > 0 ? { judgeAccuracy: round4(allCorrect / allJudged.length) } : {}),
        }),
        byCategory: Object.freeze(byCategory),
        ...(retrievalProbe !== undefined ? { retrievalProbe } : {}),
        ...(v2RuntimeMetrics !== undefined ? { v2RuntimeMetrics } : {}),
        latency: Object.freeze({
          qaP50Ms: computePercentile(qaLatencies, 50),
          qaP95Ms: computePercentile(qaLatencies, 95),
          ...(recallLatencies.length > 0
            ? {
                recallP50Ms: computePercentile(recallLatencies, 50),
                recallP95Ms: computePercentile(recallLatencies, 95),
              }
            : {}),
        }),
        costs: Object.freeze({
          ingestEmbedTokens,
          ingestSidecarPromptTokens,
          ...(ingestSidecarCachedPromptTokens > 0 ? { ingestSidecarCachedPromptTokens } : {}),
          ingestSidecarCompletionTokens,
          qaStep0PromptTokens,
          ...(qaStep0CachedPromptTokens > 0 ? { qaStep0CachedPromptTokens } : {}),
          qaStep0CompletionTokens,
          qaRecallEmbedTokens,
          qaGeneratePromptTokens,
          ...(qaGenerateCachedPromptTokens > 0 ? { qaGenerateCachedPromptTokens } : {}),
          qaGenerateCompletionTokens,
          totalPromptTokens,
          ...(totalCachedPromptTokens > 0 ? { totalCachedPromptTokens } : {}),
          totalCompletionTokens,
          totalEmbedTokens,
          estimatedUsd,
          perConversationAvgUsd,
        }),
      }),
    );

    const observedTotalTokens = totalPromptTokens + totalCompletionTokens + totalEmbedTokens;
    costProjection10Conversations.push(
      Object.freeze({
        runId,
        observedConversations: runArtifacts.length,
        observedUsd: estimatedUsd,
        projected10ConvUsd: round6((estimatedUsd / convCount) * 10),
        observedTotalTokens,
        projected10ConvTokens: Math.round((observedTotalTokens / convCount) * 10),
      }),
    );
  }

  const conversationRawTokenStats = options.artifacts
    .filter(
      (a) =>
        a.runId === "0" &&
        a.rawTranscriptChars !== undefined &&
        a.rawTranscriptEstimatedTokens !== undefined,
    )
    .map((a) => {
      const meanPrompt =
        a.records.length > 0 ? Math.round(mean(a.records.map((r) => r.promptTokens))) : undefined;
      return Object.freeze({
        sampleId: a.sampleId,
        rawTranscriptChars: a.rawTranscriptChars!,
        rawTranscriptEstimatedTokens: a.rawTranscriptEstimatedTokens!,
        ...(meanPrompt !== undefined ? { run0MeanPromptTokensPerQuestion: meanPrompt } : {}),
      });
    });

  return Object.freeze({
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    runTag: options.runTag,
    dataPath: options.dataPath,
    conversationIds: Object.freeze(conversationIds),
    ...(conversationRawTokenStats.length > 0
      ? { conversationRawTokenStats: Object.freeze(conversationRawTokenStats) }
      : {}),
    totalConversationsInDataset: options.totalConversationsInDataset,
    config: Object.freeze({
      runs: Object.freeze([...options.runs]),
      consolidateMode: options.consolidateMode,
      topK: options.topK,
      temperature: options.temperature,
      qaModel: options.qaModel,
      embedModel: options.embedModel,
      primaryJudgeModel: options.primaryJudgeModel,
      ...(options.secondaryJudgeModel !== undefined
        ? { secondaryJudgeModel: options.secondaryJudgeModel }
        : {}),
      promptHashes: Object.freeze({
        qaSystemPromptSha256: sha256Hex(QA_SYSTEM_PROMPT),
        runBRouterPromptSha256: sha256Hex(
          `${RUN_B_ROUTER_SYSTEM_PROMPT}\n---\n${RUN_B_HOP2_SYSTEM_PROMPT}`,
        ),
        standardJudgePromptSha256: sha256Hex(STANDARD_JUDGE_SYSTEM_PROMPT),
        adversarialJudgePromptSha256: sha256Hex(ADVERSARIAL_JUDGE_SYSTEM_PROMPT),
      }),
    }),
    runSummaries: Object.freeze(runSummaries),
    ...(options.dualJudgeAgreement !== undefined
      ? { dualJudgeAgreement: options.dualJudgeAgreement }
      : {}),
    costProjection10Conversations: Object.freeze(costProjection10Conversations),
    ...(options.errorAutopsySamplePath !== undefined
      ? { errorAutopsySamplePath: options.errorAutopsySamplePath }
      : {}),
  });
}

/** 将 report.json、report.md 与 error-autopsy-sample.md 一并落盘。 */
export function writeLocomoReportBundle(input: {
  readonly outDir: string;
  readonly report: LocomoBenchmarkReport;
  readonly artifacts: readonly ConversationRunArtifact[];
}): {
  readonly reportJsonPath: string;
  readonly reportMdPath: string;
  readonly errorAutopsyPath: string;
} {
  mkdirSync(input.outDir, { recursive: true });
  const errorAutopsyPath = path.join(input.outDir, "error-autopsy-sample.md");
  const reportJsonPath = path.join(input.outDir, "report.json");
  const reportMdPath = path.join(input.outDir, "report.md");

  const finalReport: LocomoBenchmarkReport = Object.freeze({
    ...input.report,
    errorAutopsySamplePath: errorAutopsyPath,
  });

  writeFileSync(errorAutopsyPath, buildErrorAutopsyMarkdown(input.artifacts), "utf8");
  writeFileSync(reportJsonPath, JSON.stringify(finalReport, null, 2), "utf8");
  writeFileSync(reportMdPath, formatLocomoReportMarkdown(finalReport), "utf8");

  return { reportJsonPath, reportMdPath, errorAutopsyPath };
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}
