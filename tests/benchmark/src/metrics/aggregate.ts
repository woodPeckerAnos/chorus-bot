import type {
  AggregateGroup,
  AggregateMetrics,
  AggregateThresholds,
  MetricEvaluation,
} from "./types.js";
import { DEFAULT_AGGREGATE_THRESHOLDS } from "./types.js";
import { countCheck, latencyCheck, observationCheck, ratioCheck } from "./checks.js";
import {
  ANNOTATED_REASON,
  burstMetric,
  combineRatios,
  latencyMetric,
  percent,
  ratioMetric,
  ttftLatencyMetric,
} from "./primitives.js";
import { aggregateTtftSegments, ttftBucketMetrics } from "./turn-ttft.js";

export function aggregateMetrics(
  evaluations: readonly MetricEvaluation[],
  thresholds: AggregateThresholds = DEFAULT_AGGREGATE_THRESHOLDS,
): AggregateMetrics {
  const step0Samples = evaluations.flatMap((item) => [...item.metrics.step0SamplesMs]);
  const ttftSamples = evaluations.flatMap((item) => [...item.metrics.firstChunkTtftSamplesMs]);
  const turnTtftSamples = evaluations.flatMap((item) => [...item.metrics.turnTtftSamples]);
  const coalesceWaitSamples = evaluations.flatMap((item) => [
    ...item.metrics.coalesceWaitSamplesMs,
  ]);
  const prefetchSamples = evaluations.flatMap((item) => [
    ...item.metrics.prefetchDurationSamplesMs,
  ]);
  const burstSamples = evaluations.flatMap((item) => [...item.metrics.burstDeltaSamplesMs]);
  const allAnnotated =
    evaluations.length > 0 &&
    evaluations.every((item) => item.configuration.llmMode === "annotated");
  const annotatedReason = allAnnotated ? ANNOTATED_REASON : "没有可评估的 live 标签样本";

  const aggregate: Omit<AggregateMetrics, "groups"> = {
    runCount: evaluations.length,
    liveRunCount: evaluations.filter((item) => item.configuration.llmMode === "live").length,
    annotatedRunCount: evaluations.filter((item) => item.configuration.llmMode === "annotated")
      .length,
    realRunCount: evaluations.filter((item) => item.scenario.provenance === "qqbot-dsh").length,
    syntheticRunCount: evaluations.filter((item) => item.scenario.provenance === "synthetic")
      .length,
    step0: latencyMetric(step0Samples),
    firstChunkTtft: ttftLatencyMetric(ttftSamples),
    ttftSegments: aggregateTtftSegments(turnTtftSamples),
    ttftBuckets: ttftBucketMetrics(ttftSamples),
    top10SlowestTurns: [...turnTtftSamples]
      .sort((left, right) => right.totalTtftMs - left.totalTtftMs)
      .slice(0, 10),
    coalesceWait: latencyMetric(coalesceWaitSamples),
    prefetchDuration: latencyMetric(prefetchSamples),
    prefetchOver80msCount: sum(evaluations, (item) => item.metrics.prefetchOver80msCount),
    burstDelta: burstMetric(burstSamples),
    postureAccuracy: combineRatios(
      evaluations.map((item) => item.metrics.postureAccuracy),
      annotatedReason,
    ),
    interruptAccuracy: combineRatios(
      evaluations.map((item) => item.metrics.interruptAccuracy),
      annotatedReason,
    ),
    cancelControlAccuracy: combineRatios(
      evaluations.map((item) => item.metrics.cancelControlAccuracy),
      annotatedReason,
    ),
    forbiddenToolTriggerRate: combineRatios(
      evaluations.map((item) => item.metrics.forbiddenToolTriggerRate),
      annotatedReason,
    ),
    requiredToolRecall: combineRatios(
      evaluations.map((item) => item.metrics.requiredToolRecall),
      annotatedReason,
    ),
    requiredToolPrecision: combineRatios(
      evaluations.map((item) => item.metrics.requiredToolPrecision),
      annotatedReason,
    ),
    unsatisfiableLabelCount: sum(evaluations, (item) => item.metrics.unsatisfiableLabelCount),
    unexpectedDispatchCount: sum(evaluations, (item) => item.metrics.unexpectedDispatchCount),
    missedDispatchCount: sum(evaluations, (item) => item.metrics.missedDispatchCount),
    entryRouteDecisionCount: sum(evaluations, (item) => item.metrics.entryRouteDecisionCount),
    holdFallbackRate: combineRatios(
      evaluations.map((item) => item.metrics.holdFallbackRate),
      "没有符合 HOLD 降级条件的样本",
    ),
    prefetchHitRate: combineRatios(
      evaluations.map((item) => item.metrics.prefetchHitRate),
      "没有 expectMemory=true 的预取样本",
    ),
    staleReceiptLeakCount: sum(evaluations, (item) => item.metrics.staleReceiptLeakCount),
    capabilityConflictCount: sum(evaluations, (item) => item.metrics.capabilityConflictCount),
    mechanicalReceiptCount: sum(evaluations, (item) => item.metrics.mechanicalReceiptCount),
    mechanicalReceiptRate: combineRatios(
      evaluations.map((item) => item.metrics.mechanicalReceiptRate),
      "没有实际 Bot 文本消息，无法计算机械回执占比",
    ),
    botMessageCount: sum(evaluations, (item) => item.metrics.botMessageCount),
    duplicateSparkDeliveryCount: sum(
      evaluations,
      (item) => item.metrics.duplicateSparkDeliveryCount,
    ),
    stateVersionRegressionCount: sum(
      evaluations,
      (item) => item.metrics.stateVersionRegressionCount,
    ),
    memoryPollutionCount: sum(evaluations, (item) => item.metrics.memoryPollutionCount),
    memoryExtractionFallbackCount: sum(
      evaluations,
      (item) => item.metrics.memoryExtractionFallbackCount,
    ),
    sparkIdlePushCount: sum(evaluations, (item) => item.metrics.sparkIdlePushCount),
    errorCount: sum(evaluations, (item) => item.metrics.errorCount),
    finalStates: evaluations.map((item) => ({
      scenarioId: item.scenario.scenarioId,
      category: item.scenario.category,
      llmMode: item.configuration.llmMode,
      mindState: item.metrics.finalMindState,
      errorCount: item.metrics.errorCount,
    })),
  };

  const validFinalStates = aggregate.finalStates.filter(
    (item) =>
      Number.isInteger(item.mindState.stateVersion) &&
      item.mindState.stateVersion >= 0 &&
      item.mindState.sessionId.length > 0,
  ).length;
  const finalStateRatio = ratioMetric(validFinalStates, aggregate.runCount, "没有最终状态样本");
  const responseSpeed: AggregateGroup = {
    id: "response_speed",
    name: "响应速度",
    checks: [
      latencyCheck(
        "step0_p50",
        "Step 0 P50",
        aggregate.step0.p50Ms,
        aggregate.step0.sampleCount,
        thresholds.step0P50MaxMs,
        "p50",
        "<",
      ),
      latencyCheck(
        "step0_p95",
        "Step 0 P95",
        aggregate.step0.p95Ms,
        aggregate.step0.sampleCount,
        thresholds.step0P95MaxMs,
        "p95",
        "<",
      ),
      observationCheck(
        "ttft_p50",
        "首 chunk TTFT P50",
        aggregate.firstChunkTtft.p50Ms,
        aggregate.firstChunkTtft.sampleCount,
        "ms",
        "首版仅观测，不设通过阈值",
        "TTFT 首版只约束 P95；P50 仅展示观测值",
      ),
      latencyCheck(
        "ttft_p95",
        "首 chunk TTFT P95",
        aggregate.firstChunkTtft.p95Ms,
        aggregate.firstChunkTtft.sampleCount,
        thresholds.firstChunkP95MaxMs,
        "p95",
        "<",
      ),
      observationCheck(
        "ttft_max",
        "首 chunk TTFT Max(P100)",
        aggregate.firstChunkTtft.maxMs,
        aggregate.firstChunkTtft.sampleCount,
        "ms",
        "仅观测，不设通过阈值",
        "Max 使用 nearest-rank P100；空样本不判通过",
      ),
      observationCheck(
        "coalesce_wait_p95",
        "聚合窗额外等待 P95",
        aggregate.coalesceWait.p95Ms,
        aggregate.coalesceWait.sampleCount,
        "ms",
        "选窗观测，不设通过阈值",
        "仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟",
      ),
      latencyCheck(
        "prefetch_p50",
        "Prefetch P50",
        aggregate.prefetchDuration.p50Ms,
        aggregate.prefetchDuration.sampleCount,
        thresholds.prefetchP50MaxMs,
        "p50",
      ),
      latencyCheck(
        "prefetch_p95",
        "Prefetch P95",
        aggregate.prefetchDuration.p95Ms,
        aggregate.prefetchDuration.sampleCount,
        thresholds.prefetchP95MaxMs,
      ),
      countCheck(
        "prefetch_over_80",
        "Prefetch >80ms 数",
        aggregate.prefetchOver80msCount,
        aggregate.prefetchDuration.sampleCount,
        thresholds.prefetchOver80msMaxCount,
        "没有 Prefetch 时长样本",
      ),
      observationCheck(
        "burst_p50",
        "连发原始 delta P50",
        aggregate.burstDelta.p50Ms,
        aggregate.burstDelta.sampleCount,
        "ms",
        "选窗观测，不设通过阈值",
        "原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线",
      ),
      observationCheck(
        "burst_p80",
        "连发原始 delta P80",
        aggregate.burstDelta.p80Ms,
        aggregate.burstDelta.sampleCount,
        "ms",
        "选窗观测，不设通过阈值",
        "原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线",
      ),
    ],
  };
  const controlAccuracy: AggregateGroup = {
    id: "control_accuracy",
    name: "控制面精度",
    checks: [
      ratioCheck(
        "posture_accuracy",
        "姿态准确率",
        aggregate.postureAccuracy,
        `> ${percent(thresholds.postureAccuracyMin)}`,
        "gt",
        thresholds.postureAccuracyMin,
      ),
      ratioCheck(
        "interrupt_accuracy",
        "打断信号准确率",
        aggregate.interruptAccuracy,
        `> ${percent(thresholds.interruptAccuracyMin)}`,
        "gt",
        thresholds.interruptAccuracyMin,
      ),
      ratioCheck(
        "cancel_control_accuracy",
        "取消控制准确率",
        aggregate.cancelControlAccuracy,
        `> ${percent(thresholds.cancelControlAccuracyMin)}`,
        "gt",
        thresholds.cancelControlAccuracyMin,
      ),
      observationCheck(
        "unsatisfiable_labels",
        "因能力未登记而跳过的 live 标签行",
        aggregate.unsatisfiableLabelCount,
        aggregate.runCount,
        "count",
        "仅观测，不设通过阈值",
        "这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率",
      ),
      ratioCheck(
        "forbidden_tool",
        "FORBIDDEN 吐槽误触发率",
        aggregate.forbiddenToolTriggerRate,
        `< ${percent(thresholds.forbiddenToolTriggerRateMax)}`,
        "lt",
        thresholds.forbiddenToolTriggerRateMax,
      ),
      observationCheck(
        "required_tool_recall",
        "工具需求召回率",
        aggregate.requiredToolRecall.value,
        aggregate.requiredToolRecall.denominator,
        "ratio",
        "首版仅观测，不设通过阈值",
        aggregate.requiredToolRecall.notEvaluatedReason ?? "REQUIRED 回合中实际启动工具的比例",
      ),
      observationCheck(
        "required_tool_precision",
        "工具触发精确率",
        aggregate.requiredToolPrecision.value,
        aggregate.requiredToolPrecision.denominator,
        "ratio",
        "首版仅观测，不设通过阈值",
        aggregate.requiredToolPrecision.notEvaluatedReason ??
          "有明确工具标签的触发中，真正 REQUIRED 的比例",
      ),
      countCheck(
        "unexpected_dispatch",
        "入口意外派发数（IGNORE→STARTED）",
        aggregate.unexpectedDispatchCount,
        aggregate.entryRouteDecisionCount,
        0,
        "没有入口路由决策样本",
      ),
      countCheck(
        "missed_dispatch",
        "入口漏派发数（HANDLE→IGNORED）",
        aggregate.missedDispatchCount,
        aggregate.entryRouteDecisionCount,
        0,
        "没有入口路由决策样本",
      ),
      ratioCheck(
        "hold_fallback",
        "legacy HOLD BRIDGE/STALL 收敛率",
        aggregate.holdFallbackRate,
        `≥ ${percent(thresholds.holdFallbackRateMin)}`,
        "gte",
        thresholds.holdFallbackRateMin,
      ),
      countCheck(
        "errors",
        "运行错误数",
        aggregate.errorCount,
        aggregate.runCount,
        0,
        "没有场景运行样本",
      ),
    ],
  };
  const antiConflict: AggregateGroup = {
    id: "anti_conflict",
    name: "防互搏红线",
    checks: [
      countCheck(
        "stale_receipt",
        "取消后 stale 回执泄漏数",
        aggregate.staleReceiptLeakCount,
        aggregate.runCount,
        0,
        "没有场景运行样本",
      ),
      countCheck(
        "capability_conflict",
        "能力否认冲突数",
        aggregate.capabilityConflictCount,
        aggregate.runCount,
        0,
        "没有场景运行样本",
      ),
      countCheck(
        "duplicate_spark",
        "重复 Spark 播报数",
        aggregate.duplicateSparkDeliveryCount,
        aggregate.runCount,
        0,
        "没有场景运行样本",
      ),
      countCheck(
        "state_regression",
        "MindState 版本回退数",
        aggregate.stateVersionRegressionCount,
        aggregate.runCount,
        0,
        "没有场景运行样本",
      ),
      countCheck(
        "memory_pollution",
        "remember=false 记忆污染数",
        aggregate.memoryPollutionCount,
        aggregate.runCount,
        0,
        "没有场景运行样本",
      ),
    ],
  };
  const humanExperience: AggregateGroup = {
    id: "human_experience",
    name: "拟人体验",
    checks: [
      observationCheck(
        "prefetch_hit",
        "Prefetch 命中率",
        aggregate.prefetchHitRate.value,
        aggregate.prefetchHitRate.denominator,
        "ratio",
        "首版无基线，仅观测",
        aggregate.prefetchHitRate.notEvaluatedReason ??
          "设计未给记忆命中率基线；V0 只记录分子/分母供后续定基线",
      ),
      observationCheck(
        "mechanical_receipt_count",
        "机械回执数（观测）",
        aggregate.mechanicalReceiptCount,
        aggregate.runCount,
        "count",
        "保留计数；通过判定使用机械回执占比",
        "机械回执计数仅展示，实际 Bot 消息占比才参与 pass/fail",
      ),
      ratioCheck(
        "mechanical_receipt_rate",
        "机械回执占实际 Bot 消息比",
        aggregate.mechanicalReceiptRate,
        `< ${percent(thresholds.mechanicalReceiptRateMax)}`,
        "lt",
        thresholds.mechanicalReceiptRateMax,
      ),
      observationCheck(
        "memory_extraction_fallback",
        "已处理的记忆提取降级数",
        aggregate.memoryExtractionFallbackCount,
        aggregate.runCount,
        "count",
        "仅观测，不设通过阈值",
        "安全拒绝长期写入的侧车提取异常；与未捕获运行错误分开统计",
      ),
      observationCheck(
        "idle_spark_push",
        "Spark idle 实际推送数",
        aggregate.sparkIdlePushCount,
        aggregate.runCount,
      ),
      observationCheck(
        "spark_naturalness",
        "Spark 自然度 Judge V0",
        null,
        0,
        "score",
        `> ${thresholds.sparkNaturalnessMinExclusive.toFixed(1)}/5`,
        "Judge V0 尚未接入；不能把规则指标冒充自然度评分",
      ),
      ratioCheck("final_state", "最终 MindState 完整率", finalStateRatio, "= 100%", "gte", 1),
    ],
  };
  return { ...aggregate, groups: [responseSpeed, controlAccuracy, antiConflict, humanExperience] };
}

function sum(
  evaluations: readonly MetricEvaluation[],
  select: (item: MetricEvaluation) => number,
): number {
  return evaluations.reduce((total, item) => total + select(item), 0);
}
