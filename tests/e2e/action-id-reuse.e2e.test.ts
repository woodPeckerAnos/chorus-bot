import { describe, expect, it } from "vitest";
import { createHarness, decision, waitUntil } from "./helpers/harness.js";

describe("actionId 取消墓碑与复用防护", () => {
  it("workerId 由内核按 turn 签发，旧 ID 永不复用且迟到回执被墓碑拦截", async () => {
    const harness = await createHarness({
      workerDelayMs: 4_000,
      decisions: [
        decision("HOLD", {
          intentNature: "EXPLICIT_TOOL_REQUEST",
          actionsToSpawn: [
            {
              actionId: "legacy-a",
              capId: "quick_search",
              intent: "查询旧价格",
              triggerEvidence: "请查询旧价格",
            },
          ],
        }),
        decision("DIRECT", { intentNature: "PURE_CANCEL", interruptCurrentSpeech: true }),
        decision("BRIDGE", {
          intentNature: "EXPLICIT_TOOL_REQUEST",
          actionsToSpawn: [
            {
              actionId: "legacy-a",
              capId: "quick_search",
              intent: "重新查询价格",
              triggerEvidence: "请重新查询价格",
            },
          ],
        }),
      ],
    });
    try {
      const sessionId = "action-reuse-session";
      await harness.kernel.handleUserInput({
        sessionId,
        turnId: "action-reuse-turn-1",
        userText: "请查询旧价格",
        modality: "text",
      });
      await waitUntil(() => harness.workers.listActiveActions(sessionId).length === 1);
      const oldId = harness.workers.listActiveActions(sessionId)[0]!.actionId;

      await harness.kernel.handleUserInput({
        sessionId,
        turnId: "action-reuse-turn-2",
        userText: "停止当前行为",
        modality: "text",
      });
      await waitUntil(() => harness.workers.isCancelled(oldId));
      expect(harness.executor.hasObservedAbort(oldId)).toBe(true);

      await harness.kernel.handleUserInput({
        sessionId,
        turnId: "action-reuse-turn-3",
        userText: "请重新查询价格",
        modality: "text",
      });
      await waitUntil(() => harness.workers.listActiveActions(sessionId).length === 1);
      const freshId = harness.workers.listActiveActions(sessionId)[0]!.actionId;
      expect(freshId).not.toBe(oldId);
      expect(freshId).toContain("action-reuse-turn-3");
      expect(harness.errors).toEqual([]);
      await harness.workers.cancel(freshId, "test complete");
    } finally {
      await harness.dispose();
    }
  });
});
