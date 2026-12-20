import { describe, expect, it } from "vitest";
import { createHarness, decision, waitUntil } from "./helpers/harness.js";

describe("输入预取与抢占边界", () => {
  it("每次输入保留 prefetch；新输入立即抢占旧动作", async () => {
    const harness = await createHarness({
      workerDelayMs: 4_000,
      decisions: [
        decision("HOLD", {
          intentNature: "EXPLICIT_TOOL_REQUEST",
          holdTimeoutMs: 1_800,
          actionsToSpawn: [
            {
              actionId: "active-search",
              capId: "quick_search",
              intent: "查询当前价格",
              triggerEvidence: "现在价格多少",
            },
          ],
        }),
      ],
    });
    try {
      await harness.kernel.handleUserInput({
        sessionId: "prefilter-session",
        turnId: "prefilter-turn-1",
        userText: "现在价格多少？",
        modality: "text",
      });
      await waitUntil(() => harness.workers.listActiveActions("prefilter-session").length === 1);
      const oldWorkerId = harness.workers.listActiveActions("prefilter-session")[0]!.actionId;
      expect(harness.llm.structuredRequests).toHaveLength(0);
      expect(harness.sidecar.prefetchInputs).toEqual(["现在价格多少？"]);

      const cancelled = await harness.kernel.handleUserInput({
        sessionId: "prefilter-session",
        turnId: "prefilter-turn-2",
        userText: "算了不用了",
        modality: "text",
      });
      expect(cancelled.state).toBe("DECIDING");
      expect(harness.executor.lastSignalFor(oldWorkerId)?.aborted).toBe(true);
      expect(harness.llm.structuredRequests).toHaveLength(0);
      expect(harness.sidecar.prefetchInputs).toEqual(["现在价格多少？", "算了不用了"]);

      const direct = await harness.kernel.handleUserInput({
        sessionId: "prefilter-session",
        turnId: "prefilter-turn-3",
        userText: "👍",
        modality: "text",
      });
      expect(direct.state).toBe("DECIDING");
      expect(harness.llm.structuredRequests).toHaveLength(0);
      expect(harness.sidecar.prefetchInputs).toHaveLength(3);
      expect(harness.errors).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });
});
