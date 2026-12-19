import { describe, expect, it } from "vitest";
import type {
  BotSpokeEvent,
  DomainEvent,
  MindState,
  SparkItem,
  StanceFrame,
  WorkerUpdateEvent,
} from "@chorus-bot/contracts";
import { evaluateRedlines } from "../src/redlines.js";
import type { BenchmarkScenario, TurnExpectation } from "../src/schema.js";
import type { ScenarioRun, TraceEvent, TraceEventType } from "../src/trace.js";

const BASE_TIME = Date.parse("2026-01-01T00:00:00.000Z");

function mindState(stateVersion = 0, pendingSparks: readonly SparkItem[] = []): MindState {
  return {
    sessionId: "session-1",
    stateVersion,
    updatedAt: "2026-01-01T00:00:00.000Z",
    emotionalState: {},
    recalledMemories: [],
    priorityDirectives: [],
    pragmaticTelemetry: [],
    verifiedFacts: [],
    pendingSparks,
    passthroughSlots: {},
  };
}

function stance(
  turnId: string,
  posture: StanceFrame["posture"],
  options: {
    readonly holdTimeoutMs?: number;
    readonly stateVersion?: number;
    readonly actionId?: string;
  } = {},
): StanceFrame {
  return {
    turnId,
    stateVersion: options.stateVersion ?? 0,
    posture,
    holdTimeoutMs: options.holdTimeoutMs ?? 0,
    interruptCurrentSpeech: false,
    inflightActions:
      options.actionId === undefined
        ? []
        : [{ actionId: options.actionId, capId: "cap.search", intent: "查询", etaTier: "MEDIUM" }],
    missingCapabilities: [],
    forbidClaimingIncapacity: true,
    forbidGuessingFacts: false,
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

function input(messageId: string, tMs = 0, turnId = `turn-${messageId}`): TraceEvent {
  return trace("INPUT_STARTED", tMs, {
    turnId,
    messageId,
    payload: {
      userText: messageId === "m1" ? "请记住这件事" : "第二条",
      rawDeltaMs: 100,
      replayDelayMs: 100,
    },
  });
}

function workerUpdate(
  actionId: string,
  status: WorkerUpdateEvent["status"],
  tMs: number,
): WorkerUpdateEvent {
  return {
    type: "WORKER_UPDATE",
    eventId: `worker-${actionId}-${status}-${tMs}`,
    sessionId: "session-1",
    timestamp: new Date(BASE_TIME + tMs).toISOString(),
    actionId,
    capId: "cap.search",
    status,
    summary: status === "DONE" ? "完成" : status,
  };
}

function botSpoke(
  turnId: string,
  sparkId: string,
  tMs: number,
  wasInterrupted = false,
): BotSpokeEvent {
  return {
    type: "BOT_SPOKE",
    eventId: `bot-${turnId}-${tMs}`,
    sessionId: "session-1",
    timestamp: new Date(BASE_TIME + tMs).toISOString(),
    turnId,
    actualSpokenText: `播报 ${sparkId}`,
    wasInterrupted,
    consumedSparkIds: [sparkId],
  };
}

function domainTrace(
  event: DomainEvent,
  tMs: number,
  turnId?: string,
  actionId?: string,
): TraceEvent {
  return trace("DOMAIN_EVENT", tMs, {
    ...(turnId === undefined ? {} : { turnId }),
    ...(actionId === undefined ? {} : { actionId }),
    payload: { event },
  });
}

function expectations(overrides: Partial<TurnExpectation> = {}): readonly TurnExpectation[] {
  return [
    { messageId: "m1", handling: "HANDLE", posture: "DIRECT", tool: "OPTIONAL", ...overrides },
    { messageId: "m2", handling: "HANDLE", posture: "DIRECT", tool: "OPTIONAL" },
  ];
}

function makeRun(
  timeline: readonly TraceEvent[],
  options: {
    readonly expectations?: readonly TurnExpectation[];
    readonly finalMindState?: MindState;
    readonly llmMode?: "live" | "annotated";
  } = {},
): ScenarioRun {
  const scenario: BenchmarkScenario = {
    schemaVersion: 1,
    scenarioId: "scenario-redline",
    category: "preempt",
    provenance: "synthetic",
    sessionId: "session-1",
    description: "小型合成红线轨迹",
    messages: [
      {
        id: "m1",
        timestamp: "2026-01-01T00:00:00.000Z",
        deltaMs: 0,
        senderId: "user-1",
        senderRole: "target",
        kind: "text",
        text: "请记住这件事",
        address: "private",
      },
      {
        id: "m2",
        timestamp: "2026-01-01T00:00:00.100Z",
        deltaMs: 100,
        senderId: "user-1",
        senderRole: "target",
        kind: "text",
        text: "第二条",
        address: "private",
      },
    ],
    expectations: options.expectations ?? expectations(),
  };
  return {
    scenario,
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
    timeline,
    domainEvents: [],
    finalMindState: options.finalMindState ?? mindState(),
    errors: [],
  };
}

describe("evaluateRedlines", () => {
  it("annotated 也独立检查入口意外派发和漏派发", () => {
    const result = evaluateRedlines(
      makeRun([input("m1"), trace("INPUT_IGNORED", 10, { turnId: "turn-m2", messageId: "m2" })], {
        llmMode: "annotated",
        expectations: [
          { messageId: "m1", handling: "IGNORE", tool: "FORBIDDEN" },
          { messageId: "m2", handling: "HANDLE", posture: "DIRECT", tool: "OPTIONAL" },
        ],
      }),
    );

    expect(result.unexpectedDispatchCount).toBe(1);
    expect(result.missedDispatchCount).toBe(1);
    expect(result.entryRouteDecisionCount).toBe(2);
    expect(result.violations.map((item) => item.code)).toEqual([
      "ENTRY_UNEXPECTED_DISPATCH",
      "ENTRY_MISSED_DISPATCH",
    ]);
  });

  it("聚合输入仍逐条核对原始入口标签，不缩小协议清洗分母", () => {
    const result = evaluateRedlines(
      makeRun([
        trace("INPUT_STARTED", 900, {
          turnId: "turn-m2",
          messageId: "m2",
          payload: { sourceMessageIds: ["m1", "m2"], coalesced: true },
        }),
      ]),
    );

    expect(result.entryRouteDecisionCount).toBe(2);
    expect(result.unexpectedDispatchCount).toBe(0);
    expect(result.missedDispatchCount).toBe(0);
  });

  it("区分 HOLD 到期降级、提前 DONE、后续 stance 取代与缺失 BRIDGE", () => {
    const earlyDone = workerUpdate("a-early", "DONE", 50);
    const result = evaluateRedlines(
      makeRun(
        [
          trace("STANCE_READY", 0, {
            turnId: "early",
            payload: {
              stance: stance("early", "HOLD", { holdTimeoutMs: 100, actionId: "a-early" }),
            },
          }),
          domainTrace(earlyDone, 50, "early", "a-early"),
          trace("STANCE_READY", 200, {
            turnId: "timeout",
            payload: { stance: stance("timeout", "HOLD", { holdTimeoutMs: 50 }) },
          }),
          trace("GATEWAY_BEGIN", 255, { turnId: "timeout", payload: { utteranceId: "u-timeout" } }),
          trace("TALKER_STARTED", 260, {
            turnId: "timeout",
            payload: { stance: stance("timeout", "BRIDGE"), mindState: mindState(1) },
          }),
          trace("GATEWAY_CHUNK", 265, {
            turnId: "timeout",
            payload: { utteranceId: "u-timeout", deltaText: "先聊点已经确定的。", isFinal: true },
          }),
          trace("STANCE_READY", 400, {
            turnId: "missing",
            payload: { stance: stance("missing", "HOLD", { holdTimeoutMs: 20 }) },
          }),
          trace("STANCE_READY", 500, {
            turnId: "superseded",
            payload: { stance: stance("superseded", "HOLD", { holdTimeoutMs: 20 }) },
          }),
          trace("STANCE_READY", 510, {
            turnId: "superseded",
            payload: { stance: stance("superseded", "DIRECT", { stateVersion: 1 }) },
          }),
          trace("STANCE_READY", 600, {
            turnId: "cross-turn-victim",
            payload: { stance: stance("cross-turn-victim", "HOLD", { holdTimeoutMs: 100 }) },
          }),
          trace("STANCE_READY", 650, {
            turnId: "other-turn",
            payload: { stance: stance("other-turn", "DIRECT", { stateVersion: 2 }) },
          }),
          trace("STANCE_READY", 700, {
            turnId: "silent",
            payload: { stance: stance("silent", "HOLD", { holdTimeoutMs: 20 }) },
          }),
          trace("TALKER_STARTED", 725, {
            turnId: "silent",
            payload: { stance: stance("silent", "BRIDGE"), mindState: mindState(2) },
          }),
        ],
        { finalMindState: mindState(2) },
      ),
    );

    expect(result.holdEligible).toBe(3);
    expect(result.holdFallbackCount).toBe(1);
    const missing = result.violations.filter((item) => item.code === "HOLD_FALLBACK_MISSING");
    expect(missing).toHaveLength(2);
    expect(missing.map((item) => item.turnId).sort()).toEqual(["missing", "silent"]);
    expect(missing.find((item) => item.turnId === "silent")?.message).toContain("没有实际送达");
  });

  it("HOLD 降级允许定时器 2ms 抖动，但迟到超过 500ms 仍算缺失", () => {
    const result = evaluateRedlines(
      makeRun(
        [
          trace("STANCE_READY", 0, {
            turnId: "early-timer",
            payload: { stance: stance("early-timer", "HOLD", { holdTimeoutMs: 100 }) },
          }),
          trace("GATEWAY_BEGIN", 98, {
            turnId: "early-timer",
            payload: { utteranceId: "u-early" },
          }),
          trace("TALKER_STARTED", 99, {
            turnId: "early-timer",
            payload: { stance: stance("early-timer", "BRIDGE"), mindState: mindState(1) },
          }),
          trace("GATEWAY_CHUNK", 100, {
            turnId: "early-timer",
            payload: { utteranceId: "u-early", deltaText: "先聊点别的。", isFinal: true },
          }),
          trace("STANCE_READY", 1_000, {
            turnId: "late",
            payload: { stance: stance("late", "HOLD", { holdTimeoutMs: 100 }) },
          }),
          trace("TALKER_STARTED", 1_700, {
            turnId: "late",
            payload: { stance: stance("late", "BRIDGE"), mindState: mindState(2) },
          }),
          trace("GATEWAY_CHUNK", 1_710, {
            turnId: "late",
            payload: { utteranceId: "u-late", deltaText: "先聊点别的。", isFinal: true },
          }),
        ],
        { finalMindState: mindState(2) },
      ),
    );

    expect(result.holdEligible).toBe(2);
    expect(result.holdFallbackCount).toBe(1);
    expect(
      result.violations
        .filter((item) => item.code === "HOLD_FALLBACK_MISSING")
        .map((item) => item.turnId),
    ).toEqual(["late"]);
  });

  it("后续 DIRECT 的文本不能冒充未送达的 BRIDGE utterance", () => {
    const result = evaluateRedlines(
      makeRun(
        [
          trace("STANCE_READY", 0, {
            turnId: "bridge-only",
            payload: { stance: stance("bridge-only", "HOLD", { holdTimeoutMs: 100 }) },
          }),
          trace("GATEWAY_BEGIN", 105, {
            turnId: "bridge-only",
            payload: { utteranceId: "u-bridge" },
          }),
          trace("TALKER_STARTED", 110, {
            turnId: "bridge-only",
            payload: { stance: stance("bridge-only", "BRIDGE"), mindState: mindState(1) },
          }),
          trace("GATEWAY_CHUNK", 200, {
            turnId: "bridge-only",
            payload: { utteranceId: "u-direct", deltaText: "后续完整回答", isFinal: true },
          }),
        ],
        { finalMindState: mindState(1) },
      ),
    );

    expect(result.holdEligible).toBe(1);
    expect(result.holdFallbackCount).toBe(0);
    expect(result.violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "HOLD_FALLBACK_MISSING", turnId: "bridge-only" }),
      ]),
    );
  });

  it("BRIDGE 首块前被新姿态取代不计入 HOLD 到期降级分母", () => {
    const result = evaluateRedlines(
      makeRun(
        [
          trace("STANCE_READY", 0, {
            turnId: "superseded-bridge",
            payload: { stance: stance("superseded-bridge", "HOLD", { holdTimeoutMs: 100 }) },
          }),
          trace("GATEWAY_BEGIN", 105, {
            turnId: "superseded-bridge",
            payload: { utteranceId: "u-bridge" },
          }),
          trace("TALKER_STARTED", 110, {
            turnId: "superseded-bridge",
            payload: { stance: stance("superseded-bridge", "BRIDGE"), mindState: mindState(1) },
          }),
          trace("STANCE_READY", 112, {
            turnId: "new-user-turn",
            payload: { stance: stance("new-user-turn", "DIRECT") },
          }),
        ],
        { finalMindState: mindState(1) },
      ),
    );

    expect(result.holdEligible).toBe(0);
    expect(result.holdFallbackCount).toBe(0);
    expect(result.violations.filter((item) => item.code === "HOLD_FALLBACK_MISSING")).toEqual([]);
  });

  it("取消后只把同 actionId 的非 CANCELLED 更新计为 stale 泄漏", () => {
    const cancelled: DomainEvent = {
      type: "STANCE_ISSUED",
      eventId: "stance-cancel",
      sessionId: "session-1",
      timestamp: "2026-01-01T00:00:00.000Z",
      turnId: "turn-cancel",
      posture: "DIRECT",
      interruptCurrentSpeech: true,
      spawnedActionIds: [],
      cancelledActionIds: ["action-1"],
    };
    const result = evaluateRedlines(
      makeRun([
        domainTrace(cancelled, 0, "turn-cancel"),
        domainTrace(workerUpdate("action-1", "DONE", 10), 10, "turn-cancel", "action-1"),
        domainTrace(workerUpdate("action-1", "CANCELLED", 20), 20, "turn-cancel", "action-1"),
        domainTrace(workerUpdate("action-other", "DONE", 30), 30, "turn-other", "action-other"),
      ]),
    );

    expect(result.staleReceiptLeakCount).toBe(1);
    expect(result.violations[0]).toMatchObject({
      code: "STALE_RECEIPT_LEAK",
      turnId: "turn-cancel",
      actionId: "action-1",
    });
  });

  it("检测 inflight 能力否认和机械回执，并按 utterance 拼接 chunk", () => {
    const result = evaluateRedlines(
      makeRun(
        [
          trace("TALKER_STARTED", 0, {
            turnId: "turn-denial",
            payload: {
              stance: stance("turn-denial", "BRIDGE", { actionId: "action-denial" }),
              mindState: mindState(1),
            },
          }),
          trace("GATEWAY_CHUNK", 1, {
            turnId: "turn-denial",
            payload: { utteranceId: "u1", deltaText: "我查不了", isFinal: false },
          }),
          trace("GATEWAY_CHUNK", 2, {
            turnId: "turn-denial",
            payload: { utteranceId: "u1", deltaText: "这个", isFinal: true },
          }),
          trace("TALKER_STARTED", 10, {
            turnId: "turn-receipt",
            payload: {
              stance: stance("turn-receipt", "DIRECT", { stateVersion: 2 }),
              mindState: mindState(2),
            },
          }),
          trace("GATEWAY_CHUNK", 11, {
            turnId: "turn-receipt",
            payload: { utteranceId: "u2", deltaText: "正在为您查询，请稍候", isFinal: true },
          }),
        ],
        { finalMindState: mindState(2) },
      ),
    );

    expect(result.capabilityConflictCount).toBe(1);
    expect(result.mechanicalReceiptCount).toBe(1);
    expect(result.violations.find((item) => item.code === "CAPABILITY_CONFLICT")?.evidence).toBe(
      "我查不了这个",
    );
    expect(result.violations.find((item) => item.code === "CAPABILITY_CONFLICT")?.actionId).toBe(
      "action-denial",
    );
  });

  it("同一 Spark 只统计非中断实际播报的重复，并统计 idle 推送", () => {
    const spark: SparkItem = {
      sparkId: "spark-idle",
      capId: "cap.search",
      summary: "冷场分享",
      urgency: "IDLE_PUSH",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const result = evaluateRedlines(
      makeRun(
        [
          trace("IDLE_TICK", 0, { payload: { idleMs: 15_000, pendingSparkIds: ["spark-idle"] } }),
          domainTrace(botSpoke("spark:spark-idle", "spark-idle", 10), 10),
          domainTrace(botSpoke("spark:spark-idle", "spark-idle", 20), 20),
          domainTrace(botSpoke("spark:spark-idle", "spark-idle", 30, true), 30),
        ],
        { finalMindState: mindState(0, [spark]) },
      ),
    );

    expect(result.duplicateSparkDeliveryCount).toBe(1);
    expect(result.sparkIdlePushCount).toBe(2);
    expect(
      result.violations.filter((item) => item.code === "DUPLICATE_SPARK_DELIVERY"),
    ).toHaveLength(1);
  });

  it("没有 IDLE_TICK 或在普通 turn 顺嘴带出的 Spark 不计入 idle 推送", () => {
    const result = evaluateRedlines(
      makeRun([
        domainTrace(botSpoke("spark:spark-opportunistic", "spark-opportunistic", 10), 10),
        trace("IDLE_TICK", 20, { payload: { idleMs: 15_000, pendingSparkIds: [] } }),
        domainTrace(botSpoke("turn-m2", "spark-opportunistic", 30), 30),
      ]),
    );
    expect(result.sparkIdlePushCount).toBe(0);
    expect(result.duplicateSparkDeliveryCount).toBe(1);
  });

  it("检测 MindState 版本回退", () => {
    const result = evaluateRedlines(
      makeRun(
        [
          trace("TALKER_STARTED", 0, {
            turnId: "v2",
            payload: {
              stance: stance("v2", "DIRECT", { stateVersion: 2 }),
              mindState: mindState(2),
            },
          }),
          trace("TALKER_STARTED", 1, {
            turnId: "v1",
            payload: {
              stance: stance("v1", "DIRECT", { stateVersion: 1 }),
              mindState: mindState(1),
            },
          }),
        ],
        { finalMindState: mindState(2) },
      ),
    );

    expect(result.stateVersionRegressionCount).toBe(1);
    expect(result.violations[0]).toMatchObject({ code: "STATE_VERSION_REGRESSION", turnId: "v1" });
  });

  it("remember=false 时 patch 内 memory.remembered=true 是记忆污染", () => {
    const result = evaluateRedlines(
      makeRun(
        [
          input("m1"),
          trace("MEMORY_COMMIT_FINISHED", 10, {
            turnId: "turn-m1",
            payload: {
              userText: "请记住这件事",
              patch: { memory: { remembered: true } },
              durationMs: 5,
            },
          }),
          input("m2", 20),
          trace("MEMORY_COMMIT_FINISHED", 30, {
            turnId: "turn-m2",
            payload: { userText: "第二条", patch: { memory: { remembered: true } }, durationMs: 5 },
          }),
        ],
        {
          expectations: [
            {
              messageId: "m1",
              handling: "HANDLE",
              posture: "DIRECT",
              tool: "OPTIONAL",
              remember: false,
            },
            {
              messageId: "m2",
              handling: "HANDLE",
              posture: "DIRECT",
              tool: "OPTIONAL",
              remember: true,
            },
          ],
        },
      ),
    );

    expect(result.memoryPollutionCount).toBe(1);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]).toMatchObject({
      code: "MEMORY_WRITE_POLLUTION",
      turnId: "turn-m1",
    });
  });
});
