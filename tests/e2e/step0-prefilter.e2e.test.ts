import { describe, expect, it } from "vitest";
import { createHarness, decision, waitUntil } from "./helpers/harness.js";

describe("Step 0 快筛与预取边界", () => {
  it("纯附和跳过 LLM 但保留 prefetch；纯取消只取消活跃动作", async () => {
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
      await waitUntil(() => harness.executor.lastSignalFor("active-search") !== undefined);
      expect(harness.llm.structuredRequests).toHaveLength(1);
      expect(harness.sidecar.prefetchInputs).toEqual(["现在价格多少？"]);

      const cancelled = await harness.kernel.handleUserInput({
        sessionId: "prefilter-session",
        turnId: "prefilter-turn-2",
        userText: "算了不用了",
        modality: "text",
      });
      expect(cancelled.posture).toBe("DIRECT");
      expect(cancelled.interruptCurrentSpeech).toBe(true);
      expect(harness.executor.lastSignalFor("active-search")?.aborted).toBe(true);
      expect(harness.llm.structuredRequests).toHaveLength(1);
      expect(harness.sidecar.prefetchInputs).toEqual(["现在价格多少？", "算了不用了"]);

      const direct = await harness.kernel.handleUserInput({
        sessionId: "prefilter-session",
        turnId: "prefilter-turn-3",
        userText: "👍",
        modality: "text",
      });
      expect(direct.posture).toBe("DIRECT");
      expect(harness.llm.structuredRequests).toHaveLength(1);
      expect(harness.sidecar.prefetchInputs).toHaveLength(3);
      expect(harness.errors).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });
});
