import { describe, expect, it } from "vitest";
import type { DomainEvent, MindState, StanceFrame } from "@chorus-bot/contracts";
import {
  aggregateMetrics,
  evaluateScenarioMetrics,
  nearestRankPercentile,
  ttftBucket,
} from "../src/metrics.js";
import type { ScenarioMetrics } from "../src/metrics.js";
import { evaluateRedlines } from "../src/redlines.js";
import { buildBenchmarkReport, renderMarkdownReport } from "../src/report.js";
import type {
  BenchmarkMessage,
  BenchmarkScenario,
  TurnExpectation,
} from "../src/schema.js";
import type { ScenarioRun, TraceEvent, TraceEventType } from "../src/trace.js";

const BASE_TIME = Date.parse("2026-01-01T00:00:00.000Z");

function mindState(stateVersion = 0): MindState {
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

function makeScenario(options: {
  readonly deltas?: readonly number[];
  readonly senderIds?: readonly string[];
  readonly expectations?: readonly TurnExpectation[];
  readonly category?: BenchmarkScenario["category"];
  readonly provenance?: BenchmarkScenario["provenance"];
  readonly scenarioId?: string;
} = {}): BenchmarkScenario {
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
    expectations: options.expectations ?? messages.map((message) => ({
      messageId: message.id,
      handling: "HANDLE",
      posture: "DIRECT",
      tool: "OPTIONAL",
    })),
  };
}

