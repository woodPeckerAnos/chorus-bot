import { FakeLlmClient } from "@chorus-bot/llm";
import { afterEach, describe, expect, it } from "vitest";

import { MemorySidecar } from "../../index.js";
import { cleanupMemorySidecarTestResources, emptyPlan, track } from "./helpers.js";

afterEach(cleanupMemorySidecarTestResources);

describe("PragmaticTelemetryTracker & MissRecallAuditor", () => {
  it("tracks 3h/7d mentions and user/bot initiator counts with zero LLM", () => {
    let nowMs = Date.parse("2026-12-16T08:00:00.000Z");
    const sidecar = track(new MemorySidecar({ now: () => new Date(nowMs) }));
    const canvas = "## 马拉松训练\n- **配速计划**：周日长距离\n- 饮食忌口：少糖";

    // T0: 用户提及马拉松训练，Bot 也回了一句
    const t1 = sidecar.pragmatics.recordTurn({
      sessionId: "s-prag",
      canvasMarkdown: canvas,
      ownUtterance: "今天聊下马拉松训练的安排",
      actualBotSpokenText: "好的，马拉松训练这周可以循序渐进",
      seq: 1,
      now: new Date(nowMs),
    });
    expect(t1.find((i) => i.cueKey === "马拉松训练")).toMatchObject({
      mentionsInLast3h: 2,
      botMentionsInLast3h: 1,
      mentionsInLast7d: 2,
      lastInitiatedBy: "user",
    });

    // T0 + 1h: 仅 Bot 主动提起“马拉松训练”
    nowMs += 60 * 60 * 1_000;
    const t2 = sidecar.pragmatics.recordTurn({
      sessionId: "s-prag",
      canvasMarkdown: canvas,
      ownUtterance: "今天天气真好啊",
      actualBotSpokenText: "很适合去跑马拉松训练呢！",
      seq: 2,
      now: new Date(nowMs),
    });
    expect(t2.find((i) => i.cueKey === "马拉松训练")).toMatchObject({
      mentionsInLast3h: 3,
      botMentionsInLast3h: 2,
      mentionsInLast7d: 3,
      lastInitiatedBy: "bot",
    });

    // T0 + 4h: 超过 3h 窗口，3h 计数降为 0，但 7d 仍为 3
    nowMs += 3.5 * 60 * 60 * 1_000;
    const t3 = sidecar.pragmatics.getTelemetry("s-prag", canvas, new Date(nowMs));
    expect(t3.find((i) => i.cueKey === "马拉松训练")).toMatchObject({
      mentionsInLast3h: 0,
      botMentionsInLast3h: 0,
      mentionsInLast7d: 3,
    });
  });

  it("audits missed recall on user correction and surfaces candidate node to planner", async () => {
    const llm = new FakeLlmClient({
      structured: [
        emptyPlan({
          canvasEdits: [{ op: "append", newText: "## 忌口\n- 海鲜过敏" }],
          referencedNodeIdsToAdd: ["node-seafood"],
        }),
      ],
    });
    const sidecar = track(new MemorySidecar({ llmClient: llm }));

    // 预埋冷库旧节点（seq=1），初始画布不含它。
    await sidecar.coldStore.archiveNode({
      sessionId: "s-miss",
      nodeId: "node-seafood",
      content: "用户对海鲜过敏，不能吃虾蟹",
      evidenceQuote: "海鲜过敏",
      ownUtterance: "我对海鲜过敏，平时完全不吃虾蟹",
      turnId: "turn:1",
      createdSeq: 1,
    });

    // 先推进一次普通轮次让 turn seq > 1，然后用户纠正“我都说过我对海鲜过敏了”。
    await sidecar.onTurnCommitted({
      sessionId: "s-miss",
      userText: "哈哈",
      actualBotSpokenText: "晚上要不要吃海鲜大餐？",
    });
    const patch = await sidecar.onTurnCommitted({
      sessionId: "s-miss",
      userText: "不对，我都说过我对海鲜过敏了，别推荐虾蟹",
      actualBotSpokenText: "抱歉我记岔了",
    });

    const audits = sidecar.missAuditor.listAudits("s-miss");
    expect(audits).toHaveLength(1);
    expect(audits[0]?.missedNodeId).toBe("node-seafood");
    expect(audits[0]?.surfacedToCanvasAgent).toBe(true);
    expect((patch["memory"] as { missedAuditCount: number }).missedAuditCount).toBe(1);

    // 验证 planner 收到了客观漏检候选节点，并将其提权进画布。
    const plannerPrompt = JSON.parse(llm.structuredRequests[0]?.messages[0]?.content ?? "{}") as {
      missedRecallCandidates?: Array<{ nodeId: string }>;
    };
    expect(plannerPrompt.missedRecallCandidates?.[0]?.nodeId).toBe("node-seafood");
    expect(sidecar.canvasManager.getCurrentSnapshot("s-miss")?.referencedNodeIds).toContain(
      "node-seafood",
    );
  });
});
