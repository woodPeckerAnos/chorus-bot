import type { DomainEvent, MindState, StanceFrame } from "@chorus-bot/contracts";
import { findInputByUserText, mergedExpectationForInput } from "./expectations.js";
import type { RedlineEvaluation } from "./redlines.js";
import type {
  BenchmarkCategory,
  BenchmarkScenario,
  TurnExpectation,
} from "./schema.js";
import type { RunConfiguration, ScenarioRun, TraceEvent } from "./trace.js";

export type EvaluationStatus = "evaluated" | "not_evaluated";
export type CheckStatus = "pass" | "fail" | "not_evaluated";

export interface RatioMetric {
  readonly value: number | null;
  readonly numerator: number;
  readonly denominator: number;
  readonly status: EvaluationStatus;
  readonly notEvaluatedReason: string | null;
}

export interface LatencyMetric {
  readonly sampleCount: number;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
}

/** TTFT 及其分段额外展示 Max（nearest-rank P100）；不改变 Step0/Prefetch 的既有结构。 */
export interface TtftLatencyMetric extends LatencyMetric {
  readonly maxMs: number | null;
}

export interface TtftSegmentMetrics {
  readonly step0: TtftLatencyMetric;
  readonly queueToTalker: TtftLatencyMetric;
  readonly talkerFirstToken: TtftLatencyMetric;
  readonly guardBuffer: TtftLatencyMetric;
}

export type TtftBucketKey = "lt_1s" | "1s_to_2s" | "2s_to_4s" | "4s_to_8s" | "gte_8s";
export type TtftBucketLabel = "<1s" | "[1,2)s" | "[2,4)s" | "[4,8)s" | ">=8s";

export interface TtftBucket {
  readonly key: TtftBucketKey;
  readonly label: TtftBucketLabel;
}

export interface TtftBucketMetric extends TtftBucket {
  readonly sampleCount: number;
  readonly ratio: number | null;
}

/** 一个具有有效总 TTFT 的回合；缺少 turnLatencyTrace 时诊断字段为 null，绝不补零。 */
export interface TurnTtftSample {
  readonly scenarioId: string;
  readonly turnId: string;
  readonly posture: StanceFrame["posture"];
  readonly totalTtftMs: number;
  readonly step0Ms: number | null;
  readonly queueToTalkerMs: number | null;
  readonly talkerFirstTokenMs: number | null;
  readonly guardBufferMs: number | null;
  readonly step0Attempts: number | null;
  readonly step0FallbackUsed: boolean | null;
  readonly holdWaitMs: number | null;
  readonly droppedReasoningChars: number | null;
  readonly outputGuardBufferedChars: number | null;
}

export interface BurstDeltaMetric {
  readonly sampleCount: number;
  readonly p50Ms: number | null;
  readonly p80Ms: number | null;
}

export interface ScenarioMetrics {
  readonly step0: LatencyMetric;
  readonly step0SamplesMs: readonly number[];
  readonly firstChunkTtft: TtftLatencyMetric;
  readonly firstChunkTtftSamplesMs: readonly number[];
  readonly turnTtftSamples: readonly TurnTtftSample[];
  /** 聚合窗口额外增加的等待：INPUT_STARTED 减去首个分片到达时刻。 */
  readonly coalesceWait: LatencyMetric;
  readonly coalesceWaitSamplesMs: readonly number[];
  readonly postureAccuracy: RatioMetric;
  /** 打断信号准确率：实际 interruptCurrentSpeech 对比 expectedInterrupt；独立指标，不混入姿态。 */
  readonly interruptAccuracy: RatioMetric;
  /** 取消控制准确率：实际是否产生有效取消对比 expectedCancel；覆盖漏取消与误取消。 */
  readonly cancelControlAccuracy: RatioMetric;
  readonly forbiddenToolTriggerRate: RatioMetric;
  /** REQUIRED 回合中确实启动工具的比例；annotated 下不评估。 */
  readonly requiredToolRecall: RatioMetric;
  /** 有明确 REQUIRED/FORBIDDEN 标签的工具触发中，真正 REQUIRED 的比例。 */
  readonly requiredToolPrecision: RatioMetric;
  /** 要求本次运行未登记能力的 live 标签行数；这些行不计入姿态准确率。 */
  readonly unsatisfiableLabelCount: number;
  readonly unexpectedDispatchCount: number;
  readonly missedDispatchCount: number;
  readonly entryRouteDecisionCount: number;
  readonly holdEligible: number;
  readonly holdFallbackCount: number;
  readonly holdFallbackRate: RatioMetric;
  readonly staleReceiptLeakCount: number;
  readonly capabilityConflictCount: number;
  readonly mechanicalReceiptCount: number;
  readonly mechanicalReceiptRate: RatioMetric;
  readonly botMessageCount: number;
  readonly duplicateSparkDeliveryCount: number;
  readonly stateVersionRegressionCount: number;
  readonly memoryPollutionCount: number;
  readonly memoryExtractionFallbackCount: number;
  readonly sparkIdlePushCount: number;
  readonly prefetchHitRate: RatioMetric;
  readonly prefetchDuration: LatencyMetric;
  readonly prefetchDurationSamplesMs: readonly number[];
  readonly prefetchOver80msCount: number;
  readonly burstDelta: BurstDeltaMetric;
  readonly burstDeltaSamplesMs: readonly number[];
  readonly finalMindState: MindState;
  readonly errorCount: number;
}

export interface MetricEvaluation {
  readonly scenario: BenchmarkScenario;
  readonly configuration: RunConfiguration;
  readonly metrics: ScenarioMetrics;
}

export interface AggregateThresholds {
  readonly step0P50MaxMs: number;
  readonly step0P95MaxMs: number;
  readonly firstChunkP95MaxMs: number;
  readonly prefetchP50MaxMs: number;
  readonly prefetchP95MaxMs: number;
  readonly prefetchOver80msMaxCount: number;
  readonly postureAccuracyMin: number;
  readonly interruptAccuracyMin: number;
  readonly cancelControlAccuracyMin: number;
  readonly forbiddenToolTriggerRateMax: number;
  readonly mechanicalReceiptRateMax: number;
  readonly sparkNaturalnessMinExclusive: number;
  readonly holdFallbackRateMin: number;
}

