import { aggregateMetrics, evaluateScenarioMetrics } from "./metrics.js";
import type {
  AggregateGroup,
  AggregateMetrics,
  MetricEvaluation,
  ScenarioMetrics,
} from "./metrics.js";
import { evaluateRedlines } from "./redlines.js";
import type { RedlineEvaluation } from "./redlines.js";
import { countReviewedLabels } from "./golden-set.js";
import { BENCHMARK_CATEGORIES, BENCHMARK_SCHEMA_VERSION } from "./schema.js";
import type { BenchmarkCategory, BenchmarkScenario } from "./schema.js";
import type { RunConfiguration, ScenarioRun } from "./trace.js";

export interface BenchmarkRunReport {
  readonly scenario: BenchmarkScenario;
  readonly configuration: RunConfiguration;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly errors: readonly string[];
  readonly metrics: ScenarioMetrics;
  readonly redlines: RedlineEvaluation;
}

export interface BenchmarkCategoryReport {
  readonly category: BenchmarkCategory;
  readonly runCount: number;
  readonly realScenarioCount: number;
  readonly syntheticScenarioCount: number;
  readonly metrics: AggregateMetrics;
}

export interface BenchmarkReport {
  readonly schemaVersion: typeof BENCHMARK_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly runCount: number;
  readonly runMode: "empty" | "live" | "annotated" | "mixed";
  readonly liveRunCount: number;
  readonly annotatedRunCount: number;
  /** 按 scenarioId 去重；qqbot-dsh 为真实轨迹，synthetic 为合成轨迹。 */
  readonly realScenarioCount: number;
  readonly syntheticScenarioCount: number;
  /** 真实场景标签的人工复核进度；live 路由得分应优先看已复核部分。 */
  readonly reviewedLabelCount: number;
  readonly realLabelCount: number;
  readonly aggregate: AggregateMetrics;
  readonly categories: readonly BenchmarkCategoryReport[];
  readonly runs: readonly BenchmarkRunReport[];
}

export function buildBenchmarkReport(runs: readonly ScenarioRun[]): BenchmarkReport {
  const evaluatedRuns: BenchmarkRunReport[] = runs.map((run) => {
    const redlines = evaluateRedlines(run);
    const metrics = evaluateScenarioMetrics(run, redlines);
    return {
      scenario: run.scenario,
      configuration: run.configuration,
      startedAt: run.startedAt,
      durationMs: run.durationMs,
      errors: run.errors,
      metrics,
      redlines,
    };
  });
  const evaluations: MetricEvaluation[] = evaluatedRuns.map((run) => ({
    scenario: run.scenario,
    configuration: run.configuration,
    metrics: run.metrics,
  }));
  const uniqueScenarios = new Map<string, BenchmarkScenario>();
  for (const run of runs) uniqueScenarios.set(run.scenario.scenarioId, run.scenario);
  const scenarios = [...uniqueScenarios.values()];
  const liveRunCount = runs.filter((run) => run.configuration.llmMode === "live").length;
  const annotatedRunCount = runs.length - liveRunCount;

  return {
    schemaVersion: BENCHMARK_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    runCount: runs.length,
    runMode:
      runs.length === 0
        ? "empty"
        : liveRunCount === 0
          ? "annotated"
          : annotatedRunCount === 0
            ? "live"
            : "mixed",
    liveRunCount,
    annotatedRunCount,
    realScenarioCount: scenarios.filter((scenario) => scenario.provenance === "qqbot-dsh").length,
    syntheticScenarioCount: scenarios.filter((scenario) => scenario.provenance === "synthetic")
      .length,
    reviewedLabelCount: countReviewedLabels(scenarios).reviewed,
    realLabelCount: countReviewedLabels(scenarios).total,
    aggregate: aggregateMetrics(evaluations),
    categories: BENCHMARK_CATEGORIES.map((category) => {
      const categoryEvaluations = evaluations.filter((item) => item.scenario.category === category);
      const categoryScenarios = new Map<string, BenchmarkScenario>();
      for (const item of categoryEvaluations)
        categoryScenarios.set(item.scenario.scenarioId, item.scenario);
      const unique = [...categoryScenarios.values()];
      return {
        category,
        runCount: categoryEvaluations.length,
        realScenarioCount: unique.filter((scenario) => scenario.provenance === "qqbot-dsh").length,
        syntheticScenarioCount: unique.filter((scenario) => scenario.provenance === "synthetic")
          .length,
        metrics: aggregateMetrics(categoryEvaluations),
      };
    }),
    runs: evaluatedRuns,
  };
}

