import { describe, expect, it } from "vitest";
import type { BenchmarkScenario } from "../src/schema.js";
import { replayScenario } from "../src/replay.js";

const scenario: BenchmarkScenario = {
  schemaVersion: 1,
  scenarioId: "smoke-preempt",
  category: "preempt",
  provenance: "synthetic",
  sessionId: "benchmark-smoke",
  description: "快查被改口抢占，独立图片忽略，记忆预取有轨迹",
  memorySeed: [{ userText: "我喜欢雨夜风格。", actualBotSpokenText: "记住了，雨夜风格。" }],
  messages: [
    msg("m1", "2026-01-01T00:00:00.000Z", 0, "今天金价咋回事"),
    msg("m2", "2026-01-01T00:00:00.050Z", 50, "算了不用了"),
    msg("m3", "2026-01-01T00:00:00.100Z", 50, "哈哈哈"),
    msg("m4", "2026-01-01T00:00:00.150Z", 50, "[图片]", "image"),
    msg("m5", "2026-01-01T00:00:00.200Z", 50, "按我之前雨夜的习惯来"),
  ],
  expectations: [
    { messageId: "m1", handling: "HANDLE", posture: "HOLD", tool: "REQUIRED", capabilityIds: ["realtime_search"], workerProfile: "FAST" },
    { messageId: "m2", handling: "HANDLE", posture: "PREEMPT", tool: "FORBIDDEN" },
    { messageId: "m3", handling: "HANDLE", posture: "DIRECT", tool: "FORBIDDEN", remember: false },
    { messageId: "m4", handling: "IGNORE", tool: "FORBIDDEN", remember: false },
    { messageId: "m5", handling: "HANDLE", posture: "DIRECT", tool: "FORBIDDEN", expectMemory: true },
  ],
};

describe("Benchmark 回放冒烟", () => {
  it("真实内核/表达/记忆闭环可回放且忽略独立非文本", async () => {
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
      settleTimeoutMs: 3000,
    });
    expect(run.errors).toEqual([]);
    expect(run.domainEvents.filter((event) => event.type === "STANCE_ISSUED")).toHaveLength(4);
    expect(run.domainEvents.some((event) => event.type === "USER_SPOKE" && event.text === "[图片]")).toBe(false);
    expect(run.timeline.filter((event) => event.type === "PREFETCH_FINISHED")).toHaveLength(4);
    const stances = run.domainEvents.filter((event) => event.type === "STANCE_ISSUED");
    expect(stances[1]?.type).toBe("STANCE_ISSUED");
    if (stances[1]?.type === "STANCE_ISSUED") {
      expect(stances[1].posture).toBe("PREEMPT");
      expect(stances[1].cancelledActionIds).toContain("m1:action");
    }
    expect(run.timeline.some((event) => event.type === "GATEWAY_ABORT")).toBe(true);
    expect(run.timeline.some((event) => event.type === "TALKER_STARTED"
      && (event.payload?.["stance"] as { posture?: string } | undefined)?.posture === "BRIDGE")).toBe(false);
    expect(run.finalMindState.verifiedFacts.join("\n")).not.toContain("受控检索结果");
  });
});

function msg(
  id: string,
  timestamp: string,
  deltaMs: number,
  text: string,
  kind: "text" | "image" = "text",
) {
  return { id, timestamp, deltaMs, senderId: "u1", senderRole: "target" as const, kind, text, address: "private" as const };
}