export const DEFAULT_AGGREGATE_THRESHOLDS: AggregateThresholds = {
  step0P50MaxMs: 220,
  step0P95MaxMs: 350,
  firstChunkP95MaxMs: 900,
  prefetchP50MaxMs: 80,
  prefetchP95MaxMs: 80,
  prefetchOver80msMaxCount: 0,
  postureAccuracyMin: 0.9,
  interruptAccuracyMin: 0.9,
  cancelControlAccuracyMin: 0.9,
  forbiddenToolTriggerRateMax: 0.05,
  mechanicalReceiptRateMax: 0.05,
  sparkNaturalnessMinExclusive: 4,
  holdFallbackRateMin: 1,
};

export type AggregateGroupId = "response_speed" | "control_accuracy" | "anti_conflict" | "human_experience";
export type AggregateGroupName = "响应速度" | "控制面精度" | "防互搏红线" | "拟人体验";

export interface AggregateCheck {
  readonly key: string;
  readonly label: string;
  readonly sampleCount: number;
  readonly value: number | null;
  readonly unit: "ms" | "ratio" | "count" | "score";
  readonly numerator: number | null;
  readonly denominator: number | null;
  readonly threshold: string;
  readonly status: CheckStatus;
  readonly notEvaluatedReason: string | null;
}

export interface AggregateGroup {
  readonly id: AggregateGroupId;
  readonly name: AggregateGroupName;
  readonly checks: readonly AggregateCheck[];
}

export interface FinalStateSummary {
  readonly scenarioId: string;
  readonly category: BenchmarkCategory;
  readonly llmMode: RunConfiguration["llmMode"];
  readonly mindState: MindState;
  readonly errorCount: number;
}

export interface AggregateMetrics {
  readonly runCount: number;
  readonly liveRunCount: number;
  readonly annotatedRunCount: number;
  readonly realRunCount: number;
  readonly syntheticRunCount: number;
  readonly step0: LatencyMetric;
  readonly firstChunkTtft: TtftLatencyMetric;
  readonly ttftSegments: TtftSegmentMetrics;
  readonly ttftBuckets: readonly TtftBucketMetric[];
  readonly top10SlowestTurns: readonly TurnTtftSample[];
  readonly coalesceWait: LatencyMetric;
  readonly prefetchDuration: LatencyMetric;
  readonly prefetchOver80msCount: number;
  readonly burstDelta: BurstDeltaMetric;
  readonly postureAccuracy: RatioMetric;
  /** 打断信号准确率：实际 interruptCurrentSpeech 对比 expectedInterrupt；独立指标，不混入姿态。 */
  readonly interruptAccuracy: RatioMetric;
  /** 取消控制准确率：实际是否产生有效取消对比 expectedCancel；覆盖漏取消与误取消。 */
  readonly cancelControlAccuracy: RatioMetric;
  readonly forbiddenToolTriggerRate: RatioMetric;
  /** REQUIRED 回合中确实启动工具的比例；annotated 下不评估。 */
  readonly requiredToolRecall: RatioMetric;
  /** 有明确 REQUIRED/FORBIDDEN 标签的工具触发中，真正 REQUIRED 的比例。 */
  readonly requiredToolPrecision: RatioMetric;
  /** 要求本次运行未登记能力的 live 标签行数；这些行不计入姿态准确率。 */
  readonly unsatisfiableLabelCount: number;
  readonly unexpectedDispatchCount: number;
  readonly missedDispatchCount: number;
  readonly entryRouteDecisionCount: number;
  readonly holdFallbackRate: RatioMetric;
  readonly prefetchHitRate: RatioMetric;
  readonly staleReceiptLeakCount: number;
  readonly capabilityConflictCount: number;
  readonly mechanicalReceiptCount: number;
  readonly mechanicalReceiptRate: RatioMetric;
  readonly botMessageCount: number;
  readonly duplicateSparkDeliveryCount: number;
  readonly stateVersionRegressionCount: number;
  readonly memoryPollutionCount: number;
  readonly memoryExtractionFallbackCount: number;
  readonly sparkIdlePushCount: number;
  readonly errorCount: number;
  readonly finalStates: readonly FinalStateSummary[];
  /** 固定顺序：响应速度、控制面精度、防互搏红线、拟人体验。 */
  readonly groups: readonly [AggregateGroup, AggregateGroup, AggregateGroup, AggregateGroup];
}

const ANNOTATED_REASON = "not_evaluated: annotated 模式只回放黄金标签/预标注，不代表模型路由或工具决策准确率";

const TTFT_BUCKETS = [
  { key: "lt_1s", label: "<1s", minMs: 0, maxMs: 1_000 },
  { key: "1s_to_2s", label: "[1,2)s", minMs: 1_000, maxMs: 2_000 },
  { key: "2s_to_4s", label: "[2,4)s", minMs: 2_000, maxMs: 4_000 },
  { key: "4s_to_8s", label: "[4,8)s", minMs: 4_000, maxMs: 8_000 },
  { key: "gte_8s", label: ">=8s", minMs: 8_000, maxMs: Number.POSITIVE_INFINITY },
] as const;

/** 五档均采用下闭上开；负数和 NaN/Infinity 不是有效 TTFT 样本。 */
export function ttftBucket(ttftMs: number): TtftBucket {
  if (!Number.isFinite(ttftMs) || ttftMs < 0) throw new RangeError("TTFT 必须是非负有限数");
  const bucket = TTFT_BUCKETS.find((item) => ttftMs >= item.minMs && ttftMs < item.maxMs);
  if (bucket === undefined) throw new RangeError("TTFT 无法分桶");
  return { key: bucket.key, label: bucket.label };
}

/** 排序后的 nearest-rank：索引为 ceil(p * n) - 1；空样本返回 null。 */
export function nearestRankPercentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  if (!Number.isFinite(p) || p <= 0 || p > 1) throw new RangeError("p 必须位于 (0, 1]");
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil(p * sorted.length) - 1] ?? null;
}

