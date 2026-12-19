import type { McNemarTestResult, RejudgeReport } from "./types.js";
import { LOCOMO_ALL_CATEGORIES } from "../types.js";

/** 渲染离线异构重判 Markdown 报告。 */
export function formatRejudgeReportMarkdown(report: RejudgeReport): string {
  const lines: string[] = [];
  lines.push(`# LoCoMo 离线异构裁判重判报告`);
  lines.push("");
  lines.push("## 1. 审计元数据");
  lines.push("");
  lines.push(`- 生成时间：\`${report.generatedAt}\``);
  lines.push(`- 源评测目录：\`${report.reportDir}\``);
  lines.push(`- 重判对照组：\`${report.runs.map((r) => `Run ${r}`).join(" / ")}\``);
  lines.push(
    `- 抽样规模：\`${report.sampling.actualUniqueQuestions} / ${report.sampling.totalAvailableUniqueQuestions}\` 唯一题目（请求 \`${String(report.sampling.requestedSampleSize)}\`，seed \`${report.sampling.seed}\`）`,
  );
  lines.push(`- 主裁判模型：\`${report.judges.primaryModel}\``);
  lines.push(
    `- 异构裁判模型：配置 \`${report.judges.configuredHeteroModel}\` ｜ 实际返回版本 \`${report.judges.observedHeteroModel}\``,
  );
  lines.push(
    `- 输出控制：\`maxTokens=${report.judges.maxTokens}\`${report.judges.reasoningEffort ? ` ｜ \`reasoning_effort=${report.judges.reasoningEffort}\`` : ""}${report.judges.thinking ? ` ｜ \`thinking=${report.judges.thinking}\`` : ""}`,
  );
  lines.push(`- Prompt SHA-256（与主裁判 100% 同口径）：`);
  lines.push(`  - Standard Judge Prompt (Cat 1–4): \`${report.judges.standardJudgePromptSha256}\``);
  lines.push(
    `  - Adversarial Judge Prompt (Cat 5): \`${report.judges.adversarialJudgePromptSha256}\``,
  );
  lines.push(
    `- 执行账单：总判定 \`${report.execution.totalJudgments}\`（缓存命中 \`${report.execution.cacheHits}\`，实调 \`${report.execution.liveCalls}\`），Token \`${report.execution.promptTokens} in / ${report.execution.completionTokens} out\`，估算费用 \`$${report.execution.estimatedUsd.toFixed(4)}\``,
  );
  lines.push("");

  // 表 1：主裁判 vs 异构裁判准确率对照
  lines.push("## 2. 主裁判 vs. 异构裁判准确率对照表");
  lines.push("");
  lines.push(
    "| 对照组 | 抽样题数 (4类/5类) | 4类 主裁判 | 4类 异构裁判 | 4类 Δ | **5类 主裁判** | **5类 异构裁判** | **5类 Δ** |",
  );
  lines.push("| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |");
  for (const row of report.accuracyComparison) {
    lines.push(
      `| Run ${row.runId} | ${row.sampledStandard4} / ${row.sampledTotal} | ${pct(row.primaryStandard4Acc)} | ${pct(row.heteroStandard4Acc)} | ${signedPct(row.deltaStandard4Acc)} | **${pct(row.primaryAll5Acc)}** | **${pct(row.heteroAll5Acc)}** | **${signedPct(row.deltaAll5Acc)}** |`,
    );
  }
  lines.push("");

  lines.push("### 2.1 Category 1–5 明细（主裁判 / 异构裁判）");
  lines.push("");
  lines.push(
    `| 类别 | ${report.accuracyComparison.map((r) => `Run ${r.runId} (主 / 异构 / Δ)`).join(" | ")} |`,
  );
  lines.push(`| :--- | ${report.accuracyComparison.map(() => ":---:").join(" | ")} |`);
  for (const cat of LOCOMO_ALL_CATEGORIES) {
    const cells = report.accuracyComparison.map((r) => {
      const c = r.byCategory.find((x) => x.category === cat);
      if (c === undefined) return "N/A";
      return `${pct(c.primaryAcc)} / ${pct(c.heteroAcc)} (${signedPct(c.deltaAcc)}, n=${c.count})`;
    });
    lines.push(`| \`${cat}\` | ${cells.join(" | ")} |`);
  }
  lines.push("");

  // 表 2：裁判间一致性
  lines.push("## 3. 裁判间一致性指标（Agreement % & Cohen's κ）");
  lines.push("");
  lines.push(
    "| 范围 | 配对题数 | 原始一致率 (Agreement) | **Cohen's κ** | 双对 | 双错 | 仅主判对 | 仅异构判对 |",
  );
  lines.push("| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |");
  for (const row of report.interRaterAgreement) {
    const label = row.scope === "ALL" ? "**总计 (Pooled)**" : `Run ${row.scope}`;
    lines.push(
      `| ${label} | ${row.sampleSize} | ${pct(row.rawAgreementRate)} | **${row.cohensKappa.toFixed(4)}** | ${row.bothCorrect} | ${row.bothWrong} | ${row.primaryOnlyCorrect} | ${row.heteroOnlyCorrect} |`,
    );
  }
  lines.push("");

  // 表 3：配对 McNemar's Test
  if (report.pairedMcNemar !== undefined) {
    lines.push("## 4. 异构裁判下的配对 McNemar's Test（Run B vs. Run A）");
    lines.push("");
    lines.push(
      "| 切片 | 配对题数 n | Run A | Run B | Δ (B-A) | onlyB | onlyA | 校正 χ² | **Exact p-value** |",
    );
    lines.push("| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |");
    const rows: readonly [string, McNemarTestResult][] = [
      ["总体 4 类 (Cat 1–4)", report.pairedMcNemar.hetero.standard4],
      ["**总体 5 类 (All Cat 1–5)**", report.pairedMcNemar.hetero.all5],
      ["`recallTriggered = true` (5类)", report.pairedMcNemar.hetero.recallTriggeredTrueAll5],
      ["`recallTriggered = false` (5类)", report.pairedMcNemar.hetero.recallTriggeredFalseAll5],
      ["`recallTriggered = true` (4类)", report.pairedMcNemar.hetero.recallTriggeredTrueStandard4],
      [
        "`recallTriggered = false` (4类)",
        report.pairedMcNemar.hetero.recallTriggeredFalseStandard4,
      ],
    ];
    for (const [label, stats] of rows) {
      lines.push(
        `| ${label} | ${stats.n} | ${pct(stats.rateA)} | ${pct(stats.rateB)} | ${signedPct(stats.deltaBMinusA)} | ${stats.onlyB} | ${stats.onlyA} | ${stats.chiSquareCorrected.toFixed(4)} | **${stats.exactPValue.toFixed(6)}** |`,
      );
    }
    lines.push("");

    if (report.pairedMcNemar.primary !== undefined) {
      lines.push("### 4.1 同期同样本主裁判配对 McNemar 对照");
      lines.push("");
      lines.push("| 切片 | 配对题数 n | Run A | Run B | onlyB | onlyA | Exact p-value |");
      lines.push("| :--- | :---: | :---: | :---: | :---: | :---: | :---: |");
      const pRows: readonly [string, McNemarTestResult][] = [
        ["总体 4 类 (Cat 1–4)", report.pairedMcNemar.primary.standard4],
        ["总体 5 类 (All Cat 1–5)", report.pairedMcNemar.primary.all5],
        ["`recallTriggered = true` (5类)", report.pairedMcNemar.primary.recallTriggeredTrueAll5],
        ["`recallTriggered = false` (5类)", report.pairedMcNemar.primary.recallTriggeredFalseAll5],
      ];
      for (const [label, stats] of pRows) {
        lines.push(
          `| ${label} | ${stats.n} | ${pct(stats.rateA)} | ${pct(stats.rateB)} | ${stats.onlyB} | ${stats.onlyA} | ${stats.exactPValue.toFixed(6)} |`,
        );
      }
      lines.push("");
    }
  }

  // 4. 分歧抽样剖析
  lines.push(
    `## 5. 分歧抽样剖析（共 ${report.disagreementSummary.totalDisagreements} 题分歧，展示 ${report.disagreementSummary.sampledCases.length} 题）`,
  );
  lines.push("");
  lines.push(
    `- 方向统计：主裁判 CORRECT / 异构裁判 WRONG = **${report.disagreementSummary.primaryCorrectHeteroWrong}** 题；主裁判 WRONG / 异构裁判 CORRECT = **${report.disagreementSummary.primaryWrongHeteroCorrect}** 题。`,
  );
  lines.push("");
  if (report.disagreementSummary.sampledCases.length === 0) {
    lines.push("（两裁判在抽样集上 100% 一致，无分歧案例。）");
  } else {
    for (let i = 0; i < report.disagreementSummary.sampledCases.length; i += 1) {
      const c = report.disagreementSummary.sampledCases[i]!;
      lines.push(
        `### ${i + 1}. [Run ${c.runId}] \`${c.qaId}\` (\`${c.sampleId}\` / \`${c.category}\` / recall=${c.recallTriggered})`,
      );
      lines.push(`- **Question:** ${c.question}`);
      if (c.category === "adversarial") {
        lines.push(`- **Adversarial Distractor:** ${c.adversarialAnswer ?? "(none)"}`);
      } else {
        lines.push(`- **Gold Reference:** ${c.referenceAnswer ?? "(none)"}`);
      }
      lines.push(`- **Model Answer:** ${c.modelAnswer}`);
      lines.push(`- **Primary Judge (${c.primaryVerdict}):** ${c.primaryReason}`);
      lines.push(`- **Hetero Judge (${c.heteroVerdict}):** ${c.heteroReason}`);
      lines.push("");
    }
  }

  return lines.join("\n");
}

function pct(value: number | undefined): string {
  if (value === undefined) return "N/A";
  return `${(value * 100).toFixed(2)}%`;
}

function signedPct(value: number | undefined): string {
  if (value === undefined) return "N/A";
  const sign = value > 0 ? "+" : "";
  return `${sign}${(value * 100).toFixed(2)}%`;
}
