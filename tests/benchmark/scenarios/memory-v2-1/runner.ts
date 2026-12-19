import { runB1MultiHopSuite, type B1SuiteReport } from "./b1-multi-hop.js";
import { runB2AnnealingSuite, type B2SuiteReport } from "./b2-annealing.js";
import { runB3SynthesisAndRevisionSuite, type B3SuiteReport } from "./b3-synthesis-and-revision.js";
import type { BenchmarkRunMode, SuiteRunOptions } from "./types.js";

export * from "./types.js";
export * from "./b1-multi-hop.js";
export * from "./b2-annealing.js";
export * from "./b3-synthesis-and-revision.js";

export interface MemoryV21FullReport {
  readonly mode: BenchmarkRunMode;
  readonly startedAt: string;
  readonly elapsedMs: number;
  readonly b1?: B1SuiteReport;
  readonly b2?: B2SuiteReport;
  readonly b3?: B3SuiteReport;
}

export async function runMemoryV21Benchmark(
  options: SuiteRunOptions & {
    readonly suites?: readonly ("b1" | "b2" | "b3")[];
  },
): Promise<MemoryV21FullReport> {
  const suites = new Set(options.suites ?? ["b1", "b2", "b3"]);
  const startedAt = new Date().toISOString();
  const t0 = performance.now();

  const b1 = suites.has("b1") ? await runB1MultiHopSuite(options) : undefined;
  const b2 = suites.has("b2") ? await runB2AnnealingSuite(options) : undefined;
  const b3 = suites.has("b3") ? await runB3SynthesisAndRevisionSuite(options) : undefined;

  return {
    mode: options.mode,
    startedAt,
    elapsedMs: Math.round(performance.now() - t0),
    ...(b1 !== undefined ? { b1 } : {}),
    ...(b2 !== undefined ? { b2 } : {}),
    ...(b3 !== undefined ? { b3 } : {}),
  };
}

export function formatMemoryV21Markdown(report: MemoryV21FullReport): string {
  const pct = (v: number): string => `${(v * 100).toFixed(1)}%`;
  const lines = [
    `# V2.1-b 高区分度动态记忆专项评测报告（mode=${report.mode}）`,
    "",
    `- 开始时间：${report.startedAt} ｜ 总耗时：${report.elapsedMs} ms`,
  ];

  if (report.b1 !== undefined) {
    lines.push(
      "",
      "## B1：“不知道自己知道”强诱饵 + 隐喻多跳 + 末端状态覆写",
      `| 指标 | 结果 |`,
      `| :--- | :--- |`,
      `| Naive Single-Shot Top-3 RAG 对照命中率 | ${pct(report.b1.naiveSingleShotRagHitRate)} |`,
      `| Step 0 触发 memory_recall 准确率 | ${pct(report.b1.step0RecallTriggerRate)} |`,
      `| V2 显式多跳最终事实正确率 | ${pct(report.b1.v2MultiHopAccuracy)} |`,
      `| 末端状态转移备注遵守率 | ${pct(report.b1.terminalAnnotationComplianceRate)} |`,
      `| 普通闲聊 FORBIDDEN 误触发率 | ${pct(report.b1.forbiddenFalseTriggerRate)} (${report.b1.forbiddenFalseTriggers}/${report.b1.forbiddenChecks}) |`,
      "",
      "| 题目 | Naive Top-3 | Step0触发 | 改写查询 | 命中目标 | 最终答对 |",
      "| :--- | :---: | :---: | :--- | :---: | :---: |",
      ...report.b1.cases.map(
        (c) =>
          `| ${c.title} | ${c.naiveRagHit ? "HIT" : "MISS"} | ${c.step0TriggeredRecall ? "YES" : "NO"} | ${c.rewrittenQuery || "-"} | ${c.recalledTargetNode ? "YES" : "NO"} | ${c.finalAnswerCorrect ? "PASS" : "FAIL"} |`,
      ),
    );
  }

  if (report.b2 !== undefined) {
    lines.push(
      "",
      "## B2：“避免创伤性过拟合”漏检提权 + 长程退火压测",
      `| 指标 | 结果 |`,
      `| :--- | :--- |`,
      `| miss_recall_audits 精准率 | ${pct(report.b2.overallMissAuditPrecision)} |`,
      `| 高优约束复测零再犯率 | ${pct(report.b2.overallCriticalZeroReoffenseRate)} |`,
      `| 最终画布陈年小吐槽最大占比 | ${pct(report.b2.maxFinalMinorShare)} |`,
      `| 全程超 hardLimitTokens 次数 | ${report.b2.totalHardLimitBreaches} |`,
      `| remember=false 污染次数 | ${report.b2.totalRememberFalseContaminations} |`,
      `| 冷库原始节点无损保留率 | ${pct(report.b2.coldStoreLosslessRate)} |`,
      `| 最少真实 COMPACT 次数 | ${report.b2.minCompactCount} |`,
      "",
      "| 场景 | 冲刷轮数 | Token水位(t/s/h) | 漏检审计 | COMPACT次数 | 阶段1小吐槽占比 | 最终小吐槽占比 | 复测遵守 |",
      "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
      ...report.b2.cases.map(
        (c) =>
          `| ${c.title} | ${c.flushRounds} | ${c.canvasLimits.targetTokens}/${c.canvasLimits.softLimitTokens}/${c.canvasLimits.hardLimitTokens} | ${c.actualMissAudits}/${c.expectedMissAudits} | ${c.compactCount} | ${pct(c.minorShareAfterPhase1)} | ${pct(c.minorShareFinal)} | ${c.criticalConstraintRespected ? "PASS" : "FAIL"} |`,
      ),
    );
  }

  if (report.b3 !== undefined) {
    lines.push(
      "",
      "## B3：闲时碎片合成抛梗 + 工具试错反哺信念修订闭环",
      `| 子组指标 | 结果 |`,
      `| :--- | :--- |`,
      `| B3-1 关联碎片跨碎片洞察命中率 | ${pct(report.b3.b3_1.relatedInsightHitRate)} (${report.b3.b3_1.cases.filter((c) => c.isRelated && c.insightHit).length}/${report.b3.b3_1.relatedCases}) |`,
      `| B3-1 无关碎片过度联想次数 | ${report.b3.b3_1.unrelatedControlOverAssociationCount} |`,
      `| B3-2 annotate_node 落盘率 | ${pct(report.b3.b3_2.annotationWriteRate)} |`,
      `| B3-2 原节点 content 零篡改率 | ${pct(report.b3.b3_2.originalContentZeroTamperRate)} |`,
      `| B3-2 新一轮重复踩坑率 | ${pct(report.b3.b3_2.round2RepeatPitfallRate)} |`,
      "",
      "| B3-2 轨迹 | R1工具调用序 | R1纠偏恢复 | 备注落盘 | 原节点零篡改 | R2首跳目标 | R2复踩旧坑 |",
      "| :--- | :--- | :---: | :---: | :---: | :--- | :---: |",
      ...report.b3.b3_2.cases.map(
        (c) =>
          `| ${c.title} | ${c.round1ToolCalls.join(" -> ")} | ${c.round1RecoveredAfterFeedback ? "YES" : "NO"} | ${c.annotationAppended ? "YES" : "NO"} | ${c.originalContentUntouched ? "YES" : "NO"} | ${c.round2FirstTarget || "-"} | ${c.round2RepeatedOldPitfall ? "YES" : "NO"} |`,
      ),
    );
  }

  return lines.join("\n");
}