export function evaluateScenarioMetrics(run: ScenarioRun, redlines: RedlineEvaluation): ScenarioMetrics {
  const inputs = firstInputs(run.timeline);
  const arrivals = firstArrivals(run.timeline);
  const stances = firstStances(run.timeline);
  const expectations = new Map(run.scenario.expectations.map((item) => [item.messageId, item]));

  const step0SamplesMs: number[] = [];
  const firstChunkTtftSamplesMs: number[] = [];
  const turnTtftSamples: TurnTtftSample[] = [];
  const coalesceWaitSamplesMs: number[] = [];
  for (const [turnId, input] of inputs) {
    const stance = stances.get(turnId);
    if (stance === undefined || stance.index < input.index) continue;
    const step0 = stance.event.tMs - input.event.tMs;
    if (Number.isFinite(step0) && step0 >= 0) step0SamplesMs.push(step0);
    // 用户视角的到达时刻：有聚合分片时取首片到达，否则就是 INPUT_STARTED。
    const arrival = arrivals.get(turnId) ?? input;
    const wait = input.event.tMs - arrival.event.tMs;
    if (Number.isFinite(wait) && wait > 0) coalesceWaitSamplesMs.push(wait);
    const chunk = run.timeline.find((event, index) =>
      index > input.index &&
      event.turnId === turnId &&
      event.type === "GATEWAY_CHUNK" &&
      typeof event.payload?.["deltaText"] === "string" &&
      event.payload["deltaText"].length > 0
    );
    if (chunk === undefined) continue;
    const ttft = chunk.tMs - arrival.event.tMs;
    if (!Number.isFinite(ttft) || ttft < 0) continue;
    firstChunkTtftSamplesMs.push(ttft);
    turnTtftSamples.push(makeTurnTtftSample(
      run.scenario.scenarioId,
      turnId,
      stance.stance.posture,
      ttft,
      chunk.payload?.["turnLatencyTrace"],
    ));
  }

  const labeledTurns = observedLabeledTurns(run.timeline, expectations);
  const registered = registeredCapabilities(run);
  const control = run.configuration.llmMode === "annotated"
    ? {
        posture: notEvaluatedRatio(ANNOTATED_REASON),
        interrupt: notEvaluatedRatio(ANNOTATED_REASON),
        cancel: notEvaluatedRatio(ANNOTATED_REASON),
        skipped: 0,
      }
    : evaluateControlAccuracy(run, labeledTurns, stances, registered);
  const postureAccuracy = control.posture;
  const toolMetrics = run.configuration.llmMode === "annotated"
    ? {
        forbidden: notEvaluatedRatio(ANNOTATED_REASON),
        recall: notEvaluatedRatio(ANNOTATED_REASON),
        precision: notEvaluatedRatio(ANNOTATED_REASON),
      }
    : evaluateToolMetrics(run, labeledTurns);
  const forbiddenToolTriggerRate = toolMetrics.forbidden;

  const prefetch = evaluatePrefetch(run, inputs, expectations);
  const burstDeltaSamplesMs = rawBurstDeltas(run.scenario);
  const traceErrorCount = run.timeline.filter((event) => event.type === "ERROR").length;

  return {
    step0: latencyMetric(step0SamplesMs),
    step0SamplesMs,
    firstChunkTtft: ttftLatencyMetric(firstChunkTtftSamplesMs),
    firstChunkTtftSamplesMs,
    turnTtftSamples,
    coalesceWait: latencyMetric(coalesceWaitSamplesMs),
    coalesceWaitSamplesMs,
    postureAccuracy,
    interruptAccuracy: control.interrupt,
    cancelControlAccuracy: control.cancel,
    forbiddenToolTriggerRate,
    requiredToolRecall: toolMetrics.recall,
    requiredToolPrecision: toolMetrics.precision,
    unsatisfiableLabelCount: control.skipped,
    unexpectedDispatchCount: redlines.unexpectedDispatchCount,
    missedDispatchCount: redlines.missedDispatchCount,
    entryRouteDecisionCount: redlines.entryRouteDecisionCount,
    holdEligible: redlines.holdEligible,
    holdFallbackCount: redlines.holdFallbackCount,
    holdFallbackRate: ratioMetric(
      redlines.holdFallbackCount,
      redlines.holdEligible,
      "无初始 HOLD 且未被提前 DONE/后续 stance 取消的降级样本",
    ),
    staleReceiptLeakCount: redlines.staleReceiptLeakCount,
    capabilityConflictCount: redlines.capabilityConflictCount,
    mechanicalReceiptCount: redlines.mechanicalReceiptCount,
    mechanicalReceiptRate: ratioMetric(
      redlines.mechanicalReceiptCount,
      redlines.botMessageCount,
      "没有实际 Bot 文本消息，无法计算机械回执占比",
    ),
    botMessageCount: redlines.botMessageCount,
    duplicateSparkDeliveryCount: redlines.duplicateSparkDeliveryCount,
    stateVersionRegressionCount: redlines.stateVersionRegressionCount,
    memoryPollutionCount: redlines.memoryPollutionCount,
    memoryExtractionFallbackCount: run.timeline.filter((event) => event.type === "MEMORY_EXTRACTION_FALLBACK").length,
    sparkIdlePushCount: redlines.sparkIdlePushCount,
    prefetchHitRate: prefetch.hitRate,
    prefetchDuration: latencyMetric(prefetch.durationsMs),
    prefetchDurationSamplesMs: prefetch.durationsMs,
    prefetchOver80msCount: prefetch.durationsMs.filter((value) => value > 80).length,
    burstDelta: burstMetric(burstDeltaSamplesMs),
    burstDeltaSamplesMs,
    finalMindState: run.finalMindState,
    // recorder.errors 与 ERROR 轨迹通常是同一事实的两个投影，取较大值避免双计或漏计。
    errorCount: Math.max(run.errors.length, traceErrorCount),
  };
}

