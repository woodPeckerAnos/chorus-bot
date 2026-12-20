import { describe, expect, it } from "vitest";
import { createHarness, decision, waitUntil } from "./helpers/harness.js";

describe("非抢占式等待与整轮收敛", () => {
  it("慢 worker 不被魔法超时打断；STALL_PULSE 只发 ACK，最终事实补 UTTER 且侧车不记 ACK", async () => {
    const harness = await createHarness({
      workerDelayMs: 80,
      turnLimits: { stallPulseMs: 20 },
      decisions: [
        decision("HOLD", {
          intentNature: "EXPLICIT_TOOL_REQUEST",
          actionsToSpawn: [
            {
              actionId: "legacy-id-not-authoritative",
              capId: "quick_search",
              intent: "查询当前价格",
              triggerEvidence: "现在价格多少",
            },
          ],
        }),
      ],
    });
    try {
      const acceptance = await harness.kernel.handleUserInput({
        sessionId: "hold-session",
        turnId: "hold-turn-1",
        userText: "现在价格多少？",
        modality: "text",
      });
      expect(acceptance.state).toBe("DECIDING");

      await waitUntil(() =>
        harness.talker.requests.some((request) => request.speechDirective?.kind === "ACK"),
      );
      await waitUntil(async () =>
        (await harness.eventLog.replay("hold-session")).some(
          (event) => event.type === "TURN_SETTLED" && event.turnId === "hold-turn-1",
        ),
      );
      await harness.sidecar.waitForCommit(1);
      const state = await harness.mindStates.get("hold-session");
      expect(state.verifiedFacts).toContain("已确认实时价格 {{slot_price}}。");
      expect(state.passthroughSlots["price"]).toBe("584.20 CNY");

      const events = await harness.eventLog.replay("hold-session");
      const spoken = events.filter((event) => event.type === "BOT_SPOKE");
      expect(spoken).toHaveLength(2);
      expect(spoken[0]).toMatchObject({
        speechKind: "ack",
        actualSpokenText: "我还在等确认信息。",
      });
      expect(spoken[1]).toMatchObject({
        speechKind: "utter",
        actualSpokenText: "现在价格是 584.20 CNY。",
      });
      // 一个逻辑 turn 只提交一次，且纯 ACK 不进入长期记忆/稳定历史正文。
      expect(harness.sidecar.committed).toHaveLength(1);
      expect(harness.sidecar.committed[0]?.actualBotSpokenText).toBe("现在价格是 584.20 CNY。");
      expect(harness.errors).toEqual([]);
    } finally {
      await harness.dispose();
    }
  }, 10_000);
});
