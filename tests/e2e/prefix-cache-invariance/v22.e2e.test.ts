/**
 * V2.2b 变体 A 热缓存 Fork 整理与前台 Epoch 原子工具组翻页 E2E 契约。
 */
import type { EffectScope } from "@chorus-bot/contracts";
import { BASH_TOOL, validateAtomicToolGroupIntegrity } from "@chorus-bot/kernel";
import { afterEach, describe, expect, it } from "vitest";
import { makeExecutivePrefixHarness, queryRowCount } from "./helpers.js";

describe("V2.2b: 变体 A Cache-Safe Fork 与 Epoch 原子工具组翻页字节级契约", () => {
  const scopes: EffectScope[] = [];

  afterEach(async () => {
    for (const scope of scopes.splice(0)) {
      await scope.dispose("v22-test-cleanup");
    }
  });

  const createHarness = makeExecutivePrefixHarness(scopes);

  it("契约 1：Fork 100% 逐字节复刻主循环热前缀（含 tools=[BASH_TOOL]、disableReasoning=false、缓存头，严禁 tool_choice=none）并原子重建 Epoch", async () => {
    const FORK_SENTINEL = "FORK_INTERNAL_JSON_MUST_NEVER_LEAK_INTO_CHAT";
    const h = await createHarness({
      sessionId: "v22-variant-a-ok",
      priorityRule: "永久硬约束：绝不推荐含花生的食谱",
      disableReasoning: false,
      epochConfig: {
        epochFlipTurns: 3,
        epochFlipTokens: 100_000,
        epochHardCeilingTokens: 200_000,
        epochOverlapTurns: 1,
        epochCostHorizonTurns: 16,
        cacheWriteReadRatio: 2,
      },
      onStreamChat: (req) => {
        const last = req.messages.at(-1)?.content ?? "";
        if (last.includes("[INTERNAL MEMORY CONSOLIDATION — CACHE-SAFE FORK]")) {
          return [
            JSON.stringify({
              canvasEdits: [
                { op: "append", newText: `## Epoch 0 总结\n- 偏好手冲耶加雪菲 (${FORK_SENTINEL})` },
              ],
              referencedNodeIdsToAdd: [],
              archiveNodes: [],
              annotateNodes: [],
            }),
          ];
        }
        return ["好的，记下了！"];
      },
    });

    await h.sendTurn("t1", "我喜欢喝浅烘手冲耶加雪菲咖啡");
    await h.sendTurn("t2", "下个月准备去四姑娘山长坪沟露营");
    await h.sendTurn("t3", "帮我记住我平时早上七点起床");

    expect(h.capturedForkPayloads).toHaveLength(1);
    const forkPayload = h.capturedForkPayloads[0]!;
    const lastExecPayloadBeforeFlip = h.capturedExecutivePayloads[2]!;

    // 1. 变体 A 铁律校验：tools=[BASH_TOOL] 字节一致、严禁 tool_choice="none"、严禁切换 disableReasoning
    expect(forkPayload.profile).toBe(lastExecPayloadBeforeFlip.profile);
    expect(JSON.stringify(forkPayload.tools)).toBe(JSON.stringify(lastExecPayloadBeforeFlip.tools));
    expect(forkPayload.tools).toHaveLength(1);
    expect(forkPayload.tools[0]?.["function"]).toMatchObject({ name: BASH_TOOL.name });
    expect(forkPayload.toolChoice).toBe("auto");
    expect(forkPayload.bodyJson).not.toContain('"tool_choice":"none"');
    expect(forkPayload.disableReasoning).toBe(false);
    expect(forkPayload.bodyJson).not.toContain('"reasoning_effort":"none"');
    expect(forkPayload.bodyJson).not.toContain("response_format");

    // 2. 会话缓存路由头一致
    expect(forkPayload.headers?.["prompt_cache_key"]).toBe(
      lastExecPayloadBeforeFlip.headers?.["prompt_cache_key"],
    );
    expect(forkPayload.headers?.["session_id"]).toBe(
      lastExecPayloadBeforeFlip.headers?.["session_id"],
    );

    // 3. 主循环第 3 步全部输入消息 100% 成为 Fork 请求的逐字节前缀
    expect(JSON.stringify(forkPayload.messages.slice(0, lastExecPayloadBeforeFlip.messages.length))).toBe(
      JSON.stringify(lastExecPayloadBeforeFlip.messages),
    );

    // 4. Epoch 翻页已提交且新 Epoch 头部包含新画布，同时原子工具对 100% 完整无孤立项
    const store = h.loop.getTranscriptStore("v22-variant-a-ok");
    expect(store.epochIndex).toBe(1);
    expect(store.items[0]?.message.content).toContain("手冲耶加雪菲");
    expect(validateAtomicToolGroupIntegrity(store.toLlmMessages()).valid).toBe(true);
    expect(queryRowCount(h.db, "working_canvas_snapshots")).toBe(1);

    // 5. Fork 内部 JSON 哨兵绝不泄露到对外聊天 BOT_SPOKE 事件
    const spoken = (await h.eventLog.replay("v22-variant-a-ok"))
      .filter((e) => e.type === "BOT_SPOKE")
      .map((e) => e.actualSpokenText)
      .join("\n");
    expect(spoken).not.toContain(FORK_SENTINEL);
  });

  it("契约 2：Fork 整理失败时 Fail-Closed 回滚——Epoch 不翻页、原 transcript 零裁切、SQLite 零脏写", async () => {
    const h = await createHarness({
      sessionId: "v22-fail-closed",
      epochConfig: {
        epochFlipTurns: 3,
        epochFlipTokens: 100_000,
        epochHardCeilingTokens: 200_000,
        epochOverlapTurns: 1,
        epochCostHorizonTurns: 16,
        cacheWriteReadRatio: 2,
      },
      onStreamChat: (req) => {
        const last = req.messages.at(-1)?.content ?? "";
        if (last.includes("[INTERNAL MEMORY CONSOLIDATION — CACHE-SAFE FORK]")) {
          return ["NOT VALID JSON AT ALL"];
        }
        return ["收到。"];
      },
    });

    await h.sendTurn("t1", "第一句");
    await h.sendTurn("t2", "第二句");
    await h.sendTurn("t3", "第三句");

    expect(h.capturedForkPayloads).toHaveLength(1);
    expect(h.loop.getTranscriptStore("v22-fail-closed").epochIndex).toBe(0);
    expect(h.epochController.getSessionSnapshot("v22-fail-closed").failedFlipCount).toBe(1);
    expect(queryRowCount(h.db, "working_canvas_snapshots")).toBe(0);
  });
});