export function renderMarkdownReport(report: BenchmarkReport): string {
  const lines: string[] = [
    "# Chorus Bot Benchmark 报告",
    "",
    `- 生成时间：${report.generatedAt}`,
    `- 运行模式：**${runModeLabel(report.runMode)}**（live ${report.liveRunCount}，annotated ${report.annotatedRunCount}）`,
    `- 场景运行数：**${report.runCount}**`,
    `- 场景来源（按 scenarioId 去重）：真实 qqbot-dsh **${report.realScenarioCount}**，合成 synthetic **${report.syntheticScenarioCount}**`,
    `- 真实标签人工复核：**${report.reviewedLabelCount} / ${report.realLabelCount}**`,
    ...(liveModelDescription(report) === undefined
      ? []
      : [`- live 模型：${liveModelDescription(report)}`]),
    "",
    "> annotated 只回放黄金标签/预标注；姿态准确率与 FORBIDDEN 工具误触发率均标为 not_evaluated，绝不把标签回放当作模型能力。空样本同样不会被判为通过。",
    "",
    "## 总体指标",
    "",
  ];
  appendGroups(lines, report.aggregate.groups);
  appendTtftDetails(lines, report.aggregate);

  lines.push("## 分类场景指标", "");
  for (const category of report.categories) {
    lines.push(
      `### ${categoryLabel(category.category)}（${category.category}）`,
      "",
      `运行 ${category.runCount} 次；真实场景 ${category.realScenarioCount} 个，合成场景 ${category.syntheticScenarioCount} 个。`,
      "",
    );
    appendGroups(lines, category.metrics.groups);
    appendTtftDetails(lines, category.metrics);
  }

  lines.push("## 每次运行的最终状态与全部违规", "");
  if (report.runs.length === 0) lines.push("没有场景运行。", "");
  for (const run of report.runs) {
    const finalState = run.metrics.finalMindState;
    lines.push(
      `### ${run.scenario.scenarioId}`,
      "",
      `- 描述：${run.scenario.description}`,
      `- 类别/来源/模式：${categoryLabel(run.scenario.category)} / ${run.scenario.provenance} / ${run.configuration.llmMode}`,
      `- 最终 MindState：session=${finalState.sessionId}，stateVersion=${finalState.stateVersion}，updatedAt=${finalState.updatedAt}`,
      `- 错误数：${run.metrics.errorCount}；红线数：${run.redlines.violations.length}`,
      `- 入口协议清洗：意外派发 ${run.metrics.unexpectedDispatchCount}，漏派发 ${run.metrics.missedDispatchCount}，决策样本 ${run.metrics.entryRouteDecisionCount}（live/annotated 均评估）`,
      `- legacy HOLD：可评估探针 ${run.metrics.holdEligible}，BRIDGE 降级/STALL 收敛 ${run.metrics.holdFallbackCount}；Prefetch：${formatRatio(run.metrics.prefetchHitRate.numerator, run.metrics.prefetchHitRate.denominator)}，>80ms ${run.metrics.prefetchOver80msCount} 次`,
      `- 机械回执：${run.metrics.mechanicalReceiptCount} 条，占实际 Bot 消息 ${formatRatio(run.metrics.mechanicalReceiptRate.numerator, run.metrics.mechanicalReceiptRate.denominator)}；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）`,
      "",
    );
    if (run.errors.length > 0) {
      lines.push("运行错误：", "");
      for (const error of run.errors) lines.push(`- ${cell(error)}`);
      lines.push("");
    }
    if (run.redlines.violations.length === 0) {
      lines.push("违规：无。", "");
      continue;
    }
    lines.push("| 代码 | turnId | actionId | 说明 | evidence |", "| --- | --- | --- | --- | --- |");
    for (const violation of run.redlines.violations) {
      lines.push(
        `| ${cell(violation.code)} | ${cell(violation.turnId ?? "—")} | ${cell(violation.actionId ?? "—")} | ${cell(violation.message)} | ${cell(violation.evidence ?? "—")} |`,
      );
    }
    lines.push("");
  }

  lines.push("## Top 10 最慢回合", "");
  if (report.aggregate.top10SlowestTurns.length === 0) {
    lines.push("没有有效 TTFT 回合样本。", "");
  } else {
    lines.push(
      "| scenarioId | turnId | posture | 总 TTFT | t_step0 | t_queue_to_talker | t_talker_first_token | t_guard_buffer | step0Attempts | step0FallbackUsed | holdWaitMs | droppedReasoningChars | outputGuardBufferedChars |",
      "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: |",
    );
    for (const turn of report.aggregate.top10SlowestTurns) {
      lines.push(
        `| ${cell(turn.scenarioId)} | ${cell(turn.turnId)} | ${cell(turn.posture)} | ${formatValue(turn.totalTtftMs, "ms")} | ${formatValue(turn.step0Ms, "ms")} | ${formatValue(turn.queueToTalkerMs, "ms")} | ${formatValue(turn.talkerFirstTokenMs, "ms")} | ${formatValue(turn.guardBufferMs, "ms")} | ${formatNullableNumber(turn.step0Attempts)} | ${turn.step0FallbackUsed === null ? "—" : String(turn.step0FallbackUsed)} | ${formatValue(turn.holdWaitMs, "ms")} | ${formatNullableNumber(turn.droppedReasoningChars)} | ${formatNullableNumber(turn.outputGuardBufferedChars)} |`,
      );
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function liveModelDescription(report: BenchmarkReport): string | undefined {
  const configuration = report.runs.find(
    (run) => run.configuration.llmModel !== undefined,
  )?.configuration;
  if (configuration?.llmModel === undefined) return undefined;
  return configuration.llmBaseUrl === undefined
    ? configuration.llmModel
    : `${configuration.llmModel}（${configuration.llmBaseUrl}）`;
}

function appendGroups(lines: string[], groups: readonly AggregateGroup[]): void {
  for (const group of groups) {
    lines.push(
      `### ${group.name}`,
      "",
      "| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |",
      "| --- | ---: | ---: | ---: | --- | --- | --- |",
    );
    for (const check of group.checks) {
      lines.push(
        `| ${cell(check.label)} | ${check.sampleCount} | ${formatRatio(check.numerator, check.denominator)} | ${formatValue(check.value, check.unit)} | ${cell(check.threshold)} | ${statusLabel(check.status)} | ${cell(check.notEvaluatedReason ?? "—")} |`,
      );
    }
    lines.push("");
  }
}

function appendTtftDetails(lines: string[], metrics: AggregateMetrics): void {
  const rows = [
    { label: "总 TTFT", metric: metrics.firstChunkTtft },
    { label: "t_step0", metric: metrics.ttftSegments.step0 },
    { label: "t_queue_to_talker", metric: metrics.ttftSegments.queueToTalker },
    { label: "t_talker_first_token", metric: metrics.ttftSegments.talkerFirstToken },
    { label: "t_guard_buffer", metric: metrics.ttftSegments.guardBuffer },
  ];
  lines.push(
    "### 首 chunk TTFT 总时延与四段分解",
    "",
    "| 指标 | 样本数 | P50 | P95 | Max(P100) |",
    "| --- | ---: | ---: | ---: | ---: |",
  );
  for (const row of rows) {
    lines.push(
      `| ${row.label} | ${row.metric.sampleCount} | ${formatValue(row.metric.p50Ms, "ms")} | ${formatValue(row.metric.p95Ms, "ms")} | ${formatValue(row.metric.maxMs, "ms")} |`,
    );
  }
  lines.push(
    "",
    "### 首 chunk TTFT 五档分桶",
    "",
    "| 分桶 | 样本数 | 占比 |",
    "| --- | ---: | ---: |",
  );
  for (const bucket of metrics.ttftBuckets) {
    lines.push(
      `| ${bucket.label} | ${bucket.sampleCount} | ${formatValue(bucket.ratio, "ratio")} |`,
    );
  }
  lines.push("");
}

function formatValue(value: number | null, unit: "ms" | "ratio" | "count" | "score"): string {
  if (value === null) return "—";
  if (unit === "ratio") return `${(value * 100).toFixed(2)}%`;
  if (unit === "ms") return `${value.toFixed(2)}ms`;
  if (unit === "score") return value.toFixed(2);
  return String(value);
}

function formatRatio(numerator: number | null, denominator: number | null): string {
  return numerator === null || denominator === null ? "—" : `${numerator}/${denominator}`;
}

function formatNullableNumber(value: number | null): string {
  return value === null ? "—" : String(value);
}

function statusLabel(status: "pass" | "fail" | "not_evaluated"): string {
  return status === "pass" ? "pass" : status === "fail" ? "**fail**" : "not_evaluated";
}

function runModeLabel(mode: BenchmarkReport["runMode"]): string {
  switch (mode) {
    case "empty":
      return "无运行";
    case "live":
      return "live（真实模型）";
    case "annotated":
      return "annotated（标签回放）";
    case "mixed":
      return "mixed（live + annotated）";
  }
}

function categoryLabel(category: BenchmarkCategory): string {
  switch (category) {
    case "burst":
      return "连发聚合";
    case "intent":
      return "意图与姿态";
    case "preempt":
      return "抢占与取消";
    case "memory":
      return "记忆";
    case "idle":
      return "冷场与主动表达";
    case "noise":
      return "噪声与忽略";
  }
}

function cell(value: string): string {
  return value.replace(/\|/gu, "\\|").replace(/\r?\n/gu, "<br>");
}
