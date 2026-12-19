import { describe, expect, it } from "vitest";
import { createHarness, decision, waitUntil } from "./helpers/harness.js";

describe("Spark Queue", () => {
  it("创作完成不粗暴插播，下一轮 DIRECT 顺嘴带出并在实际送达后清理", async () => {
    const harness = await createHarness({
      workerDelayMs: 20,
      decisions: [
        decision("BRIDGE", {
          intentNature: "EXPLICIT_TOOL_REQUEST",
          actionsToSpawn: [
            {
              actionId: "create-1",
              capId: "slow_create",
              intent: "画一幅雨夜插画",
              triggerEvidence: "画一幅雨夜插画",
            },
          ],
        }),
        decision("DIRECT"),
      ],
    });
    try {
      await harness.kernel.handleUserInput({
        sessionId: "spark-session",
        turnId: "spark-turn-1",
        userText: "画一幅雨夜插画。",
        modality: "text",
      });
      await waitUntil(
        async () => (await harness.mindStates.get("spark-session")).pendingSparks.length === 1,
      );
      await harness.sidecar.waitForCommit(1);
      expect(harness.talker.requests).toHaveLength(1);
      expect(harness.talker.requests[0]?.stance.posture).toBe("BRIDGE");

      await harness.kernel.handleUserInput({
        sessionId: "spark-session",
        turnId: "spark-turn-2",
        userText: "接着说吧。",
        modality: "text",
      });
      await harness.sidecar.waitForCommit(2);
      await waitUntil(
        async () => (await harness.mindStates.get("spark-session")).pendingSparks.length === 0,
      );

      const events = await harness.eventLog.replay("spark-session");
      const lastSpoke = events.filter((event) => event.type === "BOT_SPOKE").at(-1);
      expect(lastSpoke).toMatchObject({
        type: "BOT_SPOKE",
        actualSpokenText: "插画《雨夜和弦》已经完成。",
        consumedSparkIds: ["slow_create:create-1"],
      });
      expect(harness.errors).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });
});
