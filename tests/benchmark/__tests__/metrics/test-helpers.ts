import type { MindState, StanceFrame } from "@chorus-bot/contracts";
import { evaluateScenarioMetrics } from "../../src/metrics.js";
import type { ScenarioMetrics } from "../../src/metrics.js";
import { evaluateRedlines } from "../../src/redlines.js";
import type { BenchmarkMessage, BenchmarkScenario, TurnExpectation } from "../../src/schema.js";
import type { ScenarioRun, TraceEvent, TraceEventType } from "../../src/trace.js";

export const BASE_TIME = Date.parse("2026-01-01T00:00:00.000Z");

export function mindState(stateVersion = 0): MindState {
  return {
    sessionId: "session-1",
    stateVersion,
    updatedAt: "2026-01-01T00:00:00.000Z",
    emotionalState: {},
    recalledMemories: [],
    priorityDirectives: [],
    pragmaticTelemetry: [],
    verifiedFacts: [],
    pendingSparks: [],
    passthroughSlots: {},
  };
}

export function makeScenario(
  options: {
    readonly deltas?: readonly number[];
    readonly senderIds?: readonly string[];
    readonly expectations?: readonly TurnExpectation[];
    readonly category?: BenchmarkScenario["category"];
    readonly provenance?: BenchmarkScenario["provenance"];
    readonly scenarioId?: string;
  } = {},
): BenchmarkScenario {
  const deltas = options.deltas ?? [0, 100, 100];
  let timestamp = BASE_TIME;
  const messages: BenchmarkMessage[] = deltas.map((deltaMs, index) => {
    if (index > 0) timestamp += deltaMs;
    const id = `m${index + 1}`;
    return {
      id,
      timestamp: new Date(timestamp).toISOString(),
      deltaMs,
      senderId: options.senderIds?.[index] ?? "user-1",
      senderRole: "target",
      kind: "text",
      text: `text-${id}`,
      address: "private",
    };
  });
  return {
    schemaVersion: 1,
    scenarioId: options.scenarioId ?? "scenario-metrics",
    category: options.category ?? "intent",
    provenance: options.provenance ?? "synthetic",
    sessionId: "session-1",
    description: "小型合成指标轨迹",
    messages,
    expectations:
      options.expectations ??
      messages.map((message) => ({
        messageId: message.id,
        handling: "HANDLE",
        posture: "DIRECT",
        tool: "OPTIONAL",
      })),
  };
}

export function trace(
  type: TraceEventType,
  tMs: number,
  details: {
    readonly turnId?: string;
    readonly messageId?: string;
    readonly actionId?: string;
    readonly payload?: Readonly<Record<string, unknown>>;
  } = {},
): TraceEvent {
  return { type, tMs, wallTime: new Date(BASE_TIME + tMs).toISOString(), ...details };
}

export function input(messageId: string, tMs: number, turnId = `turn-${messageId}`): TraceEvent {
  return trace("INPUT_STARTED", tMs, {
    turnId,
    messageId,
    payload: { userText: `text-${messageId}`, rawDeltaMs: 100, replayDelayMs: 100 },
  });
}

export function stance(turnId: string, posture: StanceFrame["posture"]): StanceFrame {
  return {
    turnId,
    stateVersion: 0,
    posture,
    holdTimeoutMs: posture === "HOLD" ? 100 : 0,
    interruptCurrentSpeech: false,
    inflightActions: [],
    missingCapabilities: [],
    forbidClaimingIncapacity: true,
    forbidGuessingFacts: false,
  };
}

export function latencyTrace(
  turnId: string,
  overrides: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  return {
    sessionId: "session-1",
    turnId,
    tIngress: 1_000,
    step0Attempts: 1,
    step0FallbackUsed: false,
    holdWaitMs: 0,
    droppedReasoningChars: 0,
    outputGuardBufferedChars: 0,
    ...overrides,
  };
}

export function makeRun(
  options: {
    readonly scenario?: BenchmarkScenario;
    readonly timeline?: readonly TraceEvent[];
    readonly llmMode?: "live" | "annotated";
    readonly errors?: readonly string[];
    readonly finalMindState?: MindState;
  } = {},
): ScenarioRun {
  return {
    scenario: options.scenario ?? makeScenario(),
    configuration: {
      llmMode: options.llmMode ?? "live",
      workerMode: "controlled",
      coalesceMs: 0,
      longGapThresholdMs: 30_000,
      compressedGapMs: 20_000,
      idlePushThresholdMs: 3_000,
      idleTickIntervalMs: 1_000,
    },
    startedAt: "2026-01-01T00:00:00.000Z",
    durationMs: 1_000,
    timeline: options.timeline ?? [],
    domainEvents: [],
    finalMindState: options.finalMindState ?? mindState(),
    errors: options.errors ?? [],
  };
}

export function metricsFor(run: ScenarioRun): ScenarioMetrics {
  return evaluateScenarioMetrics(run, evaluateRedlines(run));
}

export function evaluation(run: ScenarioRun): {
  scenario: BenchmarkScenario;
  configuration: ScenarioRun["configuration"];
  metrics: ScenarioMetrics;
} {
  return { scenario: run.scenario, configuration: run.configuration, metrics: metricsFor(run) };
}
