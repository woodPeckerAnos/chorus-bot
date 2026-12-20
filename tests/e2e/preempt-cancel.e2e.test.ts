import { describe, expect, it } from "vitest";
import { createHarness, decision, waitUntil } from "./helpers/harness.js";

describe("打断与取消（真值表行 1：纯叫停活跃任务）", () => {
  it("立即 abort 旧 Worker，并静默丢弃同一动作的迟到 DONE", async () => {
    const harness = await createHarness({
      workerDelayMs: 4000,
      decisions: [
        decision("BRIDGE", {
          intentNature: "EXPLICIT_TOOL_REQUEST",
          actionsToSpawn: [
            {
              actionId: "stale-search",
              capId: "quick_search",
              intent: "旧价格查询",
              triggerEvidence: "帮我查旧价格",
            },
          ],
        }),
        decision("DIRECT", {
          intentNature: "PURE_CANCEL",
          interruptCurrentSpeech: true,
          actionsToCancel: ["stale-search"],
        }),
      ],
      talkerReplies: [
        async function* (request) {
          yield "旧回答已经说出一部分。";
          // 保持 utterance 活跃，覆盖 abort→截断对账→重入 kernel 的完整竞态。
          await new Promise<void>((resolve) => {
            if (request.signal.aborted) resolve();
            else request.signal.addEventListener("abort", () => resolve(), { once: true });
          });
        },
      ],
    });
    try {
      await harness.kernel.handleUserInput({
        sessionId: "preempt-session",
        turnId: "preempt-turn-1",
        userText: "帮我查旧价格。",
        modality: "text",
      });
      await waitUntil(() => harness.workers.listActiveActions("preempt-session").length === 1);
      const oldWorkerId = harness.workers.listActiveActions("preempt-session")[0]!.actionId;
      await waitUntil(() => harness.executor.lastSignalFor(oldWorkerId) !== undefined);
      const workerSignal = harness.executor.lastSignalFor(oldWorkerId);
      expect(workerSignal?.aborted).toBe(false);

      // handleUserInput 只有在取消、状态刷新与新姿态启动全部协调完成后才返回；
      // 若 SpeechGate 等待对账重入同一内核锁，这里会在测试超时处直接暴露死锁。
      const acceptance = await harness.kernel.handleUserInput({
        sessionId: "preempt-session",
        turnId: "preempt-turn-2",
        userText: "别查了，换个话题。",
        modality: "text",
      });
      expect(acceptance.state).toBe("DECIDING");
      await waitUntil(() => harness.workers.isCancelled(oldWorkerId));
      expect(workerSignal?.aborted).toBe(true);
      expect(harness.executor.hasObservedAbort(oldWorkerId)).toBe(true);
      expect(harness.workers.isCancelled(oldWorkerId)).toBe(true);

      const before = await harness.mindStates.get("preempt-session");
      const late = await harness.kernel.handleWorkerUpdate("preempt-session", {
        actionId: oldWorkerId,
        capId: "quick_search",
        status: "DONE",
        summary: "旧任务迟到结果，绝不允许污染新对话。",
        rawPayload: { price: "999" },
      });
      expect(late).toBeNull();
      const after = await harness.mindStates.get("preempt-session");
      expect(after.verifiedFacts).toEqual(before.verifiedFacts);
      expect(after.passthroughSlots).toEqual(before.passthroughSlots);
      expect(after.pendingSparks).toEqual(before.pendingSparks);
      expect(after.verifiedFacts).not.toContain("旧任务迟到结果，绝不允许污染新对话。");

      const events = await harness.eventLog.replay("preempt-session");
      expect(
        events.some(
          (event) => event.type === "WORKER_UPDATE" && event.summary.includes("迟到结果"),
        ),
      ).toBe(false);
      expect(harness.errors).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });
});
