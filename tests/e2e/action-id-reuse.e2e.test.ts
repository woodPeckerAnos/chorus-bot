import { describe, expect, it } from "vitest";
import { createHarness, decision, waitUntil } from "./helpers/harness.js";

describe("actionId 取消墓碑与复用防护", () => {
  it("模型重复使用已取消 ID 时由内核分配新 ID，不产生 stale 回执", async () => {
    const harness = await createHarness({
      workerDelayMs: 4_000,
      decisions: [
        decision("HOLD", {
          intentNature: "EXPLICIT_TOOL_REQUEST",
          holdTimeoutMs: 1_800,
          actionsToSpawn: [
            {
              actionId: "shared-action",
              capId: "quick_search",
              intent: "查询旧价格",
              triggerEvidence: "请查询旧价格",
            },
          ],
        }),
        decision("DIRECT", {
          intentNature: "PURE_CANCEL",
          interruptCurrentSpeech: true,
          actionsToCancel: ["shared-action"],
        }),
        decision("BRIDGE", {
          intentNature: "EXPLICIT_TOOL_REQUEST",
          actionsToSpawn: [
            {
              actionId: "shared-action",
              capId: "quick_search",
              intent: "重新查询价格",
              triggerEvidence: "请重新查询价格",
            },
          ],
        }),
      ],
    });
    try {
      await harness.kernel.handleUserInput({
        sessionId: "action-reuse-session",
        turnId: "action-reuse-turn-1",
        userText: "请查询旧价格",
        modality: "text",
      });
      await waitUntil(() => harness.executor.lastSignalFor("shared-action") !== undefined);
      await harness.kernel.handleUserInput({
        sessionId: "action-reuse-session",
        turnId: "action-reuse-turn-2",
        userText: "停止当前行为",
        modality: "text",
      });
      expect(harness.executor.lastSignalFor("shared-action")?.aborted).toBe(true);

      await harness.kernel.handleUserInput({
        sessionId: "action-reuse-session",
        turnId: "action-reuse-turn-3",
        userText: "请重新查询价格",
        modality: "text",
      });
      const events = await harness.eventLog.replay("action-reuse-session");
      const third = events.filter((event) => event.type === "STANCE_ISSUED").at(-1);
      expect(third?.type).toBe("STANCE_ISSUED");
      if (third?.type !== "STANCE_ISSUED") throw new Error("missing third stance");
      const freshId = third.spawnedActionIds[0];
      expect(freshId).toBe("shared-action:turn:action-reuse-turn-3");
      expect(freshId).not.toBe("shared-action");
      if (freshId === undefined) throw new Error("missing fresh action ID");
      await waitUntil(() => harness.executor.lastSignalFor(freshId) !== undefined);
      expect(harness.executor.hasObservedAbort("shared-action")).toBe(true);
      expect(harness.errors).toEqual([]);
      await harness.workers.cancel(freshId, "test complete");
    } finally {
      await harness.dispose();
    }
  });
});
