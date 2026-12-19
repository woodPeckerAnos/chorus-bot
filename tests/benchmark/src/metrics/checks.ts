import type { AggregateCheck, RatioMetric } from "./types.js";

export function latencyCheck(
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

export function countCheck(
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

export function ratioCheck(
  key: string,
  label: string,
  ratio: RatioMetric,
  threshold: string,
  comparison: "gt" | "gte" | "lt" | "lte",
  boundary: number,
): AggregateCheck {
  const notEvaluated =
    ratio.status === "not_evaluated" || ratio.value === null || ratio.denominator === 0;
  const passed =
    !notEvaluated &&
    (comparison === "gt"
      ? ratio.value > boundary
      : comparison === "gte"
        ? ratio.value >= boundary
        : comparison === "lt"
          ? ratio.value < boundary
          : ratio.value <= boundary);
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
    notEvaluatedReason: notEvaluated ? (ratio.notEvaluatedReason ?? "没有可评估样本") : null,
  };
}

export function observationCheck(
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
    notEvaluatedReason:
      reason ??
      (sampleCount === 0 ? "没有场景运行样本；该指标仅观测" : "该指标仅观测，不设通过阈值"),
  };
}
