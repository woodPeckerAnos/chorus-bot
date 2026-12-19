import { stratifiedSampleByCategory } from "../evaluator.js";
import {
  LOCOMO_ALL_CATEGORIES,
  type ConversationRunArtifact,
  type LocomoBenchmarkReport,
  type QaRunRecord,
} from "../types.js";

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
    ...report.runSummaries.map(
      (s) =>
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
    ...(report.conversationRawTokenStats !== undefined &&
    report.conversationRawTokenStats.length > 0
      ? report.conversationRawTokenStats.map(
          (stat) =>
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
        rec.primaryJudge === undefined &&
        rec.categoryId !== 5 &&
        rec.tokenF1 !== undefined &&
        rec.tokenF1 < 0.5;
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
              (t) =>
                `  - Hop ${t.hop} (${t.mode}, ${t.latencyMs}ms): \`${t.query}\` -> ${t.recalledCount} nodes [${t.recalledDiaIds.join(", ")}]`,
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
