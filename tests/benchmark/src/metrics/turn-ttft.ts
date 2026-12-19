import type { StanceFrame } from "@chorus-bot/contracts";
import type {
  TtftBucketKey,
  TtftBucketMetric,
  TtftSegmentMetrics,
  TurnTtftSample,
} from "./types.js";
import {
  TTFT_BUCKETS,
  isRecord,
  nonNegativeElapsed,
  nonNegativeFiniteNumber,
  nonNegativeInteger,
  ttftBucket,
  ttftLatencyMetric,
} from "./primitives.js";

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

export function makeTurnTtftSample(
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
    queueToTalkerMs: nonNegativeElapsed(
      trace?.tTalkerDispatch,
      trace?.tStep0End,
      trace?.holdWaitMs,
    ),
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
    tIngress === undefined ||
    step0Attempts === undefined ||
    holdWaitMs === undefined ||
    droppedReasoningChars === undefined ||
    outputGuardBufferedChars === undefined
  )
    return undefined;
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
): Pick<
  ValidatedTurnLatencyTrace,
  | "tStep0Start"
  | "tStep0End"
  | "tTalkerDispatch"
  | "tLlmFirstRawSse"
  | "tLlmFirstContent"
  | "tGatewayFirstChunk"
> {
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

export function aggregateTtftSegments(samples: readonly TurnTtftSample[]): TtftSegmentMetrics {
  const values = (select: (sample: TurnTtftSample) => number | null): number[] =>
    samples.flatMap((sample) => {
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

export function ttftBucketMetrics(values: readonly number[]): TtftBucketMetric[] {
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