export function aggregateMetrics(
  evaluations: readonly MetricEvaluation[],
  thresholds: AggregateThresholds = DEFAULT_AGGREGATE_THRESHOLDS,
): AggregateMetrics {
  const step0Samples = evaluations.flatMap((item) => [...item.metrics.step0SamplesMs]);
  const ttftSamples = evaluations.flatMap((item) => [...item.metrics.firstChunkTtftSamplesMs]);
  const turnTtftSamples = evaluations.flatMap((item) => [...item.metrics.turnTtftSamples]);
  const coalesceWaitSamples = evaluations.flatMap((item) => [...item.metrics.coalesceWaitSamplesMs]);
  const prefetchSamples = evaluations.flatMap((item) => [...item.metrics.prefetchDurationSamplesMs]);
  const burstSamples = evaluations.flatMap((item) => [...item.metrics.burstDeltaSamplesMs]);
  const allAnnotated = evaluations.length > 0 && evaluations.every((item) => item.configuration.llmMode === "annotated");
  const annotatedReason = allAnnotated ? ANNOTATED_REASON : "没有可评估的 live 标签样本";

  const aggregate: Omit<AggregateMetrics, "groups"> = {
    runCount: evaluations.length,
    liveRunCount: evaluations.filter((item) => item.configuration.llmMode === "live").length,
    annotatedRunCount: evaluations.filter((item) => item.configuration.llmMode === "annotated").length,
    realRunCount: evaluations.filter((item) => item.scenario.provenance === "qqbot-dsh").length,
    syntheticRunCount: evaluations.filter((item) => item.scenario.provenance === "synthetic").length,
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
    postureAccuracy: combineRatios(evaluations.map((item) => item.metrics.postureAccuracy), annotatedReason),
    interruptAccuracy: combineRatios(evaluations.map((item) => item.metrics.interruptAccuracy), annotatedReason),
    cancelControlAccuracy: combineRatios(evaluations.map((item) => item.metrics.cancelControlAccuracy), annotatedReason),
    forbiddenToolTriggerRate: combineRatios(evaluations.map((item) => item.metrics.forbiddenToolTriggerRate), annotatedReason),
    requiredToolRecall: combineRatios(evaluations.map((item) => item.metrics.requiredToolRecall), annotatedReason),
    requiredToolPrecision: combineRatios(evaluations.map((item) => item.metrics.requiredToolPrecision), annotatedReason),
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
    duplicateSparkDeliveryCount: sum(evaluations, (item) => item.metrics.duplicateSparkDeliveryCount),
    stateVersionRegressionCount: sum(evaluations, (item) => item.metrics.stateVersionRegressionCount),
    memoryPollutionCount: sum(evaluations, (item) => item.metrics.memoryPollutionCount),
    memoryExtractionFallbackCount: sum(evaluations, (item) => item.metrics.memoryExtractionFallbackCount),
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

  const validFinalStates = aggregate.finalStates.filter((item) =>
    Number.isInteger(item.mindState.stateVersion) && item.mindState.stateVersion >= 0 && item.mindState.sessionId.length > 0
  ).length;
  const finalStateRatio = ratioMetric(validFinalStates, aggregate.runCount, "没有最终状态样本");
  const responseSpeed: AggregateGroup = {
    id: "response_speed",
    name: "响应速度",
    checks: [
      latencyCheck("step0_p50", "Step 0 P50", aggregate.step0.p50Ms, aggregate.step0.sampleCount, thresholds.step0P50MaxMs, "p50", "<"),
      latencyCheck("step0_p95", "Step 0 P95", aggregate.step0.p95Ms, aggregate.step0.sampleCount, thresholds.step0P95MaxMs, "p95", "<"),
      observationCheck("ttft_p50", "首 chunk TTFT P50", aggregate.firstChunkTtft.p50Ms, aggregate.firstChunkTtft.sampleCount, "ms", "首版仅观测，不设通过阈值", "TTFT 首版只约束 P95；P50 仅展示观测值"),
      latencyCheck("ttft_p95", "首 chunk TTFT P95", aggregate.firstChunkTtft.p95Ms, aggregate.firstChunkTtft.sampleCount, thresholds.firstChunkP95MaxMs, "p95", "<"),
      observationCheck("ttft_max", "首 chunk TTFT Max(P100)", aggregate.firstChunkTtft.maxMs, aggregate.firstChunkTtft.sampleCount, "ms", "仅观测，不设通过阈值", "Max 使用 nearest-rank P100；空样本不判通过"),
      observationCheck("coalesce_wait_p95", "聚合窗额外等待 P95", aggregate.coalesceWait.p95Ms, aggregate.coalesceWait.sampleCount, "ms", "选窗观测，不设通过阈值", "仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟"),
      latencyCheck("prefetch_p50", "Prefetch P50", aggregate.prefetchDuration.p50Ms, aggregate.prefetchDuration.sampleCount, thresholds.prefetchP50MaxMs, "p50"),
      latencyCheck("prefetch_p95", "Prefetch P95", aggregate.prefetchDuration.p95Ms, aggregate.prefetchDuration.sampleCount, thresholds.prefetchP95MaxMs),
      countCheck("prefetch_over_80", "Prefetch >80ms 数", aggregate.prefetchOver80msCount, aggregate.prefetchDuration.sampleCount, thresholds.prefetchOver80msMaxCount, "没有 Prefetch 时长样本"),
      observationCheck("burst_p50", "连发原始 delta P50", aggregate.burstDelta.p50Ms, aggregate.burstDelta.sampleCount, "ms", "选窗观测，不设通过阈值", "原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线"),
      observationCheck("burst_p80", "连发原始 delta P80", aggregate.burstDelta.p80Ms, aggregate.burstDelta.sampleCount, "ms", "选窗观测，不设通过阈值", "原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线"),
    ],
  };
  const controlAccuracy: AggregateGroup = {
    id: "control_accuracy",
    name: "控制面精度",
    checks: [
      ratioCheck("posture_accuracy", "姿态准确率", aggregate.postureAccuracy, `> ${percent(thresholds.postureAccuracyMin)}`, "gt", thresholds.postureAccuracyMin),
      ratioCheck("interrupt_accuracy", "打断信号准确率", aggregate.interruptAccuracy, `> ${percent(thresholds.interruptAccuracyMin)}`, "gt", thresholds.interruptAccuracyMin),
      ratioCheck("cancel_control_accuracy", "取消控制准确率", aggregate.cancelControlAccuracy, `> ${percent(thresholds.cancelControlAccuracyMin)}`, "gt", thresholds.cancelControlAccuracyMin),
      observationCheck("unsatisfiable_labels", "因能力未登记而跳过的 live 标签行", aggregate.unsatisfiableLabelCount, aggregate.runCount, "count", "仅观测，不设通过阈值", "这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率"),
      ratioCheck("forbidden_tool", "FORBIDDEN 吐槽误触发率", aggregate.forbiddenToolTriggerRate, `< ${percent(thresholds.forbiddenToolTriggerRateMax)}`, "lt", thresholds.forbiddenToolTriggerRateMax),
      observationCheck("required_tool_recall", "工具需求召回率", aggregate.requiredToolRecall.value, aggregate.requiredToolRecall.denominator, "ratio", "首版仅观测，不设通过阈值", aggregate.requiredToolRecall.notEvaluatedReason ?? "REQUIRED 回合中实际启动工具的比例"),
      observationCheck("required_tool_precision", "工具触发精确率", aggregate.requiredToolPrecision.value, aggregate.requiredToolPrecision.denominator, "ratio", "首版仅观测，不设通过阈值", aggregate.requiredToolPrecision.notEvaluatedReason ?? "有明确工具标签的触发中，真正 REQUIRED 的比例"),
      countCheck("unexpected_dispatch", "入口意外派发数（IGNORE→STARTED）", aggregate.unexpectedDispatchCount, aggregate.entryRouteDecisionCount, 0, "没有入口路由决策样本"),
      countCheck("missed_dispatch", "入口漏派发数（HANDLE→IGNORED）", aggregate.missedDispatchCount, aggregate.entryRouteDecisionCount, 0, "没有入口路由决策样本"),
      ratioCheck("hold_fallback", "HOLD 到期降级率", aggregate.holdFallbackRate, `≥ ${percent(thresholds.holdFallbackRateMin)}`, "gte", thresholds.holdFallbackRateMin),
      countCheck("errors", "运行错误数", aggregate.errorCount, aggregate.runCount, 0, "没有场景运行样本"),
    ],
  };
  const antiConflict: AggregateGroup = {
    id: "anti_conflict",
    name: "防互搏红线",
    checks: [
      countCheck("stale_receipt", "取消后 stale 回执泄漏数", aggregate.staleReceiptLeakCount, aggregate.runCount, 0, "没有场景运行样本"),
      countCheck("capability_conflict", "能力否认冲突数", aggregate.capabilityConflictCount, aggregate.runCount, 0, "没有场景运行样本"),
      countCheck("duplicate_spark", "重复 Spark 播报数", aggregate.duplicateSparkDeliveryCount, aggregate.runCount, 0, "没有场景运行样本"),
      countCheck("state_regression", "MindState 版本回退数", aggregate.stateVersionRegressionCount, aggregate.runCount, 0, "没有场景运行样本"),
      countCheck("memory_pollution", "remember=false 记忆污染数", aggregate.memoryPollutionCount, aggregate.runCount, 0, "没有场景运行样本"),
    ],
  };
  const humanExperience: AggregateGroup = {
    id: "human_experience",
    name: "拟人体验",
    checks: [
      observationCheck("prefetch_hit", "Prefetch 命中率", aggregate.prefetchHitRate.value, aggregate.prefetchHitRate.denominator, "ratio", "首版无基线，仅观测", aggregate.prefetchHitRate.notEvaluatedReason ?? "设计未给记忆命中率基线；V0 只记录分子/分母供后续定基线"),
      observationCheck("mechanical_receipt_count", "机械回执数（观测）", aggregate.mechanicalReceiptCount, aggregate.runCount, "count", "保留计数；通过判定使用机械回执占比", "机械回执计数仅展示，实际 Bot 消息占比才参与 pass/fail"),
      ratioCheck("mechanical_receipt_rate", "机械回执占实际 Bot 消息比", aggregate.mechanicalReceiptRate, `< ${percent(thresholds.mechanicalReceiptRateMax)}`, "lt", thresholds.mechanicalReceiptRateMax),
      observationCheck("memory_extraction_fallback", "已处理的记忆提取降级数", aggregate.memoryExtractionFallbackCount, aggregate.runCount, "count", "仅观测，不设通过阈值", "安全拒绝长期写入的侧车提取异常；与未捕获运行错误分开统计"),
      observationCheck("idle_spark_push", "Spark idle 实际推送数", aggregate.sparkIdlePushCount, aggregate.runCount),
      observationCheck("spark_naturalness", "Spark 自然度 Judge V0", null, 0, "score", `> ${thresholds.sparkNaturalnessMinExclusive.toFixed(1)}/5`, "Judge V0 尚未接入；不能把规则指标冒充自然度评分"),
      ratioCheck("final_state", "最终 MindState 完整率", finalStateRatio, "= 100%", "gte", 1),
    ],
  };
  return { ...aggregate, groups: [responseSpeed, controlAccuracy, antiConflict, humanExperience] };
}

/**
 * 姿态（DIRECT/HOLD/BRIDGE）与打断/取消控制信号的正交评估（docs/PREEMPT_SEMANTICS.md）。
 * 三者独立计数：姿态准确率绝不含打断/取消信号，打断/取消也绝不为姿态让分。
 * expectedInterrupt/expectedCancel 缺省的回合不参与对应指标，不产生虚假的满分分母。
 */
function evaluateControlAccuracy(
  run: ScenarioRun,
  labeledTurns: ReadonlyMap<string, TurnExpectation>,
  stances: ReadonlyMap<string, { readonly stance: StanceFrame }>,
  registered: ReadonlySet<string> | undefined,
): {
  readonly posture: RatioMetric;
  readonly interrupt: RatioMetric;
  readonly cancel: RatioMetric;
  readonly skipped: number;
} {
  const cancelledTurns = new Set<string>();
  for (const event of run.timeline) {
    if (event.type !== "DOMAIN_EVENT") continue;
    const domainEvent = domainEventPayload(event);
    if (domainEvent?.type === "STANCE_ISSUED" && domainEvent.cancelledActionIds.length > 0) {
      cancelledTurns.add(domainEvent.turnId);
    }
  }
  for (const domainEvent of run.domainEvents) {
    if (domainEvent.type === "STANCE_ISSUED" && domainEvent.cancelledActionIds.length > 0) {
      cancelledTurns.add(domainEvent.turnId);
    }
  }

  let postureHits = 0;
  let postureTotal = 0;
  let interruptHits = 0;
  let interruptTotal = 0;
  let cancelHits = 0;
  let cancelTotal = 0;
  let skipped = 0;
  for (const [turnId, expectation] of labeledTurns) {
    if (expectation.handling !== "HANDLE" || expectation.posture === undefined) continue;
    // 标签要求的能力本次没有登记时，模型无从满足；算成错误会不公平，跳过并单独计数。
    if (registered !== undefined && (expectation.capabilityIds ?? []).some((capId) => !registered.has(capId))) {
      skipped += 1;
      continue;
    }
    postureTotal += 1;
    const stance = stances.get(turnId)?.stance;
    if (stance?.posture === expectation.posture) postureHits += 1;
    if (expectation.expectedInterrupt !== undefined) {
      interruptTotal += 1;
      if ((stance?.interruptCurrentSpeech === true) === expectation.expectedInterrupt) interruptHits += 1;
    }
    if (expectation.expectedCancel !== undefined) {
      cancelTotal += 1;
      if (cancelledTurns.has(turnId) === expectation.expectedCancel) cancelHits += 1;
    }
  }
  return {
    posture: ratioMetric(postureHits, postureTotal, "没有带 HANDLE/posture 标签的 live 输入样本"),
    interrupt: ratioMetric(interruptHits, interruptTotal, "没有标注 expectedInterrupt 的 live 输入样本"),
    cancel: ratioMetric(cancelHits, cancelTotal, "没有标注 expectedCancel 的 live 输入样本"),
    skipped,
  };
}

/** 本次运行登记的能力；轨迹里没有记录时返回 undefined（不做跳过）。 */
function registeredCapabilities(run: ScenarioRun): ReadonlySet<string> | undefined {
  const event = run.timeline.find((item) => item.type === "CAPABILITIES");
  const capIds = event?.payload?.["capIds"];
  if (!Array.isArray(capIds)) return undefined;
  return new Set(capIds.filter((capId): capId is string => typeof capId === "string"));
}

function evaluateToolMetrics(
  run: ScenarioRun,
  labeledTurns: ReadonlyMap<string, TurnExpectation>,
): { readonly forbidden: RatioMetric; readonly recall: RatioMetric; readonly precision: RatioMetric } {
  const spawnedTurns = new Set<string>();
  for (const event of run.timeline) {
    if (event.type === "WORKER_STARTED" && event.turnId !== undefined) spawnedTurns.add(event.turnId);
    if (event.type !== "DOMAIN_EVENT") continue;
    const domainEvent = domainEventPayload(event);
    if (domainEvent?.type === "STANCE_ISSUED" && domainEvent.spawnedActionIds.length > 0) {
      spawnedTurns.add(domainEvent.turnId);
    }
  }
  // 无 DOMAIN_EVENT 轨迹时仍支持只提供 domainEvents 的记录器。
  for (const domainEvent of run.domainEvents) {
    if (domainEvent.type === "STANCE_ISSUED" && domainEvent.spawnedActionIds.length > 0) {
      spawnedTurns.add(domainEvent.turnId);
    }
  }
  let falseTriggers = 0;
  let forbiddenCount = 0;
  let requiredHits = 0;
  let requiredCount = 0;
  for (const [turnId, expectation] of labeledTurns) {
    const spawned = spawnedTurns.has(turnId);
    if (expectation.tool === "FORBIDDEN") {
      forbiddenCount += 1;
      if (spawned) falseTriggers += 1;
    } else if (expectation.tool === "REQUIRED") {
      requiredCount += 1;
      if (spawned) requiredHits += 1;
    }
  }
  return {
    forbidden: ratioMetric(falseTriggers, forbiddenCount, "没有 tool=FORBIDDEN 的 live 输入样本"),
    recall: ratioMetric(requiredHits, requiredCount, "没有 tool=REQUIRED 的 live 输入样本"),
    precision: ratioMetric(requiredHits, requiredHits + falseTriggers, "没有带明确工具标签的 live 工具触发样本"),
  };
}

function evaluatePrefetch(
  run: ScenarioRun,
  inputs: ReadonlyMap<string, { readonly event: TraceEvent; readonly index: number }>,
  expectations: ReadonlyMap<string, TurnExpectation>,
): { readonly hitRate: RatioMetric; readonly durationsMs: readonly number[] } {
  const expectedSamples = new Set<string>();
  const sampleByTurn = new Map<string, string>();
  const sampleByMessage = new Map<string, string>();
  for (const [turnId, input] of inputs) {
    const merged = mergedExpectationForInput(input.event, expectations);
    if (merged?.expectMemory !== true) continue;
    const key = input.event.messageId === undefined ? `turn:${turnId}` : `message:${input.event.messageId}`;
    expectedSamples.add(key);
    sampleByTurn.set(turnId, key);
    for (const id of sourceMessageIds(input.event)) {
      if (expectations.get(id)?.expectMemory === true) sampleByMessage.set(id, key);
    }
    sampleByMessage.set(merged.messageId, key);
  }

  const hitSamples = new Set<string>();
  const durationsMs: number[] = [];
  for (const event of run.timeline) {
    if (event.type !== "PREFETCH_FINISHED") continue;
    const duration = event.payload?.["durationMs"];
    if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) durationsMs.push(duration);

    let key = event.messageId !== undefined
      ? sampleByMessage.get(event.messageId)
      : event.turnId === undefined
        ? undefined
        : sampleByTurn.get(event.turnId);
    if (key === undefined) {
      // 聚合 Turn 的预取事件没有 messageId/turnId，只能按逻辑文本回溯到对应输入。
      const userText = event.payload?.["userText"];
      const input = typeof userText === "string" ? findInputByUserText(run.timeline, userText) : undefined;
      key = input?.turnId === undefined ? undefined : sampleByTurn.get(input.turnId);
    }
    if (key === undefined && event.messageId !== undefined && expectations.get(event.messageId)?.expectMemory === true) {
      // harness 的 PREFETCH_FINISHED 常只有 messageId；即使输入映射缺失也保留该有效样本。
      key = `message:${event.messageId}`;
      expectedSamples.add(key);
      sampleByMessage.set(event.messageId, key);
    }
    if (key === undefined) continue;
    expectedSamples.add(key);
    const memories = event.payload?.["memories"];
    if (Array.isArray(memories) && memories.length > 0) hitSamples.add(key);
  }
  return {
    hitRate: ratioMetric(hitSamples.size, expectedSamples.size, "没有 expectMemory=true 的输入样本"),
    durationsMs,
  };
}

