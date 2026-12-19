import { describe, expect, it } from "vitest";
import { FakeLlmClient, type RawRequestPayloadEvent } from "@chorus-bot/llm";
import {
  CacheSafeForkConsolidator,
  DEFAULT_EPOCH_FORK_MAX_RETRIES,
  estimateCanvasTokens,
  extractTrailingJsonWithSchema,
  MemoryColdStore,
  MemoryDatabase,
  MemorySidecar,
  PlannerOutputDecodeSchema,
  WorkingCanvasManager,
} from "../index.js";

function queryCount(db: MemoryDatabase, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as
    | { cnt?: number }
    | undefined;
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
        inputSchema: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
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
        prioritySystemContext:
          "# Priority 最高优先硬约束（用户/系统显式钉选，严禁违背）\n1. [USER_EXPLICIT] 不吃花生",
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
      expect(wire.messages[0]).toEqual({
        role: "system",
        content: stablePrefix.cacheableSystemPrefix,
      });
      expect(wire.messages[1]).toEqual({
        role: "system",
        content: stablePrefix.prioritySystemContext,
      });
      expect(wire.messages[2]).toEqual({ role: "user", content: "我喜欢喝浅烘耶加雪菲" });
      expect(wire.messages[3]).toEqual({
        role: "assistant",
        content: "收到，记下你的咖啡偏好了。",
      });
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
            canvasEdits: [
              {
                op: "seal_and_fork",
                chapterSummary: "Ch.1 涵盖早期旅行与露营准备",
                carryOverMarkdown: "这是一个明显超过起步上限的搬家式续写草稿。".repeat(8),
              },
            ],
            referencedNodeIdsToAdd: [],
            archiveNodes: [],
            annotateNodes: [],
          });
        }
        // 第 2 次轻装精简重试收敛至起步上限以内
        return JSON.stringify({
          canvasEdits: [
            {
              op: "seal_and_fork",
              chapterSummary: "Ch.1 涵盖早期旅行与露营准备",
              carryOverMarkdown: "## 当前待办\n- 确认周五出发时间",
            },
          ],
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
      onStreamChat: (req) =>
        (async function* () {
          yield '{"canvasEdits":[';
          controller.abort(new Error("Simulated abort during fork"));
          req.signal?.throwIfAborted();
          yield "]}";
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

  it("V2.2a：Epoch 翻页首轮与第 1 次重试严守 1000 起步线且反馈含 Epoch 已完结可归入 chapterSummary，第 2 次末次重试落入 (1000, 1200] 时零回滚落盘", async () => {
    const db = new MemoryDatabase(":memory:");
    const capturedUserFeedbacks: string[] = [];
    let callIdx = 0;

    // 构造精确估算 Token 数的 ASCII 文本（4 ASCII 字符 = 1 估算 Token）：
    const makeAsciiTokens = (tokens: number, label: string): string => {
      const prefix = `## ${label}\n`;
      const targetChars = tokens * 4;
      return `${prefix}${"a".repeat(Math.max(0, targetChars - prefix.length))}`;
    };

    const draft1300 = makeAsciiTokens(1300, "draft-1300");
    const draft1150 = makeAsciiTokens(1150, "draft-1150");
    const draft1120 = makeAsciiTokens(1120, "draft-1120");
    expect(estimateCanvasTokens(draft1300)).toBe(1300);
    expect(estimateCanvasTokens(draft1150)).toBe(1150);
    expect(estimateCanvasTokens(draft1120)).toBe(1120);

    const llm = new FakeLlmClient({
      onStreamChat: (req) => {
        callIdx += 1;
        const lastMsg = req.messages.at(-1)?.content ?? "";
        capturedUserFeedbacks.push(lastMsg);
        if (callIdx === 1) {
          // 首轮主动翻页：1300 > 1000，被拦截并触发第 1 次轻装重试
          return JSON.stringify({
            canvasEdits: [
              {
                op: "seal_and_fork",
                chapterSummary: "Ch.1 Epoch 1 进展总结",
                carryOverMarkdown: draft1300,
              },
            ],
            referencedNodeIdsToAdd: [],
            archiveNodes: [],
            annotateNodes: [],
          });
        }
        if (callIdx === 2) {
          // 第 1 次轻装重试：1150 仍 > 1000，严守 1000 线不放行，触发第 2 次（末次）轻装重试
          return JSON.stringify({
            canvasEdits: [
              {
                op: "seal_and_fork",
                chapterSummary: "Ch.1 Epoch 1 进展总结",
                carryOverMarkdown: draft1150,
              },
            ],
          });
        }
        // 第 2 次（末次）轻装重试：1120 落在 (1000, 1200] 兜底起步区间内，允许成功落盘零回滚
        return JSON.stringify({
          canvasEdits: [
            {
              op: "seal_and_fork",
              chapterSummary: "Ch.1 Epoch 1 进展总结（完整吸收本段 Epoch 进展）",
              carryOverMarkdown: draft1120,
            },
          ],
        });
      },
    });

    try {
      // 使用默认生产水位：target=900, soft=1200, hard=2000, forkCarryOverMax=1000
      const canvasManager = new WorkingCanvasManager(db);
      const coldStore = new MemoryColdStore(db);
      canvasManager.applyEdits({
        sessionId: "fork-epoch-fallback-ok",
        edits: [{ op: "append", newText: "## 旧活跃页\n- 早期五轮对话核心事实" }],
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
        sessionId: "fork-epoch-fallback-ok",
        stablePrefix: {
          cacheableSystemPrefix: "STATIC_PERSONA",
          messages: [{ role: "user", content: "结束这一整段 Epoch 讨论" }],
        },
        triggerSeq: 2,
      });

      expect(DEFAULT_EPOCH_FORK_MAX_RETRIES).toBe(2);
      expect(callIdx).toBe(3);
      expect(res.ok).toBe(true);
      expect(res.canvasOutcome).toBe("applied");
      expect(res.canvasForked).toBe(true);
      expect(res.chapterCount).toBe(1);
      expect(res.safetyValveForkTriggered).toBe(1);
      expect(res.safetyValveForkRescued).toBe(1);
      expect(res.receipt).toContain("epoch fallback <= 1200");
      expect(queryCount(db, "working_canvas_chapters")).toBe(1);
      expect(queryCount(db, "memory_nodes")).toBe(0);

      // 校验首轮指令与轻装重试反馈均包含“整段 Epoch 已完结、原文已在冷库、进展可吸收进 chapterSummary”的客观说明，
      // 且包含 V2.2b 完整连续时间跨度边界（上一章终点或 Ch.1 时当前活跃页最早日期）与 chapterSummary Token 预算说明
      expect(capturedUserFeedbacks[0]).toContain("epoch shown above has formally ended");
      expect(capturedUserFeedbacks[0]).toContain("chapterSummary");
      expect(capturedUserFeedbacks[0]).toContain(
        "complete continuous time span from the end of the latest entry in `archivedChapters`",
      );
      expect(capturedUserFeedbacks[0]).toContain(
        "earliest date/conversation recorded on the current Active Working Canvas",
      );
      expect(capturedUserFeedbacks[0]).toContain("recommended <= 110 tokens");
      expect(capturedUserFeedbacks[0]).toContain(
        "do NOT need to invoke `seal_and_fork` on every epoch",
      );
      expect(capturedUserFeedbacks[1]).toContain("attempt 1/2");
      expect(capturedUserFeedbacks[1]).toContain("formally ended");
      expect(capturedUserFeedbacks[1]).toContain("absorbed into `chapterSummary`");
      expect(capturedUserFeedbacks[1]).toContain(
        "complete continuous time span from the end of the latest entry in `archivedChapters`",
      );
      expect(capturedUserFeedbacks[1]).toContain(
        "earliest date/conversation recorded on the current Active Working Canvas",
      );
      expect(capturedUserFeedbacks[1]).toContain("recommended <= 110 tokens");
      expect(capturedUserFeedbacks[1]).toContain("over_by: 300 tokens");
      expect(capturedUserFeedbacks[2]).toContain("attempt 2/2");
      expect(capturedUserFeedbacks[2]).toContain("over_by: 150 tokens");
      expect(capturedUserFeedbacks[2]).toContain("draft-1150");
    } finally {
      db.close();
    }
  });

  it("V2.2a：第 2 次末次轻装重试仍超 1200（或超 2000 硬墙）时严格 Fail-Closed 回滚且 SQLite 零脏写", async () => {
    const makeAsciiTokens = (tokens: number, label: string): string => {
      const prefix = `## ${label}\n`;
      const targetChars = tokens * 4;
      return `${prefix}${"b".repeat(Math.max(0, targetChars - prefix.length))}`;
    };

    for (const finalTokens of [1250, 2100]) {
      const db = new MemoryDatabase(":memory:");
      let callIdx = 0;
      const warnings: string[] = [];

      const llm = new FakeLlmClient({
        onStreamChat: () => {
          callIdx += 1;
          const draft =
            callIdx < 3
              ? makeAsciiTokens(1400, `draft-${callIdx}`)
              : makeAsciiTokens(finalTokens, `draft-final-${finalTokens}`);
          return JSON.stringify({
            canvasEdits: [
              {
                op: "seal_and_fork",
                chapterSummary: "Ch.1 章节摘要",
                carryOverMarkdown: draft,
              },
            ],
            referencedNodeIdsToAdd: [],
            archiveNodes: [],
            annotateNodes: [],
          });
        },
      });

      try {
        const canvasManager = new WorkingCanvasManager(db);
        const coldStore = new MemoryColdStore(db);
        canvasManager.applyEdits({
          sessionId: `fork-rollback-${finalTokens}`,
          edits: [{ op: "append", newText: "## 初始画布\n- 保留原样" }],
          triggerReason: "seed",
          triggerSeq: 1,
        });

        const snapshotsBefore = queryCount(db, "working_canvas_snapshots");
        const chaptersBefore = queryCount(db, "working_canvas_chapters");

        const consolidator = new CacheSafeForkConsolidator({
          llmClient: llm,
          canvasManager,
          coldStore,
          database: db,
          onCanvasWarning: (w) => warnings.push(w),
        });

        const res = await consolidator.consolidate({
          sessionId: `fork-rollback-${finalTokens}`,
          stablePrefix: {
            cacheableSystemPrefix: "STATIC_PERSONA",
            messages: [{ role: "user", content: "推进大跨度讨论" }],
          },
          triggerSeq: 2,
        });

        expect(callIdx).toBe(3);
        expect(res.ok).toBe(false);
        expect(res.canvasOutcome).toBe("hardLimitRollback");
        expect(res.canvasUpdated).toBe(false);
        expect(res.canvasForked).toBe(false);
        expect(res.chapterCount).toBe(0);
        expect(res.safetyValveForkTriggered).toBe(1);
        expect(res.safetyValveForkRescued).toBe(0);
        expect(warnings.length).toBeGreaterThanOrEqual(1);
        // 严格 Fail-Closed：SQLite 快照与章节表零脏写
        expect(queryCount(db, "working_canvas_snapshots")).toBe(snapshotsBefore);
        expect(queryCount(db, "working_canvas_chapters")).toBe(chaptersBefore);
      } finally {
        db.close();
      }
    }
  });

  it("V2.2a 回归护栏：sidecar_async 单 Session 模式依然严格守住 1000 起步线，不放宽到 1200", async () => {
    const db = new MemoryDatabase(":memory:");
    const makeAsciiTokens = (tokens: number, label: string): string => {
      const prefix = `## ${label}\n`;
      const targetChars = tokens * 4;
      return `${prefix}${"c".repeat(Math.max(0, targetChars - prefix.length))}`;
    };
    const draft1120 = makeAsciiTokens(1120, "single-session-1120");
    expect(estimateCanvasTokens(draft1120)).toBe(1120);

    let structuredCalls = 0;
    const llm = new FakeLlmClient({
      onStructured: () => {
        structuredCalls += 1;
        return {
          canvasEdits: [
            {
              op: "seal_and_fork",
              chapterSummary: "Ch.1 单 Session 摘要",
              carryOverMarkdown: draft1120,
            },
          ],
          referencedNodeIdsToAdd: [],
          archiveNodes: [],
          annotateNodes: [],
        };
      },
    });

    try {
      const sidecar = new MemorySidecar({
        database: db.raw,
        llmClient: llm,
      });
      // 先种子写入一页活跃画布
      sidecar.canvasManager.applyEdits({
        sessionId: "single-session-strict-1000",
        edits: [{ op: "append", newText: "## 旧活跃页\n- 单 Session 原有内容" }],
        triggerReason: "seed",
        triggerSeq: 1,
      });
      const snapshotsBefore = queryCount(db, "working_canvas_snapshots");

      const patch = await sidecar.onTurnCommitted({
        sessionId: "single-session-strict-1000",
        userText: "继续讨论这个项目",
        actualBotSpokenText: "好的，我们继续。",
      });

      const mem = patch["memory"] as {
        readonly canvasOutcome?: string;
        readonly canvasForked?: boolean;
        readonly chapterCount?: number;
      };
      // 单 Session 模式（1 次初试 + 1 次轻装重试 = 2 次调用）仍严格要求 <= 1000，1120 必须 Fail-Closed 回滚
      expect(structuredCalls).toBe(2);
      expect(mem.canvasOutcome).toBe("hardLimitRollback");
      expect(mem.canvasForked).toBe(false);
      expect(mem.chapterCount).toBe(0);
      expect(queryCount(db, "working_canvas_chapters")).toBe(0);
      expect(queryCount(db, "working_canvas_snapshots")).toBe(snapshotsBefore);
      sidecar.dispose();
    } finally {
      db.close();
    }
  });
});
