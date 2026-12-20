import { describe, expect, it } from "vitest";
import { replayScenario } from "../src/replay.js";
import type { BenchmarkScenario } from "../src/schema.js";

const scenario: BenchmarkScenario = {
  schemaVersion: 1,
  scenarioId: "idle-spark-smoke",
  category: "idle",
  provenance: "synthetic",
  sessionId: "idle-spark-session",
  description: "创作 Spark 等待冷场，送达后清除且完整落盘",
  tailIdleMs: 2000,
  messages: [
    {
      id: "create",
      timestamp: "2026-01-01T00:00:00.000Z",
      deltaMs: 0,
      senderId: "u1",
      senderRole: "target",
      kind: "text",
      text: "画一张雨夜和弦",
      address: "private",
    },
    {
      id: "context",
      timestamp: "2026-01-01T00:00:00.010Z",
      deltaMs: 10,
      senderId: "bot",
      senderRole: "bot",
      kind: "text",
      text: "历史上下文",
      address: "private",
    },
  ],
  expectations: [
    {
      messageId: "create",
      handling: "HANDLE",
      posture: "BRIDGE",
      tool: "REQUIRED",
      capabilityIds: ["creative_image_gen"],
      workerProfile: "FAST",
    },
  ],
};

describe("idle Spark 时间轴回放", () => {
  it("冷场后完整送达一次并消费 pendingSpark", async () => {
    const run = await replayScenario(scenario, {
      configuration: {
        llmMode: "annotated",
        workerMode: "controlled",
        coalesceMs: 0,
        longGapThresholdMs: 1000,
        compressedGapMs: 50,
        idlePushThresholdMs: 10,
        idleTickIntervalMs: 20,
      },
      settleTimeoutMs: 3000,
    });
    expect(run.errors).toEqual([]);
    const sparkDeliveries = run.domainEvents.filter(
      (event) =>
        event.type === "BOT_SPOKE" &&
        event.consumedSparkIds.some((sparkId) =>
          sparkId.startsWith("creative_image_gen:idle-spark-smoke:create:worker:"),
        ) &&
        !event.wasInterrupted,
    );
    expect(sparkDeliveries).toHaveLength(1);
    expect(sparkDeliveries[0]?.type).toBe("BOT_SPOKE");
    if (sparkDeliveries[0]?.type === "BOT_SPOKE") {
      expect(sparkDeliveries[0].actualSpokenText).toContain("雨夜和弦");
    }
    expect(run.finalMindState.pendingSparks).toEqual([]);
    expect(
      run.timeline.some(
        (event) =>
          event.type === "IDLE_TICK" &&
          Array.isArray(event.payload?.["pendingSparkIds"]) &&
          event.payload["pendingSparkIds"].length > 0,
      ),
    ).toBe(true);
  });
});