function sourceMessageIds(input: TraceEvent): readonly string[] {
  const ids = input.payload?.["sourceMessageIds"];
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

function observedLabeledTurns(
  timeline: readonly TraceEvent[],
  expectations: ReadonlyMap<string, TurnExpectation>,
): ReadonlyMap<string, TurnExpectation> {
  const turns = new Map<string, TurnExpectation>();
  for (const event of timeline) {
    if (event.type !== "INPUT_STARTED" || event.turnId === undefined) continue;
    const merged = mergedExpectationForInput(event, expectations);
    if (merged !== undefined) turns.set(event.turnId, merged);
  }
  return turns;
}

function firstArrivals(
  timeline: readonly TraceEvent[],
): ReadonlyMap<string, { readonly event: TraceEvent; readonly index: number }> {
  const arrivals = new Map<string, { event: TraceEvent; index: number }>();
  for (const [index, event] of timeline.entries()) {
    if (event.type !== "INPUT_FRAGMENT_RECEIVED" || event.turnId === undefined) continue;
    const known = arrivals.get(event.turnId);
    if (known === undefined || event.tMs < known.event.tMs) arrivals.set(event.turnId, { event, index });
  }
  return arrivals;
}

function firstInputs(timeline: readonly TraceEvent[]): ReadonlyMap<string, { readonly event: TraceEvent; readonly index: number }> {
  const inputs = new Map<string, { event: TraceEvent; index: number }>();
  for (const [index, event] of timeline.entries()) {
    if (event.type === "INPUT_STARTED" && event.turnId !== undefined && !inputs.has(event.turnId)) {
      inputs.set(event.turnId, { event, index });
    }
  }
  return inputs;
}

function firstStances(
  timeline: readonly TraceEvent[],
): ReadonlyMap<string, { readonly event: TraceEvent; readonly stance: StanceFrame; readonly index: number }> {
  const stances = new Map<string, { event: TraceEvent; stance: StanceFrame; index: number }>();
  for (const [index, event] of timeline.entries()) {
    if (event.type !== "STANCE_READY" || event.turnId === undefined || stances.has(event.turnId)) continue;
    const stance = stancePayload(event);
    if (stance !== undefined) stances.set(event.turnId, { event, stance, index });
  }
  return stances;
}

function rawBurstDeltas(scenario: BenchmarkScenario): number[] {
  const deltas: number[] = [];
  for (const [index, message] of scenario.messages.entries()) {
    const previous = scenario.messages[index - 1];
    if (index === 0 || previous === undefined || message.senderRole !== "target") continue;
    if (message.senderId !== previous.senderId || previous.senderRole !== "target") continue;
    if (message.deltaMs > 0 && message.deltaMs <= 3_000 && Number.isFinite(message.deltaMs)) deltas.push(message.deltaMs);
  }
  return deltas;
}

interface ValidatedTurnLatencyTrace {
  readonly tIngress: number;
  readonly step0Attempts: number;
  readonly step0FallbackUsed: boolean;
  readonly holdWaitMs: number;
  readonly droppedReasoningChars: number;
  readonly outputGuardBufferedChars: number;
  readonly tStep0Start?: number;
  readonly tStep0End?: number;
  readonly tTalkerDispatch?: number;
  readonly tLlmFirstRawSse?: number;
  readonly tLlmFirstContent?: number;
  readonly tGatewayFirstChunk?: number;
}

function makeTurnTtftSample(
  scenarioId: string,
  turnId: string,
  posture: StanceFrame["posture"],
  totalTtftMs: number,
  rawTrace: unknown,
): TurnTtftSample {
  const trace = parseTurnLatencyTrace(rawTrace);
  return {
    scenarioId,
    turnId,
    posture,
    totalTtftMs,
    step0Ms: nonNegativeElapsed(trace?.tStep0End, trace?.tIngress),
    queueToTalkerMs: nonNegativeElapsed(trace?.tTalkerDispatch, trace?.tStep0End, trace?.holdWaitMs),
    talkerFirstTokenMs: nonNegativeElapsed(trace?.tLlmFirstContent, trace?.tTalkerDispatch),
    guardBufferMs: nonNegativeElapsed(trace?.tGatewayFirstChunk, trace?.tLlmFirstContent),
    step0Attempts: trace?.step0Attempts ?? null,
    step0FallbackUsed: trace?.step0FallbackUsed ?? null,
    holdWaitMs: trace?.holdWaitMs ?? null,
    droppedReasoningChars: trace?.droppedReasoningChars ?? null,
    outputGuardBufferedChars: trace?.outputGuardBufferedChars ?? null,
  };
}

function parseTurnLatencyTrace(value: unknown): ValidatedTurnLatencyTrace | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value["sessionId"] !== "string" || value["sessionId"].length === 0) return undefined;
  if (typeof value["turnId"] !== "string" || value["turnId"].length === 0) return undefined;
  if (typeof value["step0FallbackUsed"] !== "boolean") return undefined;
  const tIngress = nonNegativeFiniteNumber(value["tIngress"]);
  const step0Attempts = nonNegativeInteger(value["step0Attempts"]);
  const holdWaitMs = nonNegativeFiniteNumber(value["holdWaitMs"]);
  const droppedReasoningChars = nonNegativeInteger(value["droppedReasoningChars"]);
  const outputGuardBufferedChars = nonNegativeInteger(value["outputGuardBufferedChars"]);
  if (
    tIngress === undefined || step0Attempts === undefined || holdWaitMs === undefined ||
    droppedReasoningChars === undefined || outputGuardBufferedChars === undefined
  ) return undefined;
  return {
    tIngress,
    step0Attempts,
    step0FallbackUsed: value["step0FallbackUsed"],
    holdWaitMs,
    droppedReasoningChars,
    outputGuardBufferedChars,
    ...optionalTurnTimestamps(value),
  };
}