function trace(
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

function input(messageId: string, tMs: number, turnId = `turn-${messageId}`): TraceEvent {
  return trace("INPUT_STARTED", tMs, {
    turnId,
    messageId,
    payload: { userText: `text-${messageId}`, rawDeltaMs: 100, replayDelayMs: 100 },
  });
}

function stance(turnId: string, posture: StanceFrame["posture"]): StanceFrame {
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

function latencyTrace(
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

function makeRun(options: {
  readonly scenario?: BenchmarkScenario;
  readonly timeline?: readonly TraceEvent[];
  readonly llmMode?: "live" | "annotated";
  readonly errors?: readonly string[];
  readonly finalMindState?: MindState;
} = {}): ScenarioRun {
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

function metricsFor(run: ScenarioRun): ScenarioMetrics {
  return evaluateScenarioMetrics(run, evaluateRedlines(run));
}

function evaluation(run: ScenarioRun): { scenario: BenchmarkScenario; configuration: ScenarioRun["configuration"]; metrics: ScenarioMetrics } {
  return { scenario: run.scenario, configuration: run.configuration, metrics: metricsFor(run) };
}

describe("nearest-rank 与场景时延", () => {
  it("使用 ceil(p*n)-1，空样本为 null", () => {
    expect(nearestRankPercentile([40, 10, 30, 20], 0.5)).toBe(20);
    expect(nearestRankPercentile([40, 10, 30, 20], 0.95)).toBe(40);
    expect(nearestRankPercentile([40, 10, 30, 20], 0.8)).toBe(40);
    expect(nearestRankPercentile([], 0.5)).toBeNull();
  });

  it("计算 INPUT_STARTED→STANCE_READY 的 P50/P95，初始 DIRECT/BRIDGE/HOLD 均进入 TTFT", () => {
    const scenario = makeScenario({ deltas: [0, 100, 100, 100] });
    const timeline: TraceEvent[] = [];
    const postures = ["DIRECT", "BRIDGE", "HOLD", "DIRECT"] as const;
    for (const [index, posture] of postures.entries()) {
      const turnId = `turn-m${index + 1}`;
      const started = index * 1_000;
      timeline.push(
        input(`m${index + 1}`, started, turnId),
        trace("STANCE_READY", started + (index + 1) * 10, { turnId, payload: { stance: stance(turnId, posture) } }),
        trace("GATEWAY_CHUNK", started + (index + 1) * 100, {
          turnId,
          payload: { utteranceId: `u${index + 1}`, deltaText: "回答", isFinal: true },
        }),
      );
    }
    const metrics = metricsFor(makeRun({ scenario, timeline }));

    expect(metrics.step0SamplesMs).toEqual([10, 20, 30, 40]);
    expect(metrics.step0).toEqual({ sampleCount: 4, p50Ms: 20, p95Ms: 40 });
    expect(metrics.firstChunkTtftSamplesMs).toEqual([100, 200, 300, 400]);
    expect(metrics.firstChunkTtft).toEqual({ sampleCount: 4, p50Ms: 200, p95Ms: 400, maxMs: 400 });
  });
});

describe("V1-a TTFT 分解、分桶与慢回合诊断", () => {
  it("按四个严格公式计算 P50/P95/Max，负分段和缺字段不补零，并防御坏轨迹", () => {
    const scenario = makeScenario({ deltas: [0, 100, 100, 100] });
    const run = makeRun({
      scenario,
      timeline: [
        input("m1", 0),
        trace("STANCE_READY", 10, { turnId: "turn-m1", payload: { stance: stance("turn-m1", "DIRECT") } }),
        trace("GATEWAY_CHUNK", 200, { turnId: "turn-m1", payload: { deltaText: "", turnLatencyTrace: "ignore-empty-chunk" } }),
        trace("GATEWAY_CHUNK", 400, {
          turnId: "turn-m1",
          payload: {
            deltaText: "回答",
            turnLatencyTrace: latencyTrace("turn-m1", {
              tStep0End: 1_100,
              tTalkerDispatch: 1_250,
              holdWaitMs: 50,
              tLlmFirstContent: 1_350,
              tGatewayFirstChunk: 1_500,
              step0Attempts: 2,
              step0FallbackUsed: true,
              droppedReasoningChars: 3,
              outputGuardBufferedChars: 4,
            }),
          },
        }),
        input("m2", 1_000),
        trace("STANCE_READY", 1_010, { turnId: "turn-m2", payload: { stance: stance("turn-m2", "HOLD") } }),
        trace("GATEWAY_CHUNK", 1_500, {
          turnId: "turn-m2",
          payload: {
            deltaText: "回答",
            turnLatencyTrace: latencyTrace("turn-m2", {
              tIngress: 2_000,
              tStep0End: 1_900,
              tTalkerDispatch: 2_000,
              holdWaitMs: 50,
              tLlmFirstContent: 1_950,
              tGatewayFirstChunk: 2_100,
            }),
          },
        }),
        input("m3", 2_000),
        trace("STANCE_READY", 2_010, { turnId: "turn-m3", payload: { stance: stance("turn-m3", "BRIDGE") } }),
        trace("GATEWAY_CHUNK", 2_600, {
          turnId: "turn-m3",
          payload: {
            deltaText: "回答",
            turnLatencyTrace: latencyTrace("turn-m3", {
              tIngress: 3_000,
              tStep0End: 3_100,
              tTalkerDispatch: 3_300,
              holdWaitMs: 50,
              tGatewayFirstChunk: 3_500,
            }),
          },
        }),
        input("m4", 3_000),
        trace("STANCE_READY", 3_010, { turnId: "turn-m4", payload: { stance: stance("turn-m4", "BRIDGE") } }),
        trace("GATEWAY_CHUNK", 3_700, {
          turnId: "turn-m4",
          payload: { deltaText: "回答", turnLatencyTrace: "not-an-object" },
        }),
      ],
    });

    const metrics = metricsFor(run);
    const aggregate = aggregateMetrics([evaluation(run)]);
    expect(metrics.turnTtftSamples[0]).toMatchObject({
      step0Ms: 100,
      queueToTalkerMs: 100,
      talkerFirstTokenMs: 100,
      guardBufferMs: 150,
      step0Attempts: 2,
      step0FallbackUsed: true,
      holdWaitMs: 50,
      droppedReasoningChars: 3,
      outputGuardBufferedChars: 4,
    });
    expect(metrics.turnTtftSamples[1]).toMatchObject({
      step0Ms: null,
      queueToTalkerMs: 50,
      talkerFirstTokenMs: null,
      guardBufferMs: 150,
    });
    expect(metrics.turnTtftSamples[2]).toMatchObject({
      step0Ms: 100,
      queueToTalkerMs: 150,
      talkerFirstTokenMs: null,
      guardBufferMs: null,
    });
    expect(metrics.turnTtftSamples[3]).toMatchObject({
      step0Ms: null,
      queueToTalkerMs: null,
      talkerFirstTokenMs: null,
      guardBufferMs: null,
      step0Attempts: null,
      step0FallbackUsed: null,
      holdWaitMs: null,
      droppedReasoningChars: null,
      outputGuardBufferedChars: null,
    });
    expect(aggregate.firstChunkTtft).toEqual({ sampleCount: 4, p50Ms: 500, p95Ms: 700, maxMs: 700 });
    expect(aggregate.ttftSegments).toEqual({
      step0: { sampleCount: 2, p50Ms: 100, p95Ms: 100, maxMs: 100 },
      queueToTalker: { sampleCount: 3, p50Ms: 100, p95Ms: 150, maxMs: 150 },
      talkerFirstToken: { sampleCount: 1, p50Ms: 100, p95Ms: 100, maxMs: 100 },
      guardBuffer: { sampleCount: 2, p50Ms: 150, p95Ms: 150, maxMs: 150 },
    });
    expect(aggregate.groups[0]?.checks.find((check) => check.key === "ttft_max")).toMatchObject({
      sampleCount: 4,
      value: 700,
      status: "not_evaluated",
    });
  });

  it("复用稳定 ttftBucket 函数处理精确边界，并输出总体和分类的结构化/Markdown 分桶与四段", () => {
    expect([999, 1_000, 2_000, 4_000, 8_000].map(ttftBucket)).toEqual([
      { key: "lt_1s", label: "<1s" },
      { key: "1s_to_2s", label: "[1,2)s" },
      { key: "2s_to_4s", label: "[2,4)s" },
      { key: "4s_to_8s", label: "[4,8)s" },
      { key: "gte_8s", label: ">=8s" },
    ]);
    expect(() => ttftBucket(-1)).toThrow(RangeError);

    const runFor = (
      scenarioId: string,
      category: BenchmarkScenario["category"],
      values: readonly number[],
    ): ScenarioRun => {
      const timeline: TraceEvent[] = [];
      for (const [index, value] of values.entries()) {
        const turnId = `${scenarioId}-turn-${index}`;
        timeline.push(
          input(`m${index + 1}`, 0, turnId),
          trace("STANCE_READY", 0, { turnId, payload: { stance: stance(turnId, "DIRECT") } }),
          trace("GATEWAY_CHUNK", value, {
            turnId,
            payload: {
              deltaText: "回答",
              turnLatencyTrace: latencyTrace(turnId, {
                tStep0End: 1_100,
                tTalkerDispatch: 1_200,
                tLlmFirstContent: 1_300,
                tGatewayFirstChunk: 1_400,
              }),
            },
          }),
        );
      }
      return makeRun({
        scenario: makeScenario({ scenarioId, category, deltas: values.map(() => 0) }),
        timeline,
      });
    };
    const report = buildBenchmarkReport([
      runFor("intent-buckets", "intent", [0, 999, 1_000, 1_999, 2_000]),
      runFor("burst-buckets", "burst", [3_999, 4_000, 7_999, 8_000]),
    ]);
    const intent = report.categories.find((category) => category.category === "intent");
    const burst = report.categories.find((category) => category.category === "burst");

    expect(report.aggregate.firstChunkTtft.maxMs).toBe(8_000);
    expect(report.aggregate.ttftBuckets).toEqual([
      { key: "lt_1s", label: "<1s", sampleCount: 2, ratio: 2 / 9 },
      { key: "1s_to_2s", label: "[1,2)s", sampleCount: 2, ratio: 2 / 9 },
      { key: "2s_to_4s", label: "[2,4)s", sampleCount: 2, ratio: 2 / 9 },
      { key: "4s_to_8s", label: "[4,8)s", sampleCount: 2, ratio: 2 / 9 },
      { key: "gte_8s", label: ">=8s", sampleCount: 1, ratio: 1 / 9 },
    ]);
    expect(intent?.metrics.firstChunkTtft.maxMs).toBe(2_000);
    expect(intent?.metrics.ttftBuckets.map((bucket) => bucket.sampleCount)).toEqual([2, 2, 1, 0, 0]);
    expect(burst?.metrics.firstChunkTtft.maxMs).toBe(8_000);
    expect(burst?.metrics.ttftBuckets.map((bucket) => bucket.sampleCount)).toEqual([0, 0, 1, 2, 1]);
    expect(burst?.metrics.ttftSegments.step0).toEqual({ sampleCount: 4, p50Ms: 100, p95Ms: 100, maxMs: 100 });
    expect(burst?.metrics.ttftSegments.queueToTalker.maxMs).toBe(100);
    expect(burst?.metrics.ttftSegments.talkerFirstToken.maxMs).toBe(100);
    expect(burst?.metrics.ttftSegments.guardBuffer.maxMs).toBe(100);

    const markdown = renderMarkdownReport(report);
    const burstMarkdown = markdown.split("### 连发聚合（burst）")[1] ?? "";
    expect(burstMarkdown).toContain("### 首 chunk TTFT 总时延与四段分解");
    expect(burstMarkdown).toContain("| 总 TTFT | 4 | 4000.00ms | 8000.00ms | 8000.00ms |");
    expect(burstMarkdown).toContain("| t_step0 | 4 | 100.00ms | 100.00ms | 100.00ms |");
    expect(burstMarkdown).toContain("### 首 chunk TTFT 五档分桶");
    expect(burstMarkdown).toContain("| >=8s | 1 | 25.00% |");
  });

  it("结构化报告和 Markdown 末尾给出 Top10 最慢回合及全部诊断字段", () => {
    const scenario = makeScenario({ scenarioId: "slow-turns", deltas: Array.from({ length: 11 }, () => 0) });
    const timeline: TraceEvent[] = [];
    for (let index = 0; index < 11; index += 1) {
      const turnId = `turn-${index}`;
      timeline.push(
        input(`m${index + 1}`, 0, turnId),
        trace("STANCE_READY", 0, { turnId, payload: { stance: stance(turnId, "HOLD") } }),
        trace("GATEWAY_CHUNK", (index + 1) * 100, {
          turnId,
          payload: {
            deltaText: "回答",
            turnLatencyTrace: latencyTrace(turnId, {
              tStep0End: 1_100,
              tTalkerDispatch: 1_200,
              holdWaitMs: 7,
              tLlmFirstContent: 1_300,
              tGatewayFirstChunk: 1_400,
              ...(index === 10 ? {
                step0Attempts: 3,
                step0FallbackUsed: true,
                droppedReasoningChars: 11,
                outputGuardBufferedChars: 13,
              } : {}),
            }),
          },
        }),
      );
    }
    const report = buildBenchmarkReport([makeRun({ scenario, timeline })]);

    expect(report.aggregate.top10SlowestTurns.map((turn) => turn.totalTtftMs)).toEqual([
      1_100, 1_000, 900, 800, 700, 600, 500, 400, 300, 200,
    ]);
    expect(report.aggregate.top10SlowestTurns[0]).toEqual({
      scenarioId: "slow-turns",
      turnId: "turn-10",
      posture: "HOLD",
      totalTtftMs: 1_100,
      step0Ms: 100,
      queueToTalkerMs: 93,
      talkerFirstTokenMs: 100,
      guardBufferMs: 100,
      step0Attempts: 3,
      step0FallbackUsed: true,
      holdWaitMs: 7,
      droppedReasoningChars: 11,
      outputGuardBufferedChars: 13,
    });

    const markdown = renderMarkdownReport(report);
    expect(markdown.indexOf("## Top 10 最慢回合")).toBeGreaterThan(markdown.indexOf("## 每次运行的最终状态与全部违规"));
    expect(markdown).toContain("| scenarioId | turnId | posture | 总 TTFT | t_step0 | t_queue_to_talker | t_talker_first_token | t_guard_buffer | step0Attempts | step0FallbackUsed | holdWaitMs | droppedReasoningChars | outputGuardBufferedChars |");
    expect(markdown).toContain("| slow-turns | turn-10 | HOLD | 1100.00ms | 100.00ms | 93.00ms | 100.00ms | 100.00ms | 3 | true | 7.00ms | 11 | 13 |");
    expect(markdown).not.toContain("| slow-turns | turn-0 |");
  });
});

describe("live/annotated 评测有效性", () => {
  const scenario = makeScenario({
    deltas: [0, 100],
    expectations: [
      { messageId: "m1", handling: "HANDLE", posture: "DIRECT", tool: "FORBIDDEN" },
      { messageId: "m2", handling: "HANDLE", posture: "DIRECT", tool: "OPTIONAL" },
    ],
  });
  const spawned: DomainEvent = {
    type: "STANCE_ISSUED",
    eventId: "stance-issued-1",
    sessionId: "session-1",
    timestamp: "2026-01-01T00:00:00.020Z",
    turnId: "turn-m1",
    posture: "DIRECT",
    interruptCurrentSpeech: false,
    spawnedActionIds: ["action-forbidden"],
    cancelledActionIds: [],
  };
  const timeline = [
    input("m1", 0),
    trace("STANCE_READY", 10, { turnId: "turn-m1", payload: { stance: stance("turn-m1", "DIRECT") } }),
    trace("DOMAIN_EVENT", 20, { turnId: "turn-m1", payload: { event: spawned } }),
    input("m2", 100),
    trace("STANCE_READY", 110, { turnId: "turn-m2", payload: { stance: stance("turn-m2", "DIRECT") } }),
  ];

  it("annotated 的模型姿态和工具指标为 null 并带 not_evaluated，入口协议指标仍可评", () => {
    const run = makeRun({ scenario, timeline, llmMode: "annotated" });
    const redlines = evaluateRedlines(run);
    const metrics = evaluateScenarioMetrics(run, redlines);

    expect(metrics.postureAccuracy.value).toBeNull();
    expect(metrics.postureAccuracy.status).toBe("not_evaluated");
    expect(metrics.postureAccuracy.notEvaluatedReason).toContain("annotated");
    expect(metrics.forbiddenToolTriggerRate.value).toBeNull();
    expect(metrics.forbiddenToolTriggerRate.status).toBe("not_evaluated");
    expect(metrics.entryRouteDecisionCount).toBe(2);
    expect(metrics.unexpectedDispatchCount).toBe(0);
    expect(metrics.missedDispatchCount).toBe(0);
  });

  it("live 使用真实 STANCE_READY 和 spawnedActionIds 计算比率", () => {
    const metrics = metricsFor(makeRun({ scenario, timeline, llmMode: "live" }));

    expect(metrics.postureAccuracy).toMatchObject({ value: 1, numerator: 2, denominator: 2, status: "evaluated" });
    expect(metrics.forbiddenToolTriggerRate).toMatchObject({ value: 1, numerator: 1, denominator: 1, status: "evaluated" });
    expect(metrics.requiredToolRecall.status).toBe("not_evaluated");
    expect(metrics.requiredToolPrecision).toMatchObject({ value: 0, numerator: 0, denominator: 1 });
  });

  it("分别计算工具需求召回率和触发精确率", () => {
    const scenario = makeScenario({
      deltas: [0, 100, 100],
      expectations: [
        { messageId: "m1", handling: "HANDLE", posture: "BRIDGE", tool: "REQUIRED", capabilityIds: ["realtime_search"] },
        { messageId: "m2", handling: "HANDLE", posture: "DIRECT", tool: "FORBIDDEN" },
        { messageId: "m3", handling: "HANDLE", posture: "BRIDGE", tool: "REQUIRED", capabilityIds: ["realtime_search"] },
      ],
    });
    const spawnedM2 = { ...spawned, turnId: "turn-m2", eventId: "spawn-m2" };
    const metrics = metricsFor(makeRun({
      scenario,
      llmMode: "live",
      timeline: [
        input("m1", 0),
        trace("STANCE_READY", 10, { turnId: "turn-m1", payload: { stance: stance("turn-m1", "BRIDGE") } }),
        trace("DOMAIN_EVENT", 20, { turnId: "turn-m1", payload: { event: spawned } }),
        input("m2", 100),
        trace("STANCE_READY", 110, { turnId: "turn-m2", payload: { stance: stance("turn-m2", "DIRECT") } }),
        trace("DOMAIN_EVENT", 120, { turnId: "turn-m2", payload: { event: spawnedM2 } }),
        input("m3", 200),
        trace("STANCE_READY", 210, { turnId: "turn-m3", payload: { stance: stance("turn-m3", "BRIDGE") } }),
      ],
    }));

    expect(metrics.requiredToolRecall).toMatchObject({ value: 0.5, numerator: 1, denominator: 2 });
    expect(metrics.requiredToolPrecision).toMatchObject({ value: 0.5, numerator: 1, denominator: 2 });
    expect(metrics.forbiddenToolTriggerRate).toMatchObject({ value: 1, numerator: 1, denominator: 1 });
  });

  it("标签要求未登记能力时跳过姿态评分并单独计数", () => {
    const scenario = makeScenario({
      deltas: [0, 100],
      expectations: [
        { messageId: "m1", handling: "HANDLE", posture: "BRIDGE", tool: "REQUIRED", capabilityIds: ["doc_convert"] },
        { messageId: "m2", handling: "HANDLE", posture: "DIRECT", tool: "FORBIDDEN" },
      ],
    });
    const metrics = metricsFor(makeRun({
      scenario,
      llmMode: "live",
      timeline: [
        trace("CAPABILITIES", 0, { payload: { capIds: ["realtime_search"] } }),
        input("m1", 0),
        trace("STANCE_READY", 10, { turnId: "turn-m1", payload: { stance: stance("turn-m1", "BRIDGE") } }),
        input("m2", 100),
        trace("STANCE_READY", 110, { turnId: "turn-m2", payload: { stance: stance("turn-m2", "DIRECT") } }),
      ],
    }));

    expect(metrics.postureAccuracy).toMatchObject({ value: 1, numerator: 1, denominator: 1 });
    expect(metrics.unsatisfiableLabelCount).toBe(1);
  });
});

describe("记忆、连发与聚合报告", () => {
  it("已处理的记忆提取降级单列观测，不计作未捕获运行错误", () => {
    const metrics = metricsFor(makeRun({
      timeline: [trace("MEMORY_EXTRACTION_FALLBACK", 1, { payload: { error: "malformed JSON" } })],
    }));
    expect(metrics.memoryExtractionFallbackCount).toBe(1);
    expect(metrics.errorCount).toBe(0);
  });

  it("计算 expectMemory 命中率、Prefetch 百分位与 >80ms 数", () => {
    const scenario = makeScenario({
      deltas: [0, 100, 100],
      category: "memory",
      expectations: [
        { messageId: "m1", handling: "HANDLE", posture: "DIRECT", tool: "OPTIONAL", expectMemory: true },
        { messageId: "m2", handling: "HANDLE", posture: "DIRECT", tool: "OPTIONAL", expectMemory: false },
        { messageId: "m3", handling: "HANDLE", posture: "DIRECT", tool: "OPTIONAL", expectMemory: true },
      ],
    });
    const metrics = metricsFor(makeRun({
      scenario,
      timeline: [
        input("m1", 0),
        trace("PREFETCH_FINISHED", 40, { turnId: "turn-m1", payload: { memories: ["记忆"], durationMs: 40 } }),
        input("m2", 100),
        trace("PREFETCH_FINISHED", 200, { turnId: "turn-m2", payload: { memories: [], durationMs: 100 } }),
        input("m3", 300),
      ],
    }));

    expect(metrics.prefetchHitRate).toMatchObject({ value: 0.5, numerator: 1, denominator: 2 });
    expect(metrics.prefetchDuration).toEqual({ sampleCount: 2, p50Ms: 40, p95Ms: 100 });
    expect(metrics.prefetchOver80msCount).toBe(1);
  });

  it("跨 scenario 汇总同 sender/target 且 0<delta<=3000 的原始连发 delta", () => {
    const first = makeRun({
      scenario: makeScenario({ scenarioId: "burst-a", category: "burst", deltas: [0, 100, 200, 4_000] }),
    });
    const second = makeRun({
      scenario: makeScenario({ scenarioId: "burst-b", category: "burst", deltas: [0, 300, 1_000] }),
    });
    const firstMetrics = metricsFor(first);
    expect(firstMetrics.burstDeltaSamplesMs).toEqual([100, 200]);

    const aggregate = aggregateMetrics([evaluation(first), evaluation(second)]);
    expect(aggregate.burstDelta).toEqual({ sampleCount: 4, p50Ms: 200, p80Ms: 1_000 });
    expect(aggregate.groups.map((group) => group.name)).toEqual([
      "响应速度",
      "控制面精度",
      "防互搏红线",
      "拟人体验",
    ]);
    expect(aggregate.groups[0]?.checks.find((check) => check.key === "burst_p80")?.status).toBe("not_evaluated");
    expect(aggregate.groups[0]?.checks.find((check) => check.key === "burst_p80")?.value).toBe(1_000);
    expect(aggregate.groups[0]?.checks.find((check) => check.key === "step0_p50")?.status).toBe("not_evaluated");
  });

  it("TTFT 从首个聚合分片到达起算，并单独记录聚合窗额外等待", () => {
    const scenario = makeScenario({
      deltas: [0, 400, 400],
      category: "burst",
      expectations: [
        { messageId: "m1", handling: "HANDLE", posture: "DIRECT", tool: "FORBIDDEN" },
        { messageId: "m2", handling: "HANDLE", posture: "HOLD", tool: "REQUIRED", capabilityIds: ["realtime_search"] },
        { messageId: "m3", handling: "HANDLE", posture: "DIRECT", tool: "FORBIDDEN" },
      ],
    });
    const metrics = metricsFor(makeRun({
      scenario,
      timeline: [
        trace("INPUT_FRAGMENT_RECEIVED", 1_000, { turnId: "turn-m3", messageId: "m1", payload: { userText: "text-m1" } }),
        trace("INPUT_FRAGMENT_RECEIVED", 1_400, { turnId: "turn-m3", messageId: "m2", payload: { userText: "text-m2" } }),
        trace("INPUT_FRAGMENT_RECEIVED", 1_800, { turnId: "turn-m3", messageId: "m3", payload: { userText: "text-m3" } }),
        trace("INPUT_STARTED", 2_600, {
          turnId: "turn-m3",
          messageId: "m3",
          payload: { userText: "text-m1\ntext-m2\ntext-m3", sourceMessageIds: ["m1", "m2", "m3"], coalesced: true },
        }),
        trace("STANCE_READY", 2_620, { turnId: "turn-m3", payload: { stance: stance("turn-m3", "BRIDGE") } }),
        trace("GATEWAY_CHUNK", 2_700, { turnId: "turn-m3", payload: { utteranceId: "u1", deltaText: "接上", isFinal: true } }),
      ],
    }));

    expect(metrics.step0SamplesMs).toEqual([20]);
    expect(metrics.coalesceWaitSamplesMs).toEqual([1_600]);
    expect(metrics.firstChunkTtftSamplesMs).toEqual([1_700]);
  });

  it("聚合 Turn 用合并后的标签评姿态与工具，而不是只看最后一片", () => {
    const scenario = makeScenario({
      deltas: [0, 400, 400],
      category: "burst",
      expectations: [
        { messageId: "m1", handling: "HANDLE", posture: "DIRECT", tool: "FORBIDDEN" },
        { messageId: "m2", handling: "HANDLE", posture: "HOLD", tool: "REQUIRED", capabilityIds: ["realtime_search"] },
        { messageId: "m3", handling: "HANDLE", posture: "DIRECT", tool: "FORBIDDEN" },
      ],
    });
    const metrics = metricsFor(makeRun({
      scenario,
      timeline: [
        trace("INPUT_STARTED", 2_600, {
          turnId: "turn-m3",
          messageId: "m3",
          payload: { userText: "text-m1\ntext-m2\ntext-m3", sourceMessageIds: ["m1", "m2", "m3"], coalesced: true },
        }),
        trace("STANCE_READY", 2_620, { turnId: "turn-m3", payload: { stance: stance("turn-m3", "HOLD") } }),
      ],
    }));

    // 合并标签是 HOLD + REQUIRED；实际是 HOLD，因此姿态正确，且不算 FORBIDDEN 误触发。
    expect(metrics.postureAccuracy).toMatchObject({ value: 1, numerator: 1, denominator: 1 });
    expect(metrics.forbiddenToolTriggerRate.status).toBe("not_evaluated");
  });

  it("过滤不同 sender 的 delta，且空聚合绝不判 pass", () => {
    const run = makeRun({
      scenario: makeScenario({ deltas: [0, 100, 200], senderIds: ["user-1", "user-2", "user-2"] }),
    });
    expect(metricsFor(run).burstDeltaSamplesMs).toEqual([200]);

    const empty = aggregateMetrics([]);
    for (const group of empty.groups) {
      for (const check of group.checks) expect(check.status).toBe("not_evaluated");
    }
  });

  it("报告标明混合模式、真实/合成数量、最终状态、错误和全部违规", () => {
    const synthetic = makeRun({
      scenario: makeScenario({
        scenarioId: "synthetic-entry",
        category: "noise",
        expectations: [
          { messageId: "m1", handling: "IGNORE", tool: "FORBIDDEN" },
          { messageId: "m2", handling: "HANDLE", posture: "DIRECT", tool: "OPTIONAL" },
          { messageId: "m3", handling: "HANDLE", posture: "DIRECT", tool: "OPTIONAL" },
        ],
      }),
      timeline: [input("m1", 0)],
      errors: ["synthetic error"],
      finalMindState: mindState(7),
    });
    const real = makeRun({
      scenario: makeScenario({ scenarioId: "real-annotated", provenance: "qqbot-dsh", category: "memory" }),
      llmMode: "annotated",
    });
    const report = buildBenchmarkReport([synthetic, real]);
    const markdown = renderMarkdownReport(report);

    expect(report.runMode).toBe("mixed");
    expect(report.realScenarioCount).toBe(1);
    expect(report.syntheticScenarioCount).toBe(1);
    expect(report.aggregate.finalStates[0]?.mindState.stateVersion).toBe(7);
    expect(report.aggregate.errorCount).toBe(1);
    expect(markdown).toContain("响应速度");
    expect(markdown).toContain("控制面精度");
    expect(markdown).toContain("防互搏红线");
    expect(markdown).toContain("拟人体验");
    expect(markdown).toContain("真实 qqbot-dsh **1**");
    expect(markdown).toContain("合成 synthetic **1**");
    expect(markdown).toContain("ENTRY_UNEXPECTED_DISPATCH");
    expect(markdown).toContain("synthetic error");
    expect(markdown).toContain("stateVersion=7");
    expect(markdown).toContain("not_evaluated");
  });
});
