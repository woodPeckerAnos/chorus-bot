import { describe, expect, it } from "vitest";
import { createHarness, decision, waitUntil } from "./helpers/harness.js";

describe("HOLD 超时自动降级", () => {
  it("1800ms 后先 BRIDGE 暖场，事实完成后仍补发含精确槽位的 DIRECT 回答", async () => {
    const harness = await createHarness({
      workerDelayMs: 1850,
      decisions: [
        decision("HOLD", {
          intentNature: "EXPLICIT_TOOL_REQUEST",
          holdTimeoutMs: 1800,
          actionsToSpawn: [
            {
              actionId: "price-hold-1",
              capId: "quick_search",
              intent: "查询当前价格",
              triggerEvidence: "现在价格多少",
            },
          ],
        }),
      ],
    });
    try {
      const stance = await harness.kernel.handleUserInput({
        sessionId: "hold-session",
        turnId: "hold-turn-1",
        userText: "现在价格多少？",
        modality: "text",
      });
      expect(stance.posture).toBe("HOLD");
      expect(stance.holdTimeoutMs).toBe(1800);
      expect(harness.talker.requests).toHaveLength(0);

      await waitUntil(
        () => harness.talker.requests.some((request) => request.stance.posture === "BRIDGE"),
        2500,
      );
      expect(harness.talker.requests[0]?.stance.posture).toBe("BRIDGE");

      await waitUntil(() =>
        harness.talker.requests.some(
          (request) =>
            request.stance.posture === "DIRECT" &&
            request.mindState.passthroughSlots["price"] === "584.20 CNY",
        ),
      );
      await harness.sidecar.waitForCommit(2);
      const state = await harness.mindStates.get("hold-session");
      expect(state.verifiedFacts).toContain("已确认实时价格 {{slot_price}}。");
      expect(state.passthroughSlots["price"]).toBe("584.20 CNY");

      const events = await harness.eventLog.replay("hold-session");
      const spoken = events.filter((event) => event.type === "BOT_SPOKE");
      expect(spoken.at(-1)).toMatchObject({
        type: "BOT_SPOKE",
        actualSpokenText: "现在价格是 584.20 CNY。",
      });
      expect(spoken.at(-1)?.type).toBe("BOT_SPOKE");
      expect(harness.errors).toEqual([]);
    } finally {
      await harness.dispose();
    }
  }, 10_000);
});
