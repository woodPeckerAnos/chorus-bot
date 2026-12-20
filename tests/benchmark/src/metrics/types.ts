import type { MindState, StanceFrame } from "@chorus-bot/contracts";
import type { BenchmarkCategory, BenchmarkScenario } from "../schema.js";
import type { RunConfiguration } from "../trace.js";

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
  /** @legacy 字段名保持不变；新协议的分子是 STALL 非抢占并最终 SETTLED 的探针数。 */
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

export type AggregateGroupId =
  "response_speed" | "control_accuracy" | "anti_conflict" | "human_experience";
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
