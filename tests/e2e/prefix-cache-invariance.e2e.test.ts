/**
 * Prefix-Cache 字节级不变性 E2E 测试入口（A1 异常工况）。
 *
 * 覆盖正常多轮、Step 0 降级、HOLD 降级、Embedding 降级、流式中断与 SQLite 守恒六类
 * 场景。共享 harness 与稳定前缀断言位于 `./prefix-cache-invariance/helpers.ts`；V2.2
 * 的 fork/epoch 翻页契约测试位于 `./prefix-cache-invariance/v22.e2e.test.ts`。
 */
import { afterEach, describe, expect, it } from "vitest";
import type { EffectScope } from "@chorus-bot/contracts";
import { FakeLlmClient } from "@chorus-bot/llm";
import { MemoryDatabase, MemorySidecar } from "@chorus-bot/plugin-memory";
import { MockChannelGateway } from "@chorus-bot/speech/testing";
import { waitUntil } from "./helpers/harness.js";
import {
  assertPrefixStable,
  makeContractHarness,
  queryRowCount,
} from "./prefix-cache-invariance/helpers.js";

describe("A1: 全异常工况下的字节级 Prefix-Cache 不变性契约", () => {
  const scopes: EffectScope[] = [];

  afterEach(async () => {
    for (const scope of scopes.splice(0)) {
      await scope.dispose("test-cleanup");
    }
  });

  const createContractHarness = makeContractHarness(scopes);

  it("工况 1：正常多轮连续对话（含画布变更与未变更 sha256 去重）前缀 100% 字节稳定", async () => {
    const sessionId = "pc-case-1";
    const priorityRule = "永久硬约束：不推荐含花生的食物";
    let sidecarCalls = 0;

    const h = await createContractHarness({
      sessionId,
      priorityRule,
      onStructured: (req) => {
        if (req.schemaName === "step0_decision") {
          return { posture: "DIRECT", intentNature: "CHAT_OR_VENT" };
        }
        sidecarCalls += 1;
        if (sidecarCalls === 1) {
          // 第 1 轮：写入画布 v1
          return {
            canvasEdits: [{ op: "append", newText: "## 日常偏好\n- 喜欢手冲耶加雪菲" }],
            referencedNodeIdsToAdd: [],
            archiveNodes: [],
            annotateNodes: [],
          };
        }
        if (sidecarCalls === 2) {
          // 第 2 轮：执行无净变化的替换（sha256 相同），不应产生新快照版本
          return {
            canvasEdits: [
              { op: "replace", oldText: "喜欢手冲耶加雪菲", newText: "喜欢手冲耶加雪菲" },
            ],
            referencedNodeIdsToAdd: [],
            archiveNodes: [],
            annotateNodes: [],
          };
        }
        // 第 3 轮：画布发生真实变更 -> v2
        return {
          canvasEdits: [{ op: "append", newText: "- 周末爱去爬山" }],
          referencedNodeIdsToAdd: [],
          archiveNodes: [],
          annotateNodes: [],
        };
      },
      onStreamChat: (req) => {
        const last = req.messages.at(-1)?.content ?? "";
        return [`收到：${last.slice(0, 12)}`];
      },
    });

    await h.kernel.handleUserInput({
      sessionId,
      turnId: "t1",
      userText: "我平时非常喜欢喝手冲耶加雪菲咖啡",
      modality: "text",
    });
    await waitUntil(
      () => (h.sidecar.canvasManager.getCurrentSnapshot(sessionId)?.canvasVersion ?? 0) === 1,
    );
    const canvasAfterT1 = JSON.stringify((await h.mindStates.get(sessionId)).workingCanvas);
    const snapshotRowsAfterT1 = queryRowCount(h.db, "working_canvas_snapshots");
    expect(snapshotRowsAfterT1).toBe(1);

    await h.kernel.handleUserInput({
      sessionId,
      turnId: "t2",
      userText: "今天又冲了一杯耶加雪菲，香气真好",
      modality: "text",
    });
    await waitUntil(() => sidecarCalls >= 2);
    // 等 MindState 刷新
    await waitUntil(async () => (await h.botSpokenTexts()).length >= 2);
    // sha256 未变化：不产生冗余快照版本，且 MindState.workingCanvas 保持字节一致
    expect(queryRowCount(h.db, "working_canvas_snapshots")).toBe(1);
    expect(h.sidecar.canvasManager.getCurrentSnapshot(sessionId)?.canvasVersion).toBe(1);
    expect(JSON.stringify((await h.mindStates.get(sessionId)).workingCanvas)).toBe(canvasAfterT1);

    await h.kernel.handleUserInput({
      sessionId,
      turnId: "t3",
      userText: "顺便说下我周末特别爱去郊外爬山",
      modality: "text",
    });
    await waitUntil(
      () => (h.sidecar.canvasManager.getCurrentSnapshot(sessionId)?.canvasVersion ?? 0) === 2,
    );
    await waitUntil(async () => (await h.botSpokenTexts()).length >= 3);
    expect(queryRowCount(h.db, "working_canvas_snapshots")).toBe(2);

    assertPrefixStable(h.capturedTalkerPayloads, {
      expectedPersonaPrefix: h.persona,
      expectedPriorityRule: priorityRule,
    });
    expect(h.errors).toEqual([]);
  });

  it("工况 2：Step 0 结构化输出解析失败安全降级（step0FallbackUsed = true）不破坏前缀稳定性", async () => {
    const sessionId = "pc-case-2";
    const priorityRule = "永久硬约束：输出简明扼要";
    let step0FallbackCount = 0;
    let step0Calls = 0;

    const h = await createContractHarness({
      sessionId,
      priorityRule,
      onStep0Fallback: () => {
        step0FallbackCount += 1;
      },
      onStructured: (req) => {
        if (req.schemaName === "step0_decision") {
          step0Calls += 1;
          if (step0Calls === 2) {
            // 故意返回非法 schema 结构，触发 Zod 解析失败 -> step0FallbackUsed = true
            return { posture: "INVALID_POSTURE_VALUE" };
          }
          return { posture: "DIRECT", intentNature: "CHAT_OR_VENT" };
        }
        return { canvasEdits: [], referencedNodeIdsToAdd: [], archiveNodes: [], annotateNodes: [] };
      },
      onStreamChat: (req) => [`回复(${req.messages.length})`],
    });

    await h.kernel.handleUserInput({
      sessionId,
      turnId: "t1",
      userText: "第一轮正常聊一下天气情况",
      modality: "text",
    });
    await waitUntil(async () => (await h.botSpokenTexts()).length >= 1);

    await h.kernel.handleUserInput({
      sessionId,
      turnId: "t2",
      userText: "第二轮故意触发 Step 0 解析异常降级",
      modality: "text",
    });
    await waitUntil(async () => (await h.botSpokenTexts()).length >= 2);
    expect(step0FallbackCount).toBe(1);

    await h.kernel.handleUserInput({
      sessionId,
      turnId: "t3",
      userText: "第三轮恢复正常，继续验证前缀稳定",
      modality: "text",
    });
    await waitUntil(async () => (await h.botSpokenTexts()).length >= 3);

    assertPrefixStable(h.capturedTalkerPayloads, {
      expectedPersonaPrefix: h.persona,
      expectedPriorityRule: priorityRule,
    });
    expect(h.errors).toEqual([]);
  });

  it("工况 3：memory_recall 触发 HOLD -> BRIDGE 超时降级与后续补发 DIRECT 前缀 100% 稳定", async () => {
    const sessionId = "pc-case-3";
    const priorityRule = "永久硬约束：不捏造外部事实";
    let delayMs = 0;
    let step0Turn = 0;

    const h = await createContractHarness({
      sessionId,
      priorityRule,
      recallDelayMs: () => delayMs,
      onStructured: (req) => {
        if (req.schemaName === "step0_decision") {
          step0Turn += 1;
          if (step0Turn === 2) {
            return {
              posture: "HOLD",
              intentNature: "IMPLICIT_FACT_GAP",
              holdTimeoutMs: 60,
              actionsToSpawn: [
                {
                  actionId: "recall-slow-bridge",
                  capId: "memory_recall",
                  intent: "回忆用户的咖啡偏好",
                  triggerEvidence: "我平时喝什么咖啡",
                },
              ],
            };
          }
          return { posture: "DIRECT", intentNature: "CHAT_OR_VENT" };
        }
        return { canvasEdits: [], referencedNodeIdsToAdd: [], archiveNodes: [], annotateNodes: [] };
      },
      onToolPlan: () => ({
        toolCalls: [{ id: "tc-1", name: "recall_memories", arguments: { query: "拿铁" } }],
      }),
      onStreamChat: (req) => {
        const dyn = req.dynamicSystemContext ?? "";
        if (dyn.includes("posture=BRIDGE")) return ["稍等，我帮你翻一下之前的记录。"];
        if (dyn.includes("燕麦拿铁")) return ["查到了，你平时偏好燕麦拿铁。"];
        return ["好的，没问题。"];
      },
    });

    await h.sidecar.coldStore.archiveNode({
      sessionId,
      content: "用户平时喜欢喝无糖燕麦拿铁",
      evidenceQuote: "无糖燕麦拿铁",
      ownUtterance: "我平时喜欢喝无糖燕麦拿铁",
      turnId: "seed",
      createdSeq: 1,
    });

    await h.kernel.handleUserInput({
      sessionId,
      turnId: "t1",
      userText: "我们先打个招呼开始对话吧",
      modality: "text",
    });
    await waitUntil(async () => (await h.botSpokenTexts()).length >= 1);

    delayMs = 150;
    await h.kernel.handleUserInput({
      sessionId,
      turnId: "t2",
      userText: "我平时喝什么咖啡来着？",
      modality: "text",
    });
    await waitUntil(async () => (await h.botSpokenTexts()).some((t) => t.includes("翻一下")));
    await waitUntil(async () => (await h.botSpokenTexts()).some((t) => t.includes("燕麦拿铁")));
    delayMs = 0;

    // 应至少捕获 3 次 Talker 请求：t1 DIRECT -> t2 BRIDGE -> t2 补发 DIRECT
    expect(h.capturedTalkerPayloads.length).toBeGreaterThanOrEqual(3);
    assertPrefixStable(h.capturedTalkerPayloads, {
      expectedPersonaPrefix: h.persona,
      expectedPriorityRule: priorityRule,
    });
    expect(h.errors).toEqual([]);
  });

  it("工况 4：memory_recall 在线 Embedding 抛错自动降级 literal_fallback，前缀与主流程零受损", async () => {
    const sessionId = "pc-case-4";
    const priorityRule = "永久硬约束：保持简洁";
    const embedErrors: unknown[] = [];
    const recalledModes: string[] = [];
    let step0Turn = 0;

    const h = await createContractHarness({
      sessionId,
      priorityRule,
      onEmbeddingError: (err) => embedErrors.push(err),
      onRecalled: (mode) => recalledModes.push(mode),
      onEmbed: () => {
        throw new Error("Simulated upstream embedding 503 outage");
      },
      onStructured: (req) => {
        if (req.schemaName === "step0_decision") {
          step0Turn += 1;
          if (step0Turn === 2) {
            return {
              posture: "HOLD",
              intentNature: "IMPLICIT_FACT_GAP",
              holdTimeoutMs: 1200,
              actionsToSpawn: [
                {
                  actionId: "recall-embed-fallback",
                  capId: "memory_recall",
                  intent: "回忆用户的露营装备",
                  triggerEvidence: "我那顶帐篷是什么牌子",
                },
              ],
            };
          }
          return { posture: "DIRECT", intentNature: "CHAT_OR_VENT" };
        }
        return { canvasEdits: [], referencedNodeIdsToAdd: [], archiveNodes: [], annotateNodes: [] };
      },
      onToolPlan: () => ({
        toolCalls: [{ id: "tc-embed-1", name: "recall_memories", arguments: { query: "帐篷" } }],
      }),
      onStreamChat: (req) => {
        if (req.dynamicSystemContext?.includes("雪峰")) return ["你那顶帐篷是雪峰的。"];
        return ["了解，我们继续。"];
      },
    });

    await h.sidecar.coldStore.archiveNode({
      sessionId,
      content: "用户买了一顶雪峰的双人露营帐篷",
      evidenceQuote: "雪峰的双人露营帐篷",
      ownUtterance: "我买了雪峰的双人露营帐篷",
      turnId: "seed",
      createdSeq: 1,
    });

    await h.kernel.handleUserInput({
      sessionId,
      turnId: "t1",
      userText: "周末打算去郊外露营放松一下",
      modality: "text",
    });
    await waitUntil(async () => (await h.botSpokenTexts()).length >= 1);

    await h.kernel.handleUserInput({
      sessionId,
      turnId: "t2",
      userText: "我那顶帐篷是什么牌子来着？",
      modality: "text",
    });
    await waitUntil(async () => (await h.botSpokenTexts()).some((t) => t.includes("雪峰")));

    expect(embedErrors.length).toBeGreaterThanOrEqual(1);
    expect(recalledModes).toEqual(["literal_fallback"]);
    assertPrefixStable(h.capturedTalkerPayloads, {
      expectedPersonaPrefix: h.persona,
      expectedPriorityRule: priorityRule,
    });
    expect(h.errors).toEqual([]);
  });

  it("工况 5：Talker 流式吐字中途被 AbortSignal 强行打断，仅截断文本落账且后续前缀无幽灵草稿泄漏", async () => {
    const sessionId = "pc-case-5";
    const priorityRule = "永久硬约束：绝不虚构未说出内容";
    const GHOST_DRAFT_TOKEN = "GHOST_UNSPOKEN_DRAFT_SHOULD_NEVER_APPEAR";

    const gateway = new MockChannelGateway({
      modality: "voice",
      idlePushThresholdMs: 15_000,
      // 模拟语音打断时仅前 12 字真正播出
      actualText: (_id, pushed, interrupted) => (interrupted ? pushed.slice(0, 12) : pushed),
    });

    let streamTurn = 0;
    const h = await createContractHarness({
      sessionId,
      priorityRule,
      gateway,
      onStructured: (req) => {
        if (req.schemaName === "step0_decision") {
          return { posture: "DIRECT", intentNature: "CHAT_OR_VENT" };
        }
        return { canvasEdits: [], referencedNodeIdsToAdd: [], archiveNodes: [], annotateNodes: [] };
      },
      onStreamChat: (req) => {
        streamTurn += 1;
        if (streamTurn === 1) {
          return (async function* () {
            yield "这是一段会被用户中途打断的长回答。";
            await new Promise<void>((resolve) => {
              if (req.signal?.aborted) resolve();
              else req.signal?.addEventListener("abort", () => resolve(), { once: true });
            });
            yield GHOST_DRAFT_TOKEN;
          })();
        }
        return ["好的，换个新话题聊。"];
      },
    });

    await h.kernel.handleUserInput({
      sessionId,
      turnId: "t1",
      userText: "请给我详细介绍一下咖啡烘焙曲线",
      modality: "voice",
    });
    await waitUntil(() => gateway.chunks.map((c) => c.deltaText).join("").length >= 12);

    // 抢占打断 Talker 流式吐字
    await h.gate.onUserBargeIn(sessionId);
    await waitUntil(async () => (await h.botSpokenTexts()).length >= 1);

    const truncatedSpoken = (await h.botSpokenTexts())[0]!;
    expect(truncatedSpoken).toBe("这是一段会被用户中途打断");
    expect(truncatedSpoken).not.toContain(GHOST_DRAFT_TOKEN);

    // 后续回合必须以截断后的唯一事实作为 recentTurns 前缀
    await h.kernel.handleUserInput({
      sessionId,
      turnId: "t2",
      userText: "先不用讲烘焙曲线了，我们聊聊手冲水温",
      modality: "voice",
    });
    await waitUntil(async () => (await h.botSpokenTexts()).length >= 2);

    const secondTalkerPayload = h.capturedTalkerPayloads[1]!;
    const secondPrefixJson = JSON.stringify(secondTalkerPayload.messages.slice(0, -1));
    expect(secondPrefixJson).toContain(truncatedSpoken);
    expect(secondPrefixJson).not.toContain(GHOST_DRAFT_TOKEN);

    assertPrefixStable(h.capturedTalkerPayloads, {
      expectedPersonaPrefix: h.persona,
      expectedPriorityRule: priorityRule,
    });
    expect(h.errors).toEqual([]);
  });

  it("工况 6：异常/中止导致请求取消时，SQLite 零脏写副作用（nodes/snapshots/annotations 计数严格守恒）", async () => {
    const sessionId = "pc-case-6";
    const extractionController = new AbortController();
    const db = new MemoryDatabase(":memory:");
    const extractionErrors: unknown[] = [];

    const llm = new FakeLlmClient({
      onStructured: async (req) => {
        if (req.schemaName === "chorus_autonomous_memory_plan") {
          // 模拟侧车整理中途收到 AbortSignal 或上游网络中断
          extractionController.abort(new Error("Simulated mid-flight abort"));
          req.signal?.throwIfAborted();
        }
        return { canvasEdits: [], referencedNodeIdsToAdd: [], archiveNodes: [], annotateNodes: [] };
      },
    });

    const sidecar = new MemorySidecar({
      database: db.raw,
      llmClient: llm,
      extractionSignal: extractionController.signal,
      onExtractionError: (err) => extractionErrors.push(err),
    });

    try {
      // 先写入一条合法种子节点与 v1 画布，记录基线行数
      const seeded = await sidecar.coldStore.archiveNode({
        sessionId,
        content: "用户习惯早上七点起床",
        evidenceQuote: "早上七点起床",
        ownUtterance: "我习惯早上七点起床",
        turnId: "seed",
        createdSeq: 1,
      });
      expect(seeded.accepted).toBe(true);
      sidecar.canvasManager.applyEdits({
        sessionId,
        edits: [{ op: "append", newText: "## 作息\n- 早七点起床" }],
        triggerReason: "seed",
        triggerSeq: 1,
      });

      const nodesBefore = queryRowCount(db, "memory_nodes");
      const snapshotsBefore = queryRowCount(db, "working_canvas_snapshots");
      const annotationsBefore = queryRowCount(db, "memory_annotations");

      // 触发异步整理中途 abort
      const commitResult = await sidecar.onTurnCommitted({
        sessionId,
        userText: "我今天突然决定以后每天晚上十点准时睡觉，绝对不熬夜了",
        actualBotSpokenText: "很健康的计划！",
      });
      expect((commitResult["memory"] as { remembered: boolean }).remembered).toBe(false);
      expect(extractionErrors.length).toBeGreaterThanOrEqual(1);

      // 强断言：三张核心记忆表零半截脏写
      expect(queryRowCount(db, "memory_nodes")).toBe(nodesBefore);
      expect(queryRowCount(db, "working_canvas_snapshots")).toBe(snapshotsBefore);
      expect(queryRowCount(db, "memory_annotations")).toBe(annotationsBefore);
    } finally {
      sidecar.dispose();
      db.close();
    }
  });
});
