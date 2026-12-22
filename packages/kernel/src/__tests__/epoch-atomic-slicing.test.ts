/**
 * Epoch 原子工具调用闭环组切片与 FreehandExecutiveLoop 翻页重建单测。
 *
 * 验证硬不变量：
 * 1. 多组 `assistant(reasoning + content + tool_calls)` + `tool` 结果 + `[meter]` 在任意
 *    `epochOverlapTurns` 切片后均不存在孤立 `tool_result` 或缺失配对 `tool_call`；
 * 2. `FreehandExecutiveLoop` 触发 `EpochFlipController` 翻页后，新 Epoch 静态头部包含最新
 *    WorkingCanvas 与 Archived Chapters（带 `chorus-mem chapter/search` 调用提示），且尾部
 *    overlap 保持完整工具协议闭环。
 */
import type { LlmMessage } from "@chorus-bot/llm";
import { FakeLlmClient } from "@chorus-bot/llm";
import { describe, expect, it } from "vitest";
import {
  EpochFlipController,
  groupAtomicLlmMessages,
  sliceAtomicLlmMessageGroups,
  validateAtomicToolGroupIntegrity,
} from "../epoch-flip-controller.js";
import {
  BASH_TOOL,
  FreehandExecutiveLoop,
  type ExecutiveForkStablePrefix,
} from "../executive/index.js";

