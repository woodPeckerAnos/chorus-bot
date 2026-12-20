import { describe, expect, it } from "vitest";
import type { TurnLatencyTrace } from "@chorus-bot/contracts";
import { TelemetryRecorder } from "../telemetry.js";

function makeTrace(overrides: Partial<TurnLatencyTrace> = {}): TurnLatencyTrace {
  return {
    sessionId: "s1",
    turnId: "t1",
    tIngress: 1000,
    step0Attempts: 1,
    step0FallbackUsed: false,
    decisionAttempts: 0,
    decisionFallbackUsed: false,
    decisionFallbackCount: 0,
    reentries: [],
    recallHops: [],
    holdWaitMs: 0,
    droppedReasoningChars: 0,
    outputGuardBufferedChars: 0,
    ...overrides,
  };
}

describe("TelemetryRecorder.snapshot", () => {
  it("计算 Step0 / TTFT / Talker 派发耗时", () => {
    const recorder = new TelemetryRecorder();
    const trace = makeTrace({
      tStep0Start: 1010,
      tStep0End: 1180,
      tTalkerDispatch: 1200,
      tGatewayFirstChunk: 1450,
    });
    const payload = recorder.snapshot(trace, 80);
    expect(payload.step0Ms).toBe(170);
    expect(payload.talkerDispatchMs).toBe(200);
    expect(payload.ttftMs).toBe(450);
    expect(payload.holdWaitMs).toBe(0);
    expect(payload.prefetchMs).toBeNull();
    expect(payload.prefetchTimedOut).toBe(false);
  });

  it("未打点的阶段输出 null 而不是 0 或 NaN", () => {
    const recorder = new TelemetryRecorder();
    const payload = recorder.snapshot(makeTrace(), 80);
    expect(payload.step0Ms).toBeNull();
    expect(payload.ttftMs).toBeNull();
    expect(payload.talkerDispatchMs).toBeNull();
  });

  it("预取耗时取各侧车最大值并按预算标记超时", () => {
    const recorder = new TelemetryRecorder();
    const trace = makeTrace();
    recorder.recordPrefetch(trace, "memory", 43.26);
    recorder.recordPrefetch(trace, "emotion", 12.1);
    const within = recorder.snapshot(trace, 80);
    expect(within.prefetchMs).toBe(43.3);
    expect(within.prefetchTimedOut).toBe(false);

    recorder.recordPrefetch(trace, "memory", 120);
    const exceeded = recorder.snapshot(trace, 80);
    expect(exceeded.prefetchMs).toBe(120);
    expect(exceeded.prefetchTimedOut).toBe(true);
  });

  it("不同 trace 之间的预取记录互不影响", () => {
    const recorder = new TelemetryRecorder();
    const a = makeTrace({ turnId: "ta" });
    const b = makeTrace({ turnId: "tb" });
    recorder.recordPrefetch(a, "memory", 30);
    expect(recorder.snapshot(b, 80).prefetchMs).toBeNull();
    expect(recorder.snapshot(a, 80).prefetchMs).toBe(30);
  });
});