function optionalTurnTimestamps(
  value: Readonly<Record<string, unknown>>,
): Pick<ValidatedTurnLatencyTrace, "tStep0Start" | "tStep0End" | "tTalkerDispatch" | "tLlmFirstRawSse" | "tLlmFirstContent" | "tGatewayFirstChunk"> {
  const result: {
    tStep0Start?: number;
    tStep0End?: number;
    tTalkerDispatch?: number;
    tLlmFirstRawSse?: number;
    tLlmFirstContent?: number;
    tGatewayFirstChunk?: number;
  } = {};
  for (const key of [
    "tStep0Start",
    "tStep0End",
    "tTalkerDispatch",
    "tLlmFirstRawSse",
    "tLlmFirstContent",
    "tGatewayFirstChunk",
  ] as const) {
    const timestamp = nonNegativeFiniteNumber(value[key]);
    if (timestamp !== undefined) result[key] = timestamp;
  }
  return result;
}

function nonNegativeElapsed(end: number | undefined, start: number | undefined, subtractMs = 0): number | null {
  if (end === undefined || start === undefined) return null;
  const elapsed = end - start - subtractMs;
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null;
}

function nonNegativeFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function aggregateTtftSegments(samples: readonly TurnTtftSample[]): TtftSegmentMetrics {
  const values = (select: (sample: TurnTtftSample) => number | null): number[] => samples.flatMap((sample) => {
    const value = select(sample);
    return value !== null && Number.isFinite(value) && value >= 0 ? [value] : [];
  });
  return {
    step0: ttftLatencyMetric(values((sample) => sample.step0Ms)),
    queueToTalker: ttftLatencyMetric(values((sample) => sample.queueToTalkerMs)),
    talkerFirstToken: ttftLatencyMetric(values((sample) => sample.talkerFirstTokenMs)),
    guardBuffer: ttftLatencyMetric(values((sample) => sample.guardBufferMs)),
  };
}