describe("EpochFlipController 原子工具调用闭环组切片", () => {
  it("sliceAtomicLlmMessageGroups 在多组交错推理+多工具调用中严格按原子组边界切分，零孤立 tool_result", () => {
    const messages: LlmMessage[] = [
      { role: "user", content: "[EVENT #1 USER_SPOKE] 查金价和天气" },
      {
        role: "assistant",
        content: "",
        reasoningContent: "先调用两条工具",
        toolCalls: [
          { id: "c1", name: "bash", arguments: { command: "chorus job start realtime_search '金价'" } },
          { id: "c2", name: "bash", arguments: { command: "chorus speak --intent 告知查询中 --yield" } },
        ],
      },
      { role: "tool", toolCallId: "c1", content: "[ASYNC_DISPATCHED #job_01]" },
      { role: "tool", toolCallId: "c2", content: "[BOT_SPOKE] 正在帮你查金价。" },
      { role: "user", content: "[meter] step 1 | epoch 0 | ctx 900 tok" },
      { role: "user", content: "[EVENT #2 USER_SPOKE] hello?" },
      {
        role: "assistant",
        content: "",
        reasoningContent: "快速回应打招呼",
        toolCalls: [{ id: "c3", name: "bash", arguments: { command: "chorus speak --intent 回应 --yield" } }],
      },
      { role: "tool", toolCallId: "c3", content: "[BOT_SPOKE] 嗨，我在！" },
      { role: "user", content: "[meter] step 2 | epoch 0 | ctx 1200 tok" },
    ];

    const groups = groupAtomicLlmMessages(messages);
    // 4 个原子组：event1 | (assistant[c1,c2] + tool[c1] + tool[c2] + meter1) | event2 | (assistant[c3] + tool[c3] + meter2)
    expect(groups).toHaveLength(4);
    expect(groups[1]?.toolCallIds).toEqual(["c1", "c2"]);
    expect(groups[3]?.toolCallIds).toEqual(["c3"]);

    for (let overlap = 0; overlap <= 4; overlap += 1) {
      const sliced = sliceAtomicLlmMessageGroups(messages, overlap);
      expect(validateAtomicToolGroupIntegrity(sliced.evictedMessages).valid).toBe(true);
      expect(validateAtomicToolGroupIntegrity(sliced.keptMessages).valid).toBe(true);
    }
  });

  it("FreehandExecutiveLoop 触发 Epoch 翻页时透出完整变体 A 热前缀，并在确认后原子重建新 Epoch 静态头与 overlap", async () => {
    const epochController = new EpochFlipController({
      config: {
        epochFlipTurns: 3,
        epochFlipTokens: 100_000,
        epochHardCeilingTokens: 200_000,
        epochOverlapTurns: 1,
        epochCostHorizonTurns: 16,
        cacheWriteReadRatio: 2,
      },
    });

    const capturedPrefixes: ExecutiveForkStablePrefix[] = [];
    let canvasText = "## 初始画布\n- 无";

    let turnCounter = 0;
    const llm = new FakeLlmClient({
      onStreamCompletion: () => {
        turnCounter += 1;
        return {
          reasoningContent: `第 ${turnCounter} 轮思考`,
          toolCalls: [
            {
              id: `tc_${turnCounter}`,
              name: "bash",
              arguments: {
                command: `chorus speak --intent "回复第${turnCounter}轮" --facts "事实${turnCounter}" --yield`,
              },
            },
          ],
          usage: { inputTokens: 1200, outputTokens: 50, cachedPromptTokens: 1000 },
        };
      },
    });

    const loop = new FreehandExecutiveLoop({
      llmClient: llm,
      epochController,
      config: { disableReasoning: false },
      memoryBridge: {
        search: async () => ({ mode: "literal_fallback", nodes: [] }),
        readChapter: async () => null,
        getEpochHeaderContext: async () => ({
          workingCanvas: {
            canvasVersion: capturedPrefixes.length + 1,
            sha256Hash: "abc",
            contentMarkdown: canvasText,
            charCount: canvasText.length,
            hardLimitChars: 8000,
            referencedNodeIds: [],
            updatedAt: "2026-12-22T00:00:00.000Z",
          },
          archivedChapters:
            capturedPrefixes.length > 0
              ? [
                  {
                    chapterIndex: 1,
                    summary: "Epoch 0 总结：记录用户咖啡偏好与行程。",
                    archivedMarkdown: "## Ch.1\n- 耶加雪菲",
                    sourceSnapshotVersion: 1,
                    createdSeq: 3,
                    createdAt: "2026-12-22T00:00:00.000Z",
                  },
                ]
              : [],
        }),
      },
      talkerBridge: {
        speak: async (d) => ({ spokenText: `说出：${d.intent}`, wasInterrupted: false }),
      },
      onEpochConsolidate: async (input) => {
        capturedPrefixes.push(input.stablePrefix);
        // 模拟 Fork 整理成功写入了新版画布
        canvasText = "## 活跃画布 v2\n- 已封存 Ch.1，当前聚焦新话题";
        return true;
      },
    });

    try {
      for (let i = 1; i <= 3; i += 1) {
        loop.enqueueEvent("s-flip", {
          type: "USER_SPOKE",
          turnId: `turn-${i}`,
          text: `第 ${i} 轮消息 ${"详情".repeat(30)}`,
        });
        await loop.waitForIdle("s-flip");
      }

      // 第 3 轮满足翻页门控，触发 1 次变体 A Fork 整理
      expect(capturedPrefixes).toHaveLength(1);
      const prefix = capturedPrefixes[0]!;
      expect(prefix.disableReasoning).toBe(false);
      expect(prefix.tools).toEqual([BASH_TOOL]);
      expect(prefix.promptCacheKey).toBeTruthy();
      expect(prefix.sessionId).toBe(prefix.promptCacheKey);
      expect(validateAtomicToolGroupIntegrity(prefix.messages).valid).toBe(true);

      // 翻页重建后：Epoch 递增为 1，静态头包含新版画布、Ch.1 目录与 chorus-mem 提示，且工具对完整闭合
      const store = loop.getTranscriptStore("s-flip");
      expect(store.epochIndex).toBe(1);
      const headerContent = store.items[0]?.message.content ?? "";
      expect(headerContent).toContain("[EPOCH #1 STATIC CONTEXT HEADER");
      expect(headerContent).toContain("活跃画布 v2");
      expect(headerContent).toContain("Ch.1");
      expect(headerContent).toContain("chorus-mem chapter");
      expect(validateAtomicToolGroupIntegrity(store.toLlmMessages()).valid).toBe(true);
    } finally {
      await loop.dispose();
    }
  });
});
