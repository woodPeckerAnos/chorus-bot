import type { DomainEvent, StanceFrame } from "@chorus-bot/contracts";
import type { TraceEvent } from "../trace.js";
import type {
  BurstDeltaMetric,
  LatencyMetric,
  RatioMetric,
  TtftBucket,
  TtftLatencyMetric,
} from "./types.js";

export const ANNOTATED_REASON =
  "not_evaluated: annotated 模式只回放黄金标签/预标注，不代表模型路由或工具决策准确率";

export const TTFT_BUCKETS = [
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

export function latencyMetric(values: readonly number[]): LatencyMetric {
  return {
    sampleCount: values.length,
    p50Ms: nearestRankPercentile(values, 0.5),
    p95Ms: nearestRankPercentile(values, 0.95),
  };
}

export function ttftLatencyMetric(values: readonly number[]): TtftLatencyMetric {
  return {
    ...latencyMetric(values),
    maxMs: nearestRankPercentile(values, 1),
  };
}

export function burstMetric(values: readonly number[]): BurstDeltaMetric {
  return {
    sampleCount: values.length,
    p50Ms: nearestRankPercentile(values, 0.5),
    p80Ms: nearestRankPercentile(values, 0.8),
  };
}

export function ratioMetric(numerator: number, denominator: number, reason: string): RatioMetric {
  if (denominator === 0) return notEvaluatedRatio(reason);
  return {
    value: numerator / denominator,
    numerator,
    denominator,
    status: "evaluated",
    notEvaluatedReason: null,
  };
}

export function notEvaluatedRatio(reason: string): RatioMetric {
  return {
    value: null,
    numerator: 0,
    denominator: 0,
    status: "not_evaluated",
    notEvaluatedReason: reason,
  };
}

export function combineRatios(ratios: readonly RatioMetric[], emptyReason: string): RatioMetric {
  const numerator = ratios.reduce((total, item) => total + item.numerator, 0);
  const denominator = ratios.reduce((total, item) => total + item.denominator, 0);
  return ratioMetric(numerator, denominator, emptyReason);
}

export function nonNegativeElapsed(
  end: number | undefined,
  start: number | undefined,
  subtractMs = 0,
): number | null {
  if (end === undefined || start === undefined) return null;
  const elapsed = end - start - subtractMs;
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null;
}

export function nonNegativeFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

export function stancePayload(event: TraceEvent): StanceFrame | undefined {
  const stance = event.payload?.["stance"];
  if (!isRecord(stance) || typeof stance["posture"] !== "string") return undefined;
  return stance as unknown as StanceFrame;
}

export function domainEventPayload(event: TraceEvent): DomainEvent | undefined {
  const domainEvent = event.payload?.["event"];
  if (!isRecord(domainEvent) || typeof domainEvent["type"] !== "string") return undefined;
  return domainEvent as unknown as DomainEvent;
}

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function percent(value: number): string {
  return `${value * 100}%`;
}
