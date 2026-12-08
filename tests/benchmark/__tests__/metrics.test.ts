import { describe, expect, it } from "vitest";
import type { DomainEvent, MindState, StanceFrame } from "@chorus-bot/contracts";
import {
  aggregateMetrics,
  evaluateScenarioMetrics,
  nearestRankPercentile,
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
    inflightActions: [],
    missingCapabilities: [],
    forbidClaimingIncapacity: true,
    forbidGuessingFacts: false,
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

  it("计算 INPUT_STARTED→STANCE_READY 的 P50/P95，并只让初始 DIRECT/BRIDGE 进入 TTFT", () => {
    const scenario = makeScenario({ deltas: [0, 100, 100, 100] });
    const timeline: TraceEvent[] = [];
    const postures = ["DIRECT", "BRIDGE", "DIRECT", "HOLD"] as const;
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
    expect(metrics.firstChunkTtftSamplesMs).toEqual([100, 200, 300]);
    expect(metrics.firstChunkTtft).toEqual({ sampleCount: 3, p50Ms: 200, p95Ms: 300 });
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
