import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";

import {
  createTurnLatencyTrace,
  getCurrentTurnTrace,
  runWithTurnTrace,
} from "../turn-latency-trace.js";

describe("turn latency trace", () => {
  it("initializes counters and a monotonic ingress timestamp", () => {
    const before = performance.now();
    const trace = createTurnLatencyTrace("session-1", "turn-1");
    const after = performance.now();

    expect(trace).toEqual({
      sessionId: "session-1",
      turnId: "turn-1",
      traceId: "turn-1",
      tIngress: trace.tIngress,
      step0Attempts: 0,
      step0FallbackUsed: false,
      decisionAttempts: 0,
      decisionFallbackUsed: false,
      decisionFallbackCount: 0,
      reentries: [],
      recallHops: [],
      extensionCalls: [],
      holdWaitMs: 0,
      droppedReasoningChars: 0,
      outputGuardBufferedChars: 0,
    });
    expect(trace.tIngress).toBeGreaterThanOrEqual(before);
    expect(trace.tIngress).toBeLessThanOrEqual(after);

    trace.step0Attempts += 1;
    trace.tStep0Start = performance.now();
    expect(trace.step0Attempts).toBe(1);
    expect(trace.tStep0Start).toBeTypeOf("number");
  });

  it("returns undefined without a context and restores it after sync execution", () => {
    const trace = createTurnLatencyTrace("session-1", "turn-1");

    expect(getCurrentTurnTrace()).toBeUndefined();
    expect(
      runWithTurnTrace(trace, () => {
        expect(getCurrentTurnTrace()).toBe(trace);
        return "result";
      }),
    ).toBe("result");
    expect(getCurrentTurnTrace()).toBeUndefined();
  });

  it("isolates interleaved concurrent promises", async () => {
    const first = createTurnLatencyTrace("session-1", "turn-1");
    const second = createTurnLatencyTrace("session-2", "turn-2");
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const order: string[] = [];

    const run = (trace: typeof first, gate: Promise<void>) =>
      runWithTurnTrace(trace, async () => {
        order.push(`${trace.turnId}:start`);
        expect(getCurrentTurnTrace()).toBe(trace);
        await gate;
        order.push(`${trace.turnId}:end`);
        expect(getCurrentTurnTrace()).toBe(trace);
        return trace.turnId;
      });

    const firstResult = run(first, firstGate);
    const secondResult = run(second, secondGate);
    releaseSecond();
    await expect(secondResult).resolves.toBe("turn-2");
    releaseFirst();
    await expect(firstResult).resolves.toBe("turn-1");

    expect(order).toEqual(["turn-1:start", "turn-2:start", "turn-2:end", "turn-1:end"]);
    expect(getCurrentTurnTrace()).toBeUndefined();
  });

  it("restores the correct trace after timers and await boundaries", async () => {
    const first = createTurnLatencyTrace("session-1", "turn-1");
    const second = createTurnLatencyTrace("session-2", "turn-2");

    await Promise.all([
      runWithTurnTrace(first, async () => {
        await delay(5);
        expect(getCurrentTurnTrace()).toBe(first);
        await Promise.resolve();
        expect(getCurrentTurnTrace()).toBe(first);
      }),
      runWithTurnTrace(second, async () => {
        await Promise.resolve();
        expect(getCurrentTurnTrace()).toBe(second);
        await delay(1);
        expect(getCurrentTurnTrace()).toBe(second);
      }),
    ]);

    expect(getCurrentTurnTrace()).toBeUndefined();
  });
});