function ttftBucketMetrics(values: readonly number[]): TtftBucketMetric[] {
  const counts = new Map<TtftBucketKey, number>(TTFT_BUCKETS.map((bucket) => [bucket.key, 0]));
  let validCount = 0;
  for (const value of values) {
    if (!Number.isFinite(value) || value < 0) continue;
    const key = ttftBucket(value).key;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    validCount += 1;
  }
  return TTFT_BUCKETS.map((bucket) => {
    const sampleCount = counts.get(bucket.key) ?? 0;
    return {
      key: bucket.key,
      label: bucket.label,
      sampleCount,
      ratio: validCount === 0 ? null : sampleCount / validCount,
    };
  });
}

function latencyMetric(values: readonly number[]): LatencyMetric {
  return {
    sampleCount: values.length,
    p50Ms: nearestRankPercentile(values, 0.5),
    p95Ms: nearestRankPercentile(values, 0.95),
  };
}

function ttftLatencyMetric(values: readonly number[]): TtftLatencyMetric {
  return {
    ...latencyMetric(values),
    maxMs: nearestRankPercentile(values, 1),
  };
}

function burstMetric(values: readonly number[]): BurstDeltaMetric {
  return {
    sampleCount: values.length,
    p50Ms: nearestRankPercentile(values, 0.5),
    p80Ms: nearestRankPercentile(values, 0.8),
  };
}

