import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  calculateUsdCost,
  computePercentile,
  DEFAULT_PRICING_TABLE,
} from "./cost-ledger.js";
import {
  ADVERSARIAL_JUDGE_SYSTEM_PROMPT,
  computeRetrievalProbeMetrics,
  STANDARD_JUDGE_SYSTEM_PROMPT,
  stratifiedSampleByCategory,
} from "./evaluator.js";
import {
  QA_SYSTEM_PROMPT,
  RUN_B_HOP2_SYSTEM_PROMPT,
  RUN_B_ROUTER_SYSTEM_PROMPT,
  sha256Hex,
} from "./runners.js";
import {
  LOCOMO_ALL_CATEGORIES,
  LOCOMO_STANDARD_CATEGORIES,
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
      const correctCount = judgedRecords.filter((r) => r.primaryJudge?.verdict === "CORRECT").length;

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
    const retrievalProbe = runId === "A" || runId === "B"
      ? computeRetrievalProbeMetrics(allRecords)
      : undefined;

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
      const totalHardLimitBreaches = canvasStatsList.reduce((sum, s) => sum + s.hardLimitBreaches, 0);
      const meanFinalCanvasChars = canvasStatsList.length > 0
        ? Math.round(mean(canvasStatsList.map((s) => s.finalCanvasChars)))
        : 0;
      const meanFinalCanvasTokens = canvasStatsList.length > 0
        ? Math.round(mean(canvasStatsList.map((s) => s.finalCanvasTokens ?? Math.ceil(s.finalCanvasChars / 4))))
        : 0;
      const totalConsolidations = canvasStatsList.reduce((sum, s) => sum + s.totalConsolidations, 0);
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
        (sum, s) => sum + (s.safetyValveForkTriggered ?? s.safetyValveForkRescued ?? s.safetyValveForkCount ?? 0),
        0,
      );
      const chapterCount = canvasStatsList.reduce((sum, s) => sum + (s.chapterCount ?? 0), 0);
      const voluntaryForkCount = canvasStatsList.reduce((sum, s) => sum + (s.voluntaryForkCount ?? 0), 0);
      const safetyValveForkCount = safetyValveForkRescued;
      const outcomeBreakdown = Object.freeze({
        applied: canvasStatsList.reduce((sum, s) => sum + (s.appliedCount ?? s.sha256ChangedCount), 0),
        intentionalNoOp: canvasStatsList.reduce((sum, s) => sum + (s.intentionalNoOpCount ?? s.sha256StableCount), 0),
        hardLimitRollback: canvasStatsList.reduce((sum, s) => sum + (s.hardLimitRollbackCount ?? 0), 0),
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
    const ingestEmbedTokens = runId === "A" || runId === "B"
      ? runArtifacts.reduce((sum, a) => sum + (a.ingestion?.coldEmbedTokens ?? 0), 0)
      : 0;
    const ingestSidecarPromptTokens = runId === "B"
      ? runArtifacts.reduce((sum, a) => sum + (a.ingestion?.sidecarTokens.promptTokens ?? 0), 0)
      : 0;
    const ingestSidecarCachedPromptTokens = runId === "B"
      ? runArtifacts.reduce((sum, a) => sum + (a.ingestion?.sidecarTokens.cachedPromptTokens ?? 0), 0)
      : 0;
    const ingestSidecarCompletionTokens = runId === "B"
      ? runArtifacts.reduce((sum, a) => sum + (a.ingestion?.sidecarTokens.completionTokens ?? 0), 0)
      : 0;

    const qaStep0PromptTokens = allRecords.reduce((sum, r) => sum + r.step0PromptTokens, 0);
    const qaStep0CachedPromptTokens = allRecords.reduce((sum, r) => sum + (r.step0CachedPromptTokens ?? 0), 0);
    const qaStep0CompletionTokens = allRecords.reduce((sum, r) => sum + r.step0CompletionTokens, 0);
    const qaRecallEmbedTokens = allRecords.reduce((sum, r) => sum + r.recallEmbedTokens, 0);
    const qaGeneratePromptTokens = allRecords.reduce((sum, r) => sum + r.promptTokens, 0);
    const qaGenerateCachedPromptTokens = allRecords.reduce((sum, r) => sum + (r.cachedPromptTokens ?? 0), 0);
    const qaGenerateCompletionTokens = allRecords.reduce((sum, r) => sum + r.completionTokens, 0);

    const totalPromptTokens = ingestSidecarPromptTokens + qaStep0PromptTokens + qaGeneratePromptTokens;
    const totalCachedPromptTokens =
      ingestSidecarCachedPromptTokens + qaStep0CachedPromptTokens + qaGenerateCachedPromptTokens;
    const totalCompletionTokens =
      ingestSidecarCompletionTokens + qaStep0CompletionTokens + qaGenerateCompletionTokens;
    const totalEmbedTokens = ingestEmbedTokens + qaRecallEmbedTokens;

    const llmUsd = calculateUsdCost(totalPromptTokens, totalCompletionTokens, options.qaModel, pricing);
    const embedUsd = calculateUsdCost(totalEmbedTokens, 0, options.embedModel, pricing);
    const estimatedUsd = round6(llmUsd + embedUsd);
    const convCount = Math.max(1, runArtifacts.length);
    const perConversationAvgUsd = round6(estimatedUsd / convCount);

    runSummaries.push(Object.freeze({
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
    }));

    const observedTotalTokens = totalPromptTokens + totalCompletionTokens + totalEmbedTokens;
    costProjection10Conversations.push(Object.freeze({
      runId,
      observedConversations: runArtifacts.length,
      observedUsd: estimatedUsd,
      projected10ConvUsd: round6((estimatedUsd / convCount) * 10),
      observedTotalTokens,
      projected10ConvTokens: Math.round((observedTotalTokens / convCount) * 10),
    }));
  }

  const conversationRawTokenStats = options.artifacts
    .filter((a) => a.runId === "0" && a.rawTranscriptChars !== undefined && a.rawTranscriptEstimatedTokens !== undefined)
    .map((a) => {
      const meanPrompt = a.records.length > 0
        ? Math.round(mean(a.records.map((r) => r.promptTokens)))
        : undefined;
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
        runBRouterPromptSha256: sha256Hex(`${RUN_B_ROUTER_SYSTEM_PROMPT}\n---\n${RUN_B_HOP2_SYSTEM_PROMPT}`),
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

/** 将 `LocomoBenchmarkReport` 渲染为可审计 Markdown 报告。 */
export function formatLocomoReportMarkdown(report: LocomoBenchmarkReport): string {
  const pct = (v?: number): string => (v === undefined ? "-" : `${(v * 100).toFixed(2)}%`);
  const usd = (v: number): string => `$${v.toFixed(4)}`;
  const lines: string[] = [
    `# LoCoMo 基准对照评测报告（runTag: \`${report.runTag}\`）`,
    "",
    "## 1. 可审计实验元数据",
    "",
    `- 生成时间：\`${report.generatedAt}\``,
    `- 数据集路径：\`${report.dataPath}\`（本次评测 ${report.conversationIds.length} / ${report.totalConversationsInDataset} 段对话：\`${report.conversationIds.join(", ")}\`）`,
    `- 对照组：\`${report.config.runs.map((r) => `Run ${r}`).join(" / ")}\` ｜ 整理模式：\`${report.config.consolidateMode}\` ｜ Top-K：\`${report.config.topK}\` ｜ 温度：\`${report.config.temperature}\``,
    `- QA 生成模型：\`${report.config.qaModel}\``,
    `- Embedding 模型（实际返回精确版本）：\`${report.config.embedModel}\``,
    `- 主裁判模型：\`${report.config.primaryJudgeModel}\`${report.config.secondaryJudgeModel ? ` ｜ 交叉裁判模型：\`${report.config.secondaryJudgeModel}\`` : ""}`,
    `- Prompt SHA-256 哈希：`,
    `  - QA System Prompt: \`${report.config.promptHashes.qaSystemPromptSha256}\``,
    `  - Run B Router Prompt: \`${report.config.promptHashes.runBRouterPromptSha256}\``,
    `  - Standard Judge Prompt (Cat 1–4): \`${report.config.promptHashes.standardJudgePromptSha256}\``,
    `  - Adversarial Judge Prompt (Cat 5): \`${report.config.promptHashes.adversarialJudgePromptSha256}\``,
    "",
    "## 2. 主表：Run 0 / Run A / Run B 准确性对照（强制 4 类 + 5 类双汇总）",
    "",
    "| 对照组 | 题数 (4类 / 5类) | 4类 Token F1 | 4类 Judge 准确率 | **5类全量 Judge 准确率** | QA P50 / P95 (ms) |",
    "| :--- | :---: | :---: | :---: | :---: | :---: |",
    ...report.runSummaries.map((s) =>
      `| Run ${s.runId} | ${s.standard4Questions} / ${s.totalQuestions} | ${pct(s.standard4.meanTokenF1)} | ${pct(s.standard4.judgeAccuracy)} | **${pct(s.all5.judgeAccuracy)}** | ${s.latency.qaP50Ms} / ${s.latency.qaP95Ms} |`,
    ),
    "",
    "### 2.1 分类别明细（Category 1–5）",
    "",
    "| 类别 | " + report.runSummaries.map((s) => `Run ${s.runId} (F1 / Judge)`).join(" | ") + " |",
    "| :--- | " + report.runSummaries.map(() => ":---:").join(" | ") + " |",
    ...LOCOMO_ALL_CATEGORIES.map((category) => {
      const cells = report.runSummaries.map((s) => {
        const entry = s.byCategory.find((c) => c.category === category);
        if (entry === undefined) return "-";
        const f1Text = category === "adversarial" ? "N/A" : pct(entry.meanTokenF1);
        return `${f1Text} / ${pct(entry.judgeAccuracy)} (n=${entry.count})`;
      });
      return `| \`${category}\` | ${cells.join(" | ")} |`;
    }),
  ];

  // 3. 检索与推理分离探针
  const probeRuns = report.runSummaries.filter((s) => s.retrievalProbe !== undefined);
  if (probeRuns.length > 0) {
    lines.push(
      "",
      "## 3. 检索与推理分离探针（Retrieval Evidence Recall@K）",
      "",
      "| 对照组 | 含证据题数 | 触发召回题数 | Evidence Any-Hit | Evidence Full-Recall | Mean Evidence Recall Ratio | 5类端到端 Judge | Recall P50 / P95 (ms) |",
      "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
      ...probeRuns.map((s) => {
        const p = s.retrievalProbe!;
        return `| Run ${s.runId} | ${p.questionsWithEvidence} | ${p.recalledQuestions} | ${pct(p.anyEvidenceHitRate)} | ${pct(p.fullEvidenceRecallRate)} | ${pct(p.meanEvidenceRecallRatio)} | ${pct(s.all5.judgeAccuracy)} | ${s.latency.recallP50Ms ?? "-"} / ${s.latency.recallP95Ms ?? "-"} |`;
      }),
    );
  }

  // 4. Run B 内部 V2 运行态观测指标
  const runB = report.runSummaries.find((s) => s.runId === "B");
  if (runB?.v2RuntimeMetrics !== undefined) {
    const m = runB.v2RuntimeMetrics;
    const denom = Math.max(1, m.totalConsolidations);
    const fmtOutcome = (count: number): string => `${count} (${pct(count / denom)})`;
    lines.push(
      "",
      "## 4. Run B 内部 V2 记忆运行态观测指标",
      "",
      "| 指标 | 实测值 |",
      "| :--- | :---: |",
      `| \`memory_recall\` 触发率 | ${pct(m.recallTriggerRate)} |`,
      `| 多跳（2 跳）触发占比 | ${pct(m.multiHop2Rate)} |`,
      `| 离线画布整理总轮次（Sessions） | ${m.totalConsolidations} |`,
      `| 画布 \`COMPACT\` 总次数 | ${m.totalCompactCount} |`,
      `| 已封存章节总数（\`chapterCount\`） | ${m.chapterCount} |`,
      `| 模型主动翻页次数（\`voluntaryForkCount\`） | ${m.voluntaryForkCount} |`,
      `| 安全阀原地收缩重试（触发 / 救回） | ${m.inPlaceShrinkRetryTriggered} / ${m.inPlaceShrinkRetryRescued} |`,
      `| 安全阀翻页接管（触发 / 救回） | ${m.safetyValveForkTriggered} / ${m.safetyValveForkRescued} |`,
      `| 硬安全阀越界次数（预期 0） | ${m.totalHardLimitBreaches} |`,
      `| 最终画布平均规模 | ${m.meanFinalCanvasTokens} tokens / ${m.meanFinalCanvasChars} chars |`,
      `| 整理结果：\`applied\`（已落盘更新） | ${fmtOutcome(m.outcomeBreakdown.applied)} |`,
      `| 未变更拆解：\`intentionalNoOp\`（主动无变更） | ${fmtOutcome(m.outcomeBreakdown.intentionalNoOp)} |`,
      `| 未变更拆解：\`hardLimitRollback\`（安全阀回滚） | ${fmtOutcome(m.outcomeBreakdown.hardLimitRollback)} |`,
      `| 未变更拆解：\`replaceMiss\`（替换未命中） | ${fmtOutcome(m.outcomeBreakdown.replaceMiss)} |`,
      `| 未变更拆解：\`schemaFallback\`（解析/异常降级） | ${fmtOutcome(m.outcomeBreakdown.schemaFallback)} |`,
      `| \`literal_fallback\` 降级次数 | ${m.literalFallbackCount} |`,
    );
  }

  // 5. 全链路成本账单与 10 对话全量费用预估
  lines.push(
    "",
    "## 5. 全链路 Token 与美元成本账单",
    "",
    "| 对照组 | 离线 Embed Tokens | 离线 Sidecar (In/Out) | 在线 Step0 (In/Out) | 在线 Recall Embed | 在线 QA (In/Out) | 实测总费用 | 单对话均价 | **全量 10 对话预估** |",
    "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
    ...report.runSummaries.map((s) => {
      const c = s.costs;
      const proj = report.costProjection10Conversations.find((p) => p.runId === s.runId);
      return `| Run ${s.runId} | ${c.ingestEmbedTokens} | ${c.ingestSidecarPromptTokens}/${c.ingestSidecarCompletionTokens} | ${c.qaStep0PromptTokens}/${c.qaStep0CompletionTokens} | ${c.qaRecallEmbedTokens} | ${c.qaGeneratePromptTokens}/${c.qaGenerateCompletionTokens} | ${usd(c.estimatedUsd)} | ${usd(c.perConversationAvgUsd)} | **${usd(proj?.projected10ConvUsd ?? 0)}** |`;
    }),
  );

  // 5.1 单题输入 Token 均值与 Run 0 单段对话原始全文 Token 审计
  lines.push(
    "",
    "### 5.1 单题平均输入 Token 与单段对话原始全文规模",
    "",
    ...report.runSummaries.map((s) => {
      const denom = Math.max(1, s.totalQuestions);
      const meanQaIn = Math.round(s.costs.qaGeneratePromptTokens / denom);
      const meanStep0In = Math.round(s.costs.qaStep0PromptTokens / denom);
      return `- **Run ${s.runId}**（${s.totalQuestions} 题）：在线 QA 单题均输入 \`${meanQaIn}\` tokens${s.runId === "B" ? `，Step 0 Router 单题均输入 \`${meanStep0In}\` tokens` : ""}`;
    }),
    ...(report.conversationRawTokenStats !== undefined && report.conversationRawTokenStats.length > 0
      ? report.conversationRawTokenStats.map((stat) =>
          `- 对话 \`${stat.sampleId}\` 原始全文：\`${stat.rawTranscriptChars}\` chars（估算 \`${stat.rawTranscriptEstimatedTokens}\` tokens${stat.run0MeanPromptTokensPerQuestion !== undefined ? `，Run 0 实测单题均输入 \`${stat.run0MeanPromptTokensPerQuestion}\` tokens` : ""}）`,
        )
      : []),
  );

  // 6. 双裁判交叉抽检一致性
  if (report.dualJudgeAgreement !== undefined) {
    const d = report.dualJudgeAgreement;
    lines.push(
      "",
      "## 6. 双裁判交叉盲评一致性（`--dual-judge`）",
      "",
      `- 主裁判：\`${d.primaryModel}\` ｜ 异构第二裁判：\`${d.secondaryModel}\` ｜ 分层抽样题数：\`${d.sampleSize}\``,
      `- 原始一致率（Raw Agreement）：**${pct(d.rawAgreementRate)}**`,
      `- **Cohen's κ**：**${d.cohensKappa.toFixed(4)}**（双对=${d.bothCorrect}，双错=${d.bothWrong}，仅主对=${d.primaryOnlyCorrect}，仅次对=${d.secondaryOnlyCorrect}）`,
      "",
      "| 类别 | 抽样题数 | 原始一致率 |",
      "| :--- | :---: | :---: |",
      ...LOCOMO_ALL_CATEGORIES.map((cat) => {
        const entry = d.byCategory[cat];
        return `| \`${cat}\` | ${entry.count} | ${pct(entry.rawAgreementRate)} |`;
      }),
    );
  }

  if (report.errorAutopsySamplePath !== undefined) {
    lines.push(
      "",
      "## 7. 错题根因抽样",
      "",
      `- Run B 分层抽样错题剖析文件：\`${report.errorAutopsySamplePath}\``,
    );
  }

  return lines.join("\n");
}

/**
 * 从 Run B 错题中按类别分层随机抽取最多 25 道（确定性 seed），
 * 连同问题、标准答案/对抗干扰项、Run 0/A/B 回复、画布快照与召回结果导出为 `error-autopsy-sample.md`。
 */
export function buildErrorAutopsyMarkdown(
  artifacts: readonly ConversationRunArtifact[],
  maxSamples = 25,
  seed = 20261216,
): string {
  const runBArtifacts = artifacts.filter((a) => a.runId === "B");
  const canvasBySample = new Map<string, string>();
  for (const art of runBArtifacts) {
    canvasBySample.set(art.sampleId, art.workingCanvasSnapshot ?? "");
  }

  const recordLookup = new Map<string, QaRunRecord>();
  for (const art of artifacts) {
    for (const rec of art.records) {
      recordLookup.set(`${art.runId}:${rec.qaId}`, rec);
    }
  }

  const wrongRunB: QaRunRecord[] = [];
  for (const art of runBArtifacts) {
    for (const rec of art.records) {
      const isWrongByJudge = rec.primaryJudge?.verdict === "WRONG";
      const isWrongFallback =
        rec.primaryJudge === undefined
        && rec.categoryId !== 5
        && rec.tokenF1 !== undefined
        && rec.tokenF1 < 0.5;
      if (isWrongByJudge || isWrongFallback) {
        wrongRunB.push(rec);
      }
    }
  }

  const sampled = stratifiedSampleByCategory(wrongRunB, maxSamples, seed);
  const lines: string[] = [
    "# Run B 错题根因抽样剖析（Error Autopsy Sample）",
    "",
    `- Run B 总错题数：${wrongRunB.length} ｜ 本次分层抽样导出：${sampled.length} 题（seed=${seed}）`,
    "",
  ];

  if (sampled.length === 0) {
    lines.push("当前批次 Run B 未出现判错题目。");
    return lines.join("\n");
  }

  sampled.forEach((rec, idx) => {
    const r0 = recordLookup.get(`0:${rec.qaId}`);
    const rA = recordLookup.get(`A:${rec.qaId}`);
    const canvas = canvasBySample.get(rec.sampleId) ?? "";

    lines.push(
      `## #${idx + 1} [${rec.qaId}] 类别：\`${rec.category}\` (cat=${rec.categoryId})`,
      "",
      `- **Question**: ${rec.question}`,
      rec.categoryId === 5
        ? `- **Adversarial Distractor (Trap)**: ${rec.adversarialAnswer ?? "(none)"}`
        : `- **Gold Reference Answer**: ${rec.referenceAnswer ?? "(none)"}`,
      `- **Evidence dia_ids**: ${rec.evidenceDiaIds.length > 0 ? rec.evidenceDiaIds.join(", ") : "(none)"}`,
      `- **Run 0 Answer**: ${r0?.modelAnswer ?? "(not run)"}${r0?.primaryJudge ? ` [${r0.primaryJudge.verdict}]` : ""}`,
      `- **Run A Answer**: ${rA?.modelAnswer ?? "(not run)"}${rA?.primaryJudge ? ` [${rA.primaryJudge.verdict}]` : ""}`,
      `- **Run B Answer**: ${rec.modelAnswer}${rec.primaryJudge ? ` [${rec.primaryJudge.verdict}: ${rec.primaryJudge.reason}]` : ""}`,
      `- **Run B Recall**: triggered=${rec.recallTriggered}, hops=${rec.recallHops}, recalled_dia_ids=[${rec.recalledDiaIds.join(", ")}]`,
      ...(rec.recallTraces.length > 0
        ? [
            "- **Run B Recall Queries**:",
            ...rec.recallTraces.map(
              (t) => `  - Hop ${t.hop} (${t.mode}, ${t.latencyMs}ms): \`${t.query}\` -> ${t.recalledCount} nodes [${t.recalledDiaIds.join(", ")}]`,
            ),
          ]
        : []),
      "",
      "<details>",
      `<summary>Working Canvas Snapshot (${rec.sampleId}, ${canvas.length} chars)</summary>`,
      "",
      "```markdown",
      canvas || "(empty)",
      "```",
      "",
      "</details>",
      "",
    );
  });

  return lines.join("\n");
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

export { LOCOMO_STANDARD_CATEGORIES };
