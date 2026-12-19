import { describe, expect, it } from "vitest";
import { FakeLlmClient, type RawRequestPayloadEvent } from "@chorus-bot/llm";
import {
  CacheSafeForkConsolidator,
  extractTrailingJsonWithSchema,
  MemoryColdStore,
  MemoryDatabase,
  PlannerOutputDecodeSchema,
  WorkingCanvasManager,
} from "../index.js";

function queryCount(db: MemoryDatabase, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt?: number } | undefined;
  return Number(row?.cnt ?? 0);
}

describe("CacheSafeForkConsolidator (V2.2 同模型热前缀整理)", () => {
  it("Wire 层复用 talker_chat、字节一致 tools 与完整稳定前缀，仅末尾追加 1 条 user 整理指令且不传 response_format", async () => {
    const db = new MemoryDatabase(":memory:");
    const captured: RawRequestPayloadEvent[] = [];
    const tools = [
      {
        name: "recall_memories",
        description: "Recall archived cold-store memories",
        inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      },
    ];

    const llm = new FakeLlmClient({
      onRawRequestPayload: (e) => captured.push(e),
      usageResolver: () => ({
        inputTokens: 2000,
        outputTokens: 120,
        totalTokens: 2120,
        cachedPromptTokens: 1700,
      }),
      onStreamChat: () => [
        '整理完成，输出如下 JSON：\n```json\n{"canvasEdits":[{"type":"append","newText":"## 咖啡偏好\\n- 喜欢浅烘耶加雪菲"}],"referencedNodeIdsToAdd":[],"archiveNodes":[],"annotateNodes":[]}\n```',
      ],
    });

    try {
      const canvasManager = new WorkingCanvasManager(db);
      const coldStore = new MemoryColdStore(db);
      const consolidator = new CacheSafeForkConsolidator({
        llmClient: llm,
        canvasManager,
        coldStore,
        database: db,
      });

      const stablePrefix = {
        cacheableSystemPrefix: "STATIC_PERSONA_V2_2",
        prioritySystemContext: "# Priority 最高优先硬约束（用户/系统显式钉选，严禁违背）\n1. [USER_EXPLICIT] 不吃花生",
        messages: [
          { role: "user" as const, content: "我喜欢喝浅烘耶加雪菲" },
          { role: "assistant" as const, content: "收到，记下你的咖啡偏好了。" },
        ],
        tools,
      };

      const res = await consolidator.consolidate({
        sessionId: "fork-unit-1",
        stablePrefix,
        triggerSeq: 1,
      });

      expect(res.ok).toBe(true);
      expect(res.canvasUpdated).toBe(true);
      expect(res.canvasVersion).toBe(1);
      expect(res.usage.promptTokens).toBe(2000);
      expect(res.usage.cachedPromptTokens).toBe(1700);
      expect(res.usage.cacheHitRate).toBeCloseTo(0.85, 5);

      expect(captured).toHaveLength(1);
      const wire = captured[0]!;
      expect(wire.profile).toBe("talker_chat");
      // 严禁在 bodyJson 中注入 response_format（避免上游隐藏改写系统前缀击穿 KV Cache）
      expect(wire.bodyJson).not.toContain("response_format");
      expect(wire.tools).toEqual([
        {
          type: "function",
          function: {
            name: "recall_memories",
            description: "Recall archived cold-store memories",
            parameters: tools[0]!.inputSchema,
          },
        },
      ]);
      // 前 4 条消息严格对应 persona → priority → user → assistant，第 5 条为末尾追加的 user 整理指令
      expect(wire.messages).toHaveLength(5);
      expect(wire.messages[0]).toEqual({ role: "system", content: stablePrefix.cacheableSystemPrefix });
      expect(wire.messages[1]).toEqual({ role: "system", content: stablePrefix.prioritySystemContext });
      expect(wire.messages[2]).toEqual({ role: "user", content: "我喜欢喝浅烘耶加雪菲" });
      expect(wire.messages[3]).toEqual({ role: "assistant", content: "收到，记下你的咖啡偏好了。" });
      expect(wire.messages[4]?.["role"]).toBe("user");
      expect(String(wire.messages[4]?.["content"] ?? "")).toContain("[meter] active_page:");
    } finally {
      db.close();
    }
  });

  it("复用 V2.1.3a seal_and_fork 轻装精简重试与 working_canvas_chapters 物理隔离", async () => {
    const db = new MemoryDatabase(":memory:");
    let callIdx = 0;

    const llm = new FakeLlmClient({
      onStreamChat: () => {
        callIdx += 1;
        if (callIdx === 1) {
          // 首次主动 seal_and_fork 但 carryOverMarkdown 超过 forkCarryOverMaxTokens（80 tokens）
          return JSON.stringify({
            canvasEdits: [{
              op: "seal_and_fork",
              chapterSummary: "Ch.1 涵盖早期旅行与露营准备",
              carryOverMarkdown: "这是一个明显超过起步上限的搬家式续写草稿。".repeat(8),
            }],
            referencedNodeIdsToAdd: [],
            archiveNodes: [],
            annotateNodes: [],
          });
        }
        // 第 2 次轻装精简重试收敛至起步上限以内
        return JSON.stringify({
          canvasEdits: [{
            op: "seal_and_fork",
            chapterSummary: "Ch.1 涵盖早期旅行与露营准备",
            carryOverMarkdown: "## 当前待办\n- 确认周五出发时间",
          }],
        });
      },
    });

    try {
      const canvasManager = new WorkingCanvasManager(db, {
        limits: {
          targetTokens: 90,
          softLimitTokens: 120,
          hardLimitTokens: 160,
          forkCarryOverMaxTokens: 80,
        },
      });
      const coldStore = new MemoryColdStore(db);
      // 先写入旧页内容
      canvasManager.applyEdits({
        sessionId: "fork-unit-2",
        edits: [{ op: "append", newText: "## 早期背景\n- 计划去川西露营三天并准备雪峰帐篷" }],
        triggerReason: "seed",
        triggerSeq: 1,
      });

      const consolidator = new CacheSafeForkConsolidator({
        llmClient: llm,
        canvasManager,
        coldStore,
        database: db,
      });

      const res = await consolidator.consolidate({
        sessionId: "fork-unit-2",
        stablePrefix: {
          cacheableSystemPrefix: "STATIC_PERSONA",
          messages: [
            { role: "user", content: "周五早上八点出发去露营" },
            { role: "assistant", content: "好的，周五八点见！" },
          ],
        },
        triggerSeq: 2,
      });

      expect(callIdx).toBe(2);
      expect(res.ok).toBe(true);
      expect(res.canvasForked).toBe(true);
      expect(res.safetyValveForkTriggered).toBe(1);
      expect(res.safetyValveForkRescued).toBe(1);
      expect(res.chapterCount).toBe(1);
      expect(queryCount(db, "working_canvas_chapters")).toBe(1);
      // 物理隔离：working_canvas_chapters 绝不写入 memory_nodes
      expect(queryCount(db, "memory_nodes")).toBe(0);
    } finally {
      db.close();
    }
  });

  it("中止信号或异常时执行 Fail-Closed，SQLite 零脏写", async () => {
    const db = new MemoryDatabase(":memory:");
    const controller = new AbortController();
    const errors: unknown[] = [];

    const llm = new FakeLlmClient({
      onStreamChat: (req) => (async function* () {
        yield '{"canvasEdits":[';
        controller.abort(new Error("Simulated abort during fork"));
        req.signal?.throwIfAborted();
        yield "]}" ;
      })(),
    });

    try {
      const canvasManager = new WorkingCanvasManager(db);
      const coldStore = new MemoryColdStore(db);
      canvasManager.applyEdits({
        sessionId: "fork-unit-abort",
        edits: [{ op: "append", newText: "## 既有记录\n- 住在上海" }],
        triggerReason: "seed",
        triggerSeq: 1,
      });

      const snapshotsBefore = queryCount(db, "working_canvas_snapshots");
      const chaptersBefore = queryCount(db, "working_canvas_chapters");
      const nodesBefore = queryCount(db, "memory_nodes");

      const consolidator = new CacheSafeForkConsolidator({
        llmClient: llm,
        canvasManager,
        coldStore,
        database: db,
        signal: controller.signal,
        onExtractionError: (e) => errors.push(e),
      });

      const res = await consolidator.consolidate({
        sessionId: "fork-unit-abort",
        stablePrefix: {
          cacheableSystemPrefix: "STATIC_PERSONA",
          messages: [{ role: "user", content: "我搬去杭州了" }],
        },
        triggerSeq: 2,
      });

      expect(res.ok).toBe(false);
      expect(res.canvasOutcome).toBe("schemaFallback");
      expect(errors.length).toBeGreaterThanOrEqual(1);
      expect(queryCount(db, "working_canvas_snapshots")).toBe(snapshotsBefore);
      expect(queryCount(db, "working_canvas_chapters")).toBe(chaptersBefore);
      expect(queryCount(db, "memory_nodes")).toBe(nodesBefore);
    } finally {
      db.close();
    }
  });

  it("extractTrailingJsonWithSchema 从末尾优先提取合法 JSON 并支持 type->op 归一化", () => {
    const raw = [
      "示例说明：{not valid json}",
      "最终输出：",
      "```json",
      '{"canvasEdits":[{"type":"append","newText":"- 新增要点"}],"referencedNodeIdsToAdd":[],"archiveNodes":[],"annotateNodes":[]}',
      "```",
    ].join("\n");
    const parsed = extractTrailingJsonWithSchema(raw, PlannerOutputDecodeSchema);
    expect(parsed.canvasEdits).toEqual([{ op: "append", newText: "- 新增要点" }]);
  });
});
