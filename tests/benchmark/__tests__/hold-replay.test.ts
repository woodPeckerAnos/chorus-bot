import { describe, expect, it } from "vitest";
import type { TurnDecisionObservation } from "@chorus-bot/contracts";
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

describe("legacy HOLD 的 STALL_PULSE 时间轴回放", () => {
  it("1800ms 非抢占 STALL，3.5s DONE 后补发 UTTER 并 SETTLED", async () => {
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
    const speechKinds = run.timeline
      .filter((event) => event.type === "SPEECH_DIRECTIVE")
      .map((event) => (event.payload?.["directive"] as { kind?: string } | undefined)?.kind);
    expect(speechKinds.at(-1)).toBe("UTTER");
    expect(speechKinds.slice(0, -1).every((kind) => kind === "ACK")).toBe(true);
    const botTexts = run.domainEvents
      .filter((event) => event.type === "BOT_SPOKE")
      .map((event) => (event.type === "BOT_SPOKE" ? event.actualSpokenText : ""));
    expect(botTexts.join("\n")).toContain("受控检索结果");
    const stall = run.timeline.find((event) => {
      if (event.type !== "DECISION_OBSERVED") return false;
      const observation = event.payload?.["observation"] as TurnDecisionObservation | undefined;
      return observation?.event.type === "STALL_PULSE";
    });
    expect(stall?.tMs).toBeGreaterThanOrEqual(1750);
    expect(stall?.tMs).toBeLessThan(2600);
    const observation = stall?.payload?.["observation"] as TurnDecisionObservation | undefined;
    expect(["ACK", "SILENT"]).toContain(observation?.decision.speech.kind);
    const worker = run.timeline.find((event) => event.type === "WORKER_STARTED");
    expect(
      run.timeline.some(
        (event) => event.type === "WORKER_ABORTED" && event.actionId === worker?.actionId,
      ),
    ).toBe(false);
    const settlements = run.domainEvents.filter(
      (event) => event.type === "TURN_SETTLED" && event.turnId === "hold-medium-smoke:query",
    );
    expect(settlements).toHaveLength(1);
    expect(settlements[0]).toMatchObject({ type: "TURN_SETTLED", reason: "COMPLETED" });
  }, 8000);

  it("live 形状探针以 legacy HOLD 名片和 2500ms 桩验证 STALL 收敛", async () => {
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
    const redlines = evaluateRedlines(run);
    expect(redlines.violations).toEqual([]);
    const metrics = evaluateScenarioMetrics(run, redlines);
    expect(metrics.holdEligible).toBe(1);
    expect(metrics.holdFallbackCount).toBe(1);
    expect(metrics.holdFallbackRate).toMatchObject({ numerator: 1, denominator: 1, value: 1 });
  }, 10_000);
});
