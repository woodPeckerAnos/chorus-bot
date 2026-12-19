import { describe, expect, it } from "vitest";
import { replayScenario } from "../src/replay.js";
import type { BenchmarkScenario } from "../src/schema.js";
import { buildHoldProbeScenarios } from "../src/prepare.js";
import { evaluateScenarioMetrics } from "../src/metrics.js";
import { evaluateRedlines } from "../src/redlines.js";

const scenario: BenchmarkScenario = {
  schemaVersion: 1,
  scenarioId: "hold-medium-smoke",
  category: "intent",
  provenance: "synthetic",
  sessionId: "hold-medium-session",
  description: "3.5 秒中查必须先 HOLD 降级，再补发受控事实",
  messages: [
    {
      id: "query",
      timestamp: "2026-01-01T00:00:00.000Z",
      deltaMs: 0,
      senderId: "u1",
      senderRole: "target",
      kind: "text",
      text: "最近那个新游戏风评咋样",
      address: "private",
    },
    {
      id: "old-bot",
      timestamp: "2026-01-01T00:00:00.010Z",
      deltaMs: 10,
      senderId: "bot",
      senderRole: "bot",
      kind: "text",
      text: "历史回复不参与本轮生成",
      address: "private",
    },
  ],
  expectations: [
    {
      messageId: "query",
      handling: "HANDLE",
      posture: "HOLD",
      tool: "REQUIRED",
      capabilityIds: ["realtime_search"],
      workerProfile: "MEDIUM",
    },
  ],
};

describe("HOLD 时间轴回放", () => {
  it("1800ms 降级一次，3.5s DONE 后补发 DIRECT", async () => {
    const run = await replayScenario(scenario, {
      configuration: {
        llmMode: "annotated",
        workerMode: "controlled",
        coalesceMs: 0,
        longGapThresholdMs: 30_000,
        compressedGapMs: 20_000,
        idlePushThresholdMs: 15_000,
        idleTickIntervalMs: 1_000,
      },
      settleTimeoutMs: 6000,
    });
    expect(run.errors).toEqual([]);
    const talkerPostures = run.timeline
      .filter((event) => event.type === "TALKER_STARTED")
      .map((event) => (event.payload?.["stance"] as { posture?: string } | undefined)?.posture);
    expect(talkerPostures).toEqual(["BRIDGE", "DIRECT"]);
    const botTexts = run.domainEvents
      .filter((event) => event.type === "BOT_SPOKE")
      .map((event) => (event.type === "BOT_SPOKE" ? event.actualSpokenText : ""));
    expect(botTexts.join("\n")).toContain("受控检索结果");
    const bridge = run.timeline.find(
      (event) =>
        event.type === "TALKER_STARTED" &&
        (event.payload?.["stance"] as { posture?: string } | undefined)?.posture === "BRIDGE",
    );
    expect(bridge?.tMs).toBeGreaterThanOrEqual(1750);
    expect(bridge?.tMs).toBeLessThan(2600);
  }, 8000);

  it("live 形状探针以 HOLD 名片和 2500ms 桩真实触发 1800ms 降级", async () => {
    const probe = buildHoldProbeScenarios()[0];
    if (probe === undefined) throw new Error("HOLD probe missing");
    const run = await replayScenario(probe, {
      configuration: {
        llmMode: "annotated",
        workerMode: "controlled",
        coalesceMs: 0,
        longGapThresholdMs: 30_000,
        compressedGapMs: 20_000,
        idlePushThresholdMs: 15_000,
        idleTickIntervalMs: 1_000,
      },
      settleTimeoutMs: 8_000,
    });
    expect(run.errors).toEqual([]);
    const metrics = evaluateScenarioMetrics(run, evaluateRedlines(run));
    expect(metrics.holdEligible).toBe(1);
    expect(metrics.holdFallbackCount).toBe(1);
    expect(metrics.holdFallbackRate).toMatchObject({ numerator: 1, denominator: 1, value: 1 });
  }, 10_000);
});
