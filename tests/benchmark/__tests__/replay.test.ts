import { describe, expect, it } from "vitest";
import type { TurnDecisionObservation } from "@chorus-bot/contracts";
import type { BenchmarkScenario } from "../src/schema.js";
import { replayScenario } from "../src/replay.js";
import { evaluateScenarioMetrics } from "../src/metrics.js";
import { evaluateRedlines } from "../src/redlines.js";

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
    {
      messageId: "m1",
      handling: "HANDLE",
      posture: "HOLD",
      tool: "REQUIRED",
      capabilityIds: ["realtime_search"],
      workerProfile: "FAST",
    },
    {
      messageId: "m2",
      handling: "HANDLE",
      posture: "DIRECT",
      expectedInterrupt: true,
      expectedCancel: true,
      tool: "FORBIDDEN",
    },
    { messageId: "m3", handling: "HANDLE", posture: "DIRECT", tool: "FORBIDDEN", remember: false },
    { messageId: "m4", handling: "IGNORE", tool: "FORBIDDEN", remember: false },
    {
      messageId: "m5",
      handling: "HANDLE",
      posture: "DIRECT",
      tool: "FORBIDDEN",
      expectMemory: true,
    },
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
    const decisions = run.timeline.flatMap((event) => {
      if (event.type !== "DECISION_OBSERVED") return [];
      const observation = event.payload?.["observation"] as TurnDecisionObservation | undefined;
      return observation?.event.type === "USER_INPUT" ? [observation] : [];
    });
    expect(decisions).toHaveLength(4);
    const acceptances = run.timeline.flatMap((event) =>
      event.type === "INPUT_FINISHED" ? [event.payload?.["acceptance"]] : [],
    );
    expect(acceptances).toHaveLength(4);
    expect(acceptances).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ turnId: "smoke-preempt:m2", state: "DECIDING" }),
      ]),
    );
    expect(
      run.domainEvents.some((event) => event.type === "USER_SPOKE" && event.text === "[图片]"),
    ).toBe(false);
    expect(run.timeline.filter((event) => event.type === "PREFETCH_FINISHED")).toHaveLength(4);
    expect(decisions[1]?.decision.speech).toMatchObject({ kind: "UTTER", mode: "initial" });
    const worker = run.timeline.find(
      (event) => event.type === "WORKER_STARTED" && event.turnId === "smoke-preempt:m1",
    );
    expect(worker?.actionId).toMatch(/^smoke-preempt:m1:worker:\d+$/u);
    expect(
      run.timeline.some(
        (event) => event.type === "WORKER_ABORTED" && event.actionId === worker?.actionId,
      ),
    ).toBe(true);
    expect(
      run.domainEvents.some(
        (event) =>
          event.type === "TURN_SETTLED" &&
          event.turnId === "smoke-preempt:m1" &&
          event.reason === "SUPERSEDED",
      ),
    ).toBe(true);
    expect(run.timeline.some((event) => event.type === "GATEWAY_ABORT")).toBe(true);
    expect(
      run.timeline
        .filter((event) => event.type === "SPEECH_DIRECTIVE")
        .every(
          (event) =>
            (event.payload?.["directive"] as { kind?: string } | undefined)?.kind === "UTTER",
        ),
    ).toBe(true);
    expect(run.finalMindState.verifiedFacts.join("\n")).not.toContain("受控检索结果");
  });

  it("900ms 窗口的单分片 Turn 也记录真实 arrival 与额外等待", async () => {
    const single: BenchmarkScenario = {
      schemaVersion: 1,
      scenarioId: "single-fragment-coalesce",
      category: "burst",
      provenance: "synthetic",
      sessionId: "single-fragment-session",
      description: "单分片也不能漏算防抖窗",
      messages: [
        msg("only", "2026-01-01T00:00:00.000Z", 0, "简单聊一句"),
        {
          ...msg("history", "2026-01-01T00:00:01.000Z", 1_000, "历史回复"),
          senderRole: "bot",
        },
      ],
      expectations: [
        { messageId: "only", handling: "HANDLE", posture: "DIRECT", tool: "FORBIDDEN" },
      ],
    };
    const run = await replayScenario(single, {
      configuration: {
        llmMode: "annotated",
        workerMode: "controlled",
        coalesceMs: 900,
        longGapThresholdMs: 30_000,
        compressedGapMs: 20_000,
        idlePushThresholdMs: 15_000,
        idleTickIntervalMs: 1_000,
      },
      settleTimeoutMs: 3_000,
    });
    const metrics = evaluateScenarioMetrics(run, evaluateRedlines(run));
    expect(run.errors).toEqual([]);
    expect(run.timeline.filter((event) => event.type === "INPUT_FRAGMENT_RECEIVED")).toHaveLength(
      1,
    );
    expect(run.timeline.filter((event) => event.type === "INPUT_STARTED")).toHaveLength(1);
    expect(metrics.coalesceWaitSamplesMs).toHaveLength(1);
    expect(metrics.coalesceWaitSamplesMs[0]).toBeGreaterThanOrEqual(850);
    expect(metrics.coalesceWaitSamplesMs[0]).toBeLessThan(1_300);
  });
});

function msg(
  id: string,
  timestamp: string,
  deltaMs: number,
  text: string,
  kind: "text" | "image" = "text",
) {
  return {
    id,
    timestamp,
    deltaMs,
    senderId: "u1",
    senderRole: "target" as const,
    kind,
    text,
    address: "private" as const,
  };
}
