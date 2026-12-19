/**
 * Benchmark 指标计算模块入口。
 *
 * 导出 `evaluateScenarioMetrics`、`aggregateMetrics` 及结果类型。计算按职责拆分在
 * `./metrics/`：`types.ts`、`primitives.ts`、`turn-ttft.ts`、`control.ts`、
 * `aggregate.ts` 与 `checks.ts` 分别承载类型、通用统计、TTFT、控制面、聚合和阈值检查。
 */
import type { StanceFrame } from "@chorus-bot/contracts";
import type { RedlineEvaluation } from "./redlines.js";
import type { BenchmarkScenario } from "./schema.js";
import type { ScenarioRun, TraceEvent } from "./trace.js";
import {
  evaluateControlAccuracy,
  evaluatePrefetch,
  evaluateToolMetrics,
  observedLabeledTurns,
  registeredCapabilities,
} from "./metrics/control.js";
import {
  ANNOTATED_REASON,
  burstMetric,
  latencyMetric,
  notEvaluatedRatio,
  ratioMetric,
  stancePayload,
  ttftLatencyMetric,
} from "./metrics/primitives.js";
import { makeTurnTtftSample } from "./metrics/turn-ttft.js";
import type { ScenarioMetrics, TurnTtftSample } from "./metrics/types.js";

export function evaluateScenarioMetrics(
  run: ScenarioRun,
  redlines: RedlineEvaluation,
): ScenarioMetrics {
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
    const chunk = run.timeline.find(
      (event, index) =>
        index > input.index &&
        event.turnId === turnId &&
        event.type === "GATEWAY_CHUNK" &&
        typeof event.payload?.["deltaText"] === "string" &&
        event.payload["deltaText"].length > 0,
    );
    if (chunk === undefined) continue;
    const ttft = chunk.tMs - arrival.event.tMs;
    if (!Number.isFinite(ttft) || ttft < 0) continue;
    firstChunkTtftSamplesMs.push(ttft);
    turnTtftSamples.push(
      makeTurnTtftSample(
        run.scenario.scenarioId,
        turnId,
        stance.stance.posture,
        ttft,
        chunk.payload?.["turnLatencyTrace"],
      ),
    );
  }

  const labeledTurns = observedLabeledTurns(run.timeline, expectations);
  const registered = registeredCapabilities(run);
  const control =
    run.configuration.llmMode === "annotated"
      ? {
          posture: notEvaluatedRatio(ANNOTATED_REASON),
          interrupt: notEvaluatedRatio(ANNOTATED_REASON),
          cancel: notEvaluatedRatio(ANNOTATED_REASON),
          skipped: 0,
        }
      : evaluateControlAccuracy(run, labeledTurns, stances, registered);
  const postureAccuracy = control.posture;
  const toolMetrics =
    run.configuration.llmMode === "annotated"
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
    memoryExtractionFallbackCount: run.timeline.filter(
      (event) => event.type === "MEMORY_EXTRACTION_FALLBACK",
    ).length,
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

function firstArrivals(
  timeline: readonly TraceEvent[],
): ReadonlyMap<string, { readonly event: TraceEvent; readonly index: number }> {
  const arrivals = new Map<string, { event: TraceEvent; index: number }>();
  for (const [index, event] of timeline.entries()) {
    if (event.type !== "INPUT_FRAGMENT_RECEIVED" || event.turnId === undefined) continue;
    const known = arrivals.get(event.turnId);
    if (known === undefined || event.tMs < known.event.tMs)
      arrivals.set(event.turnId, { event, index });
  }
  return arrivals;
}

function firstInputs(
  timeline: readonly TraceEvent[],
): ReadonlyMap<string, { readonly event: TraceEvent; readonly index: number }> {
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
): ReadonlyMap<
  string,
  { readonly event: TraceEvent; readonly stance: StanceFrame; readonly index: number }
> {
  const stances = new Map<string, { event: TraceEvent; stance: StanceFrame; index: number }>();
  for (const [index, event] of timeline.entries()) {
    if (event.type !== "STANCE_READY" || event.turnId === undefined || stances.has(event.turnId))
      continue;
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
    if (message.deltaMs > 0 && message.deltaMs <= 3_000 && Number.isFinite(message.deltaMs))
      deltas.push(message.deltaMs);
  }
  return deltas;
}

export { aggregateMetrics } from "./metrics/aggregate.js";
export { nearestRankPercentile, ttftBucket } from "./metrics/primitives.js";
export type {
  AggregateCheck,
  AggregateGroup,
  AggregateGroupId,
  AggregateGroupName,
  AggregateMetrics,
  AggregateThresholds,
  BurstDeltaMetric,
  CheckStatus,
  EvaluationStatus,
  FinalStateSummary,
  LatencyMetric,
  MetricEvaluation,
  RatioMetric,
  ScenarioMetrics,
  TtftBucket,
  TtftBucketKey,
  TtftBucketLabel,
  TtftBucketMetric,
  TtftLatencyMetric,
  TtftSegmentMetrics,
  TurnTtftSample,
} from "./metrics/types.js";
export { DEFAULT_AGGREGATE_THRESHOLDS } from "./metrics/types.js";