function ratioMetric(numerator: number, denominator: number, reason: string): RatioMetric {
  if (denominator === 0) return notEvaluatedRatio(reason);
  return {
    value: numerator / denominator,
    numerator,
    denominator,
    status: "evaluated",
    notEvaluatedReason: null,
  };
}

function notEvaluatedRatio(reason: string): RatioMetric {
  return { value: null, numerator: 0, denominator: 0, status: "not_evaluated", notEvaluatedReason: reason };
}

function combineRatios(ratios: readonly RatioMetric[], emptyReason: string): RatioMetric {
  const numerator = ratios.reduce((total, item) => total + item.numerator, 0);
  const denominator = ratios.reduce((total, item) => total + item.denominator, 0);
  return ratioMetric(numerator, denominator, emptyReason);
}

function latencyCheck(
  key: string,
  label: string,
  value: number | null,
  sampleCount: number,
  maxMs: number,
  percentile: "p50" | "p80" | "p95" = "p95",
  operator: "<" | "≤" = "≤",
): AggregateCheck {
  const notEvaluated = sampleCount === 0 || value === null;
  const passed = !notEvaluated && (operator === "<" ? value < maxMs : value <= maxMs);
  return {
    key,
    label,
    sampleCount,
    value,
    unit: "ms",
    numerator: null,
    denominator: null,
    threshold: `${percentile === "p50" ? "P50" : percentile === "p80" ? "P80" : "P95"} ${operator} ${maxMs}ms`,
    status: notEvaluated ? "not_evaluated" : passed ? "pass" : "fail",
    notEvaluatedReason: notEvaluated ? "没有可用时延样本；禁止将空样本判为通过" : null,
  };
}

function countCheck(
  key: string,
  label: string,
  value: number,
  sampleCount: number,
  maxCount: number,
  emptyReason: string,
): AggregateCheck {
  const notEvaluated = sampleCount === 0;
  return {
    key,
    label,
    sampleCount,
    value: notEvaluated ? null : value,
    unit: "count",
    numerator: null,
    denominator: null,
    threshold: `≤ ${maxCount}`,
    status: notEvaluated ? "not_evaluated" : value <= maxCount ? "pass" : "fail",
    notEvaluatedReason: notEvaluated ? emptyReason : null,
  };
}

function ratioCheck(
  key: string,
  label: string,
  ratio: RatioMetric,
  threshold: string,
  comparison: "gt" | "gte" | "lt" | "lte",
  boundary: number,
): AggregateCheck {
  const notEvaluated = ratio.status === "not_evaluated" || ratio.value === null || ratio.denominator === 0;
  const passed = !notEvaluated && (
    comparison === "gt" ? ratio.value > boundary
      : comparison === "gte" ? ratio.value >= boundary
        : comparison === "lt" ? ratio.value < boundary
          : ratio.value <= boundary
  );
  return {
    key,
    label,
    sampleCount: ratio.denominator,
    value: ratio.value,
    unit: "ratio",
    numerator: ratio.numerator,
    denominator: ratio.denominator,
    threshold,
    status: notEvaluated ? "not_evaluated" : passed ? "pass" : "fail",
    notEvaluatedReason: notEvaluated ? ratio.notEvaluatedReason ?? "没有可评估样本" : null,
  };
}

function observationCheck(
  key: string,
  label: string,
  value: number | null,
  sampleCount: number,
  unit: AggregateCheck["unit"] = "count",
  threshold = "仅观测，不设通过阈值",
  reason?: string,
): AggregateCheck {
  return {
    key,
    label,
    sampleCount,
    value: sampleCount === 0 ? null : value,
    unit,
    numerator: null,
    denominator: null,
    threshold,
    status: "not_evaluated",
    notEvaluatedReason: reason ?? (sampleCount === 0 ? "没有场景运行样本；该指标仅观测" : "该指标仅观测，不设通过阈值"),
  };
}

function stancePayload(event: TraceEvent): StanceFrame | undefined {
  const stance = event.payload?.["stance"];
  if (!isRecord(stance) || typeof stance["posture"] !== "string") return undefined;
  return stance as unknown as StanceFrame;
}

function domainEventPayload(event: TraceEvent): DomainEvent | undefined {
  const domainEvent = event.payload?.["event"];
  if (!isRecord(domainEvent) || typeof domainEvent["type"] !== "string") return undefined;
  return domainEvent as unknown as DomainEvent;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sum(evaluations: readonly MetricEvaluation[], select: (item: MetricEvaluation) => number): number {
  return evaluations.reduce((total, item) => total + select(item), 0);
}

function percent(value: number): string {
  return `${value * 100}%`;
}
