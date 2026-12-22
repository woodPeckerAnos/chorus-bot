/**
 * V2.2b 记忆系统端到端闭环 E2E（已接入 FreehandExecutiveLoop + chorus-mem + 变体 A CacheSafeForkConsolidator）。
 *
 * 验证：
 * 1. Priority 硬约束注入 Epoch 静态头与独立 Talker 前缀；
 * 2. 变体 A Fork 整理沉淀自由工作画布、封存章节与冷库节点；
 * 3. 主循环在 600ms 内同步完成 2 跳 `chorus-mem search` + `chorus-mem chapter` 查证后再由独立 Talker 发声；
 * 4. 零重复 `情绪=calm` 快照堆积进 `recalledMemories`。
 */
import { EffectScope } from "@chorus-bot/contracts";
import { EpochFlipController, FreehandExecutiveLoop } from "@chorus-bot/kernel";
import { FakeLlmClient } from "@chorus-bot/llm";
import { EmotionSidecar } from "@chorus-bot/plugin-emotion";
import {
  CacheSafeForkConsolidator,
  MemoryDatabase,
  MemorySidecar,
} from "@chorus-bot/plugin-memory";
import { DecoupledSpeechQueue, LlmTalker } from "@chorus-bot/speech";
import { MockChannelGateway } from "@chorus-bot/speech/testing";
import { MemoryEventLog, MemoryStateStore } from "@chorus-bot/store";
import { afterEach, describe, expect, it } from "vitest";

