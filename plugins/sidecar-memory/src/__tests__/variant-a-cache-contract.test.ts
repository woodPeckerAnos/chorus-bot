/**
 * 变体 A 热缓存 Fork 整理协议契约测试（基于 deepseek-flash 实测铁律）：
 * 1. 整理请求必须原样保留主循环的 `systemPrompt`、`tools: [BASH_TOOL]`、`disableReasoning`
 *    与 `prompt_cache_key` / `session_id` 请求头；
 * 2. 严禁传 `tool_choice: "none"`，严禁把开启思考的主循环改切为 `reasoning_effort: "none"`；
 * 3. 末尾 `forkUserMessage` 明确禁调工具并要求过滤临时 `bash` 噪音，仅沉淀人机对话事实与 `[BOT_SPOKE]` 承诺。
 */
import { FakeLlmClient, type LlmToolDefinition, type RawRequestPayloadEvent } from "@chorus-bot/llm";
import { describe, expect, it } from "vitest";
import {
  CacheSafeForkConsolidator,
  MemoryColdStore,
  MemoryDatabase,
  WorkingCanvasManager,
} from "../index.js";

const BASH_TOOL_SPEC: LlmToolDefinition = {
  name: "bash",
  description: "Run chorus executive command",
  inputSchema: {
    type: "object",
    properties: { command: { type: "string" } },
    required: ["command"],
  },
};

describe("CacheSafeForkConsolidator 变体 A 热缓存契约", () => {
  it("原样保留主循环 profile、tools=[BASH_TOOL]、disableReasoning=false 与缓存路由头，严禁传 tool_choice: none", async () => {
    const db = new MemoryDatabase(":memory:");
    const captured: RawRequestPayloadEvent[] = [];

    const llm = new FakeLlmClient({
      onRawRequestPayload: (e) => captured.push(e),
      usageResolver: () => ({
        inputTokens: 4000,
        outputTokens: 180,
        totalTokens: 4180,
        cachedPromptTokens: 3600,
      }),
      onStreamChat: () => [
        JSON.stringify({
          canvasEdits: [{ op: "append", newText: "## 用户习惯\n- 对花生过敏，喜欢喝浅烘耶加雪菲" }],
          referencedNodeIdsToAdd: [],
          archiveNodes: [
            {
              content: "用户对花生过敏",
              evidenceQuote: "我对花生严重过敏",
            },
          ],
          annotateNodes: [],
        }),
      ],
    });

    try {
      const consolidator = new CacheSafeForkConsolidator({
        llmClient: llm,
        canvasManager: new WorkingCanvasManager(db),
        coldStore: new MemoryColdStore(db),
        database: db,
      });

      const res = await consolidator.consolidate({
        sessionId: "variant-a-session",
        triggerSeq: 10,
        stablePrefix: {
          profile: "slow_planner",
          disableReasoning: false,
          promptCacheKey: "exec-cache-key-001",
          sessionId: "exec-cache-key-001",
          cacheableSystemPrefix: "EXECUTIVE_SYSTEM_PROMPT_V1",
          tools: [BASH_TOOL_SPEC],
          messages: [
            {
              role: "user",
              content: "[EVENT #1 USER_SPOKE] 我对花生严重过敏，早上爱喝手冲耶加雪菲",
            },
            {
              role: "assistant",
              content: "",
              reasoningContent: "记下过敏信息并回应",
              toolCalls: [
                {
                  id: "tc_1",
                  name: "bash",
                  arguments: { command: "chorus speak --intent 确认记住 --yield" },
                },
              ],
            },
            {
              role: "tool",
              toolCallId: "tc_1",
              content: "[BOT_SPOKE] 记牢了，以后饮食建议一定避开花生，手冲耶加雪菲也记下啦。",
            },
            { role: "user", content: "[meter] step 1 | epoch 0 | ctx 1200 tok" },
          ],
        },
      });

      expect(res.ok).toBe(true);
      expect(res.canvasUpdated).toBe(true);
      expect(res.archivedNodeIds).toHaveLength(1);
      expect(res.usage.cacheHitRate).toBeCloseTo(0.9, 4);

      expect(captured).toHaveLength(1);
      const wire = captured[0]!;
      expect(wire.profile).toBe("slow_planner");
      // 变体 A 铁律 1：保留 tools=[BASH_TOOL]，严禁 tool_choice="none"
      expect(wire.tools).toHaveLength(1);
      expect(wire.tools[0]?.["function"]).toMatchObject({ name: "bash" });
      expect(wire.toolChoice).toBe("auto");
      expect(wire.bodyJson).not.toContain('"tool_choice":"none"');
      // 变体 A 铁律 2：严禁关闭思考（不注入 reasoning_effort: "none"）
      expect(wire.disableReasoning).toBe(false);
      expect(wire.bodyJson).not.toContain('"reasoning_effort":"none"');
      // 变体 A 铁律 3：保留会话缓存路由头
      expect(wire.headers?.["prompt_cache_key"]).toBe("exec-cache-key-001");
      expect(wire.headers?.["session_id"]).toBe("exec-cache-key-001");
      // 变体 A 铁律 4：末尾指令显式禁调工具并要求过滤 bash 噪音
      const tailUser = String(wire.messages.at(-1)?.["content"] ?? "");
      expect(tailUser).toContain("MUST NOT invoke or call ANY tool");
      expect(tailUser).toContain("[BOT_SPOKE]");
      expect(tailUser).toContain("Ignore transient shell commands");
    } finally {
      db.close();
    }
  });
});