describe("V2.2b 记忆系统端到端闭环 E2E（FreehandExecutiveLoop + chorus-mem + 变体 A Fork）", () => {
  const scopes: EffectScope[] = [];

  afterEach(async () => {
    for (const scope of scopes.splice(0)) {
      await scope.dispose("test-cleanup");
    }
  });

  it("完整闭环：Priority 生效 + 变体 A Fork 画布沉淀 + 同步多跳 chorus-mem 回忆 + 零情绪快照堆积", async () => {
    const scope = new EffectScope("e2e:memory-v2-closure");
    scopes.push(scope);

    const sessionId = "e2e-memory-v2";
    const db = new MemoryDatabase(":memory:");
    const eventLog = new MemoryEventLog();
    const mindStates = new MemoryStateStore();
    const emotion = new EmotionSidecar();
    const gateway = new MockChannelGateway({ modality: "text" });

    let recallStep = 0;
    const llm = new FakeLlmClient({
      onStreamCompletion: (req) => {
        const last = req.messages.at(-1)?.content ?? "";
        if (last.includes("我以前养过一只橘猫叫团子")) {
          return {
            toolCalls: [
              {
                id: "tc_1",
                name: "bash",
                arguments: { command: `chorus speak --intent "温暖回应并记住团子" --facts "用户养过橘猫团子" --yield` },
              },
            ],
          };
        }
        if (last.includes("我平时爱喝手冲耶加雪菲")) {
          return {
            toolCalls: [
              {
                id: "tc_2",
                name: "bash",
                arguments: { command: `chorus speak --intent "回应咖啡喜好" --facts "用户爱喝手冲耶加雪菲" --yield` },
              },
            ],
          };
        }
        if (last.includes("我之前养的猫叫什么") && recallStep === 0) {
          recallStep = 1;
          return {
            toolCalls: [
              {
                id: "tc_mem_1",
                name: "bash",
                arguments: { command: `chorus-mem search '橘猫'` },
              },
            ],
          };
        }
        if (recallStep === 1) {
          recallStep = 2;
          expect(last.includes("团子") || req.messages.some((m) => m.content.includes("团子"))).toBe(
            true,
          );
          return {
            toolCalls: [
              {
                id: "tc_mem_2",
                name: "bash",
                arguments: { command: `chorus-mem search '耶加雪菲'` },
              },
            ],
          };
        }
        if (recallStep === 2) {
          recallStep = 3;
          return {
            toolCalls: [
              {
                id: "tc_speak_recalled",
                name: "bash",
                arguments: {
                  command: `chorus speak --intent "回答猫咪名字和咖啡偏好" --facts "橘猫叫团子；平时爱喝手冲耶加雪菲" --yield`,
                },
              },
            ],
          };
        }
        return { content: "" };
      },
      onStreamChat: (req) => {
        const last = req.messages.at(-1)?.content ?? "";
        if (last.includes("[INTERNAL MEMORY CONSOLIDATION — CACHE-SAFE FORK]")) {
          return [
            JSON.stringify({
              canvasEdits: [
                { op: "append", newText: "## 宠物与偏好\n- 养过橘猫团子\n- 爱喝手冲耶加雪菲" },
              ],
              referencedNodeIdsToAdd: [],
              archiveNodes: [
                { content: "用户以前养过橘猫团子", evidenceQuote: "我以前养过一只橘猫叫团子" },
                { content: "用户平时爱喝手冲耶加雪菲", evidenceQuote: "我平时爱喝手冲耶加雪菲" },
              ],
              annotateNodes: [],
            }),
          ];
        }
        if (req.dynamicSystemContext?.includes("橘猫叫团子")) {
          return ["你以前养的那只橘猫叫团子，平时爱喝手冲耶加雪菲！"];
        }
        return ["记下啦！"];
      },
    });

    const sidecar = new MemorySidecar({
      database: db.raw,
      llmClient: llm,
      consolidationStrategy: "talker_cache_safe_fork",
      extractionSignal: scope.signal,
    });
    scope.onDispose("memory-db", () => {
      sidecar.dispose();
      db.close();
    });

    sidecar.priorityRules.addRule({
      sessionId,
      ruleText: "严禁推荐含花生的食谱",
      source: "USER_EXPLICIT",
    });

    const forkConsolidator = new CacheSafeForkConsolidator({
      llmClient: llm,
      canvasManager: sidecar.canvasManager,
      coldStore: sidecar.coldStore,
      database: db,
      signal: scope.signal,
    });
    const epochController = new EpochFlipController({
      config: {
        epochFlipTurns: 2,
        epochFlipTokens: 100_000,
        epochHardCeilingTokens: 200_000,
        epochOverlapTurns: 1,
        epochCostHorizonTurns: 16,
        cacheWriteReadRatio: 2,
      },
    });
    const talker = new LlmTalker({ client: llm, cacheableSystemPrefix: "STATIC_PERSONA" });
    const speechQueue = new DecoupledSpeechQueue({
      gateway,
      talker,
      recentTurns: (sid) => eventLog.listRecentTurns(sid, 10),
      onBotSpoke: async (d) => {
        await eventLog.append({
          type: "BOT_SPOKE",
          eventId: `bot:${d.turnId}:${Date.now()}`,
          sessionId: d.sessionId,
          timestamp: new Date().toISOString(),
          turnId: d.turnId,
          actualSpokenText: d.actualSpokenText,
          wasInterrupted: d.wasInterrupted,
          consumedSparkIds: [],
        });
      },
      parentScope: scope,
    });

    const loop = new FreehandExecutiveLoop({
      llmClient: llm,
      parentScope: scope,
      epochController,
      memoryBridge: {
        search: async ({ sessionId: sid, query, topK }) => {
          const payload = await sidecar.coldStore.recall({
            sessionId: sid,
            query,
            ...(topK === undefined ? {} : { topK }),
          });
          return {
            mode: payload.mode,
            nodes: payload.nodes.map((n) => ({
              nodeId: n.nodeId,
              content: n.content,
              evidenceQuote: n.evidenceQuote,
              createdAt: n.createdAt,
            })),
          };
        },
        readChapter: async ({ sessionId: sid, chapterIndex }) =>
          sidecar.canvasManager.listChapters(sid).find((c) => c.chapterIndex === chapterIndex) ??
          null,
        getEpochHeaderContext: async (sid) => ({
          ...sidecar.getSessionProjection(sid),
          archivedChapters: sidecar.canvasManager.listChapters(sid),
        }),
      },
      talkerBridge: {
        speak: async (directive, signal) => {
          const ms = await mindStates.get(directive.sessionId);
          const proj = sidecar.getSessionProjection(directive.sessionId);
          return await speechQueue.speak({
            sessionId: directive.sessionId,
            turnId: directive.turnId,
            directive,
            mindState: {
              ...ms,
              priorityDirectives: proj.priorityDirectives,
              ...(proj.workingCanvas === undefined ? {} : { workingCanvas: proj.workingCanvas }),
              emotionalState: { ...ms.emotionalState, emotion: emotion.getState(directive.sessionId) },
            },
            ...(signal === undefined ? {} : { signal }),
          });
        },
      },
      onEpochConsolidate: async (input) => {
        const res = await forkConsolidator.consolidate({
          sessionId: input.sessionId,
          stablePrefix: input.stablePrefix,
          triggerSeq: input.triggerSeq,
          triggerReason: input.triggerReason,
        });
        return res.ok;
      },
      onTurnCommitted: async ({ sessionId: sid, userText, spokenText }) => {
        await emotion.onTurnCommitted({
          sessionId: sid,
          userText,
          actualBotSpokenText: spokenText,
        });
        await mindStates.update(sid, (cur) => ({
          ...cur,
          emotionalState: { ...cur.emotionalState, emotion: emotion.getState(sid) },
        }));
      },
    });

    // Turn 1 & 2 -> 触发 Epoch 0 -> 1 变体 A Fork 整理，沉淀画布与冷库节点
    loop.enqueueEvent(sessionId, { type: "USER_SPOKE", turnId: "t1", text: "我以前养过一只橘猫叫团子" });
    await loop.waitForIdle(sessionId);
    loop.enqueueEvent(sessionId, { type: "USER_SPOKE", turnId: "t2", text: "我平时爱喝手冲耶加雪菲" });
    await loop.waitForIdle(sessionId);

    expect(sidecar.canvasManager.getCurrentSnapshot(sessionId)?.contentMarkdown).toContain("团子");
    expect(loop.getTranscriptStore(sessionId).epochIndex).toBe(1);
    expect(loop.getTranscriptStore(sessionId).items[0]?.message.content).toContain("严禁推荐含花生的食谱");

    // Turn 3 -> 同步 2 跳 chorus-mem search 查证后再由独立 Talker 输出完整回答
    const started = Date.now();
    loop.enqueueEvent(sessionId, { type: "USER_SPOKE", turnId: "t3", text: "我之前养的猫叫什么？我喝什么咖啡？" });
    await loop.waitForIdle(sessionId);
    expect(Date.now() - started).toBeLessThan(600);
    expect(recallStep).toBe(3);

    const events = await eventLog.replay(sessionId);
    const finalBot = events.filter((e) => e.type === "BOT_SPOKE").at(-1);
    expect(finalBot?.type === "BOT_SPOKE" ? finalBot.actualSpokenText : "").toContain("团子");
    expect(finalBot?.type === "BOT_SPOKE" ? finalBot.actualSpokenText : "").toContain("耶加雪菲");

    // 零重复 `情绪=calm` 堆积进 recalledMemories
    const finalState = await mindStates.get(sessionId);
    expect(finalState.recalledMemories.some((m) => m.includes("情绪="))).toBe(false);
    expect(finalState.emotionalState["emotion"]).toBeDefined();
  });
});
