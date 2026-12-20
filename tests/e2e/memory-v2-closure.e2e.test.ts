import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  DefaultCapabilityRegistry,
  DefaultWorkerPool,
  LocalTsExecutor,
} from "@chorus-bot/capabilities";
import { EffectScope } from "@chorus-bot/contracts";
import {
  DefaultSilentKernel,
  DefaultSlowOrchestrator,
  DefaultStep0Router,
  LegacyStep0DecisionGate,
  type KernelEventSink,
} from "@chorus-bot/kernel";
import { FakeLlmClient } from "@chorus-bot/llm";
import {
  MEMORY_RECALL_CAP_ID,
  MEMORY_RECALL_HANDLER_KEY,
  MEMORY_RECALL_TOOLS,
  MemoryRecallExecutor,
  MemoryRecallProjector,
  MemorySidecar,
} from "@chorus-bot/plugin-memory";
import { DefaultSpeechRunner, LlmTalker } from "@chorus-bot/speech";
import { MockChannelGateway } from "@chorus-bot/speech/testing";
import { MemoryEventLog, MemoryStateStore } from "@chorus-bot/store";
import { waitUntil } from "./helpers/harness.js";

const capabilitiesPath = fileURLToPath(new URL("../../config/capabilities.yaml", import.meta.url));

describe("V2 记忆系统端到端闭环 E2E", () => {
  const scopes: EffectScope[] = [];

  afterEach(async () => {
    for (const scope of scopes.splice(0)) {
      await scope.dispose("test-cleanup");
    }
  });

  it("完整闭环：Priority 生效 + 自由画布更新 + 显式 memory_recall HOLD 与超时 BRIDGE 降级 + 漏检审计触发", async () => {
    const scope = new EffectScope("e2e:memory-v2");
    scopes.push(scope);

    const sessionId = "e2e-memory-v2";
    const errors: unknown[] = [];
    let step0Turn = 0;
    let recallArtificialDelayMs = 0;

    const llm = new FakeLlmClient({
      onStructured: (request) => {
        if (request.schemaName === "step0_decision") {
          step0Turn += 1;
          // 第 1 轮：普通对话，异步写入画布与冷库
          if (step0Turn === 1) {
            return { posture: "DIRECT", intentNature: "CHAT_OR_VENT" };
          }
          // 第 2 轮：显式 memory_recall HOLD（快速命中）
          if (step0Turn === 2) {
            return {
              posture: "HOLD",
              intentNature: "IMPLICIT_FACT_GAP",
              holdTimeoutMs: 1200,
              actionsToSpawn: [
                {
                  actionId: "recall-fast-1",
                  capId: "memory_recall",
                  intent: "回忆用户养的宠物名字",
                  triggerEvidence: "之前养的猫叫什么",
                },
              ],
            };
          }
          // 第 3 轮：显式 memory_recall HOLD 超时降级 BRIDGE（模拟慢网络）
          if (step0Turn === 3) {
            return {
              posture: "HOLD",
              intentNature: "IMPLICIT_FACT_GAP",
              holdTimeoutMs: 80,
              actionsToSpawn: [
                {
                  actionId: "recall-slow-1",
                  capId: "memory_recall",
                  intent: "回忆用户的咖啡偏好",
                  triggerEvidence: "我平时喝什么咖啡",
                },
              ],
            };
          }
          // 第 4 轮：用户纠正漏检旧约束
          return { posture: "DIRECT", intentNature: "CHAT_OR_VENT" };
        }

        // sidecar_extract：根据输入决定画布与冷库操作
        const payload = JSON.parse(request.messages[0]?.content ?? "{}") as {
          userText?: string;
          missedRecallCandidates?: Array<{ nodeId: string; content: string }>;
        };
        if (payload.missedRecallCandidates && payload.missedRecallCandidates.length > 0) {
          const missed = payload.missedRecallCandidates[0];
          return {
            canvasEdits: [{ op: "append", newText: `- 已提权约束：${missed?.content ?? ""}` }],
            referencedNodeIdsToAdd: missed ? [missed.nodeId] : [],
            archiveNodes: [],
            annotateNodes: [],
          };
        }
        if (payload.userText?.includes("橘猫")) {
          return {
            canvasEdits: [
              { op: "append", newText: "## 宠物与饮品线索\n- 养猫、喝咖啡（详情见冷库）" },
            ],
            referencedNodeIdsToAdd: [],
            archiveNodes: [
              {
                content: "用户家里养了一只叫土豆的橘猫",
                evidenceQuote: "叫土豆的橘猫",
              },
              {
                content: "用户平时喜欢喝燕麦拿铁",
                evidenceQuote: "喜欢喝燕麦拿铁",
              },
            ],
            annotateNodes: [],
          };
        }
        return { canvasEdits: [], referencedNodeIdsToAdd: [], archiveNodes: [], annotateNodes: [] };
      },
      onToolPlan: (request) => {
        const intent = request.messages.at(-1)?.content ?? "";
        return {
          toolCalls: [
            {
              id: `call-${Date.now()}`,
              name: "recall_memories",
              arguments: { query: intent.includes("咖啡") ? "燕麦拿铁" : "土豆" },
            },
          ],
        };
      },
      onStreamChat: (request) => {
        const ctx = request.dynamicSystemContext ?? "";
        const lastMsg = request.messages.at(-1)?.content ?? "";
        if (ctx.includes("# 发言模式：ACK")) {
          return ["我先帮你回忆一下，", "马上给你确认细节。"];
        }
        if (
          ctx.includes("燕麦拿铁") &&
          (lastMsg.includes("咖啡") || lastMsg.includes("主动表达"))
        ) {
          return ["查到了，你平时偏好燕麦拿铁。"];
        }
        if (ctx.includes("土豆")) {
          return ["记得，你家那只橘猫叫土豆。"];
        }
        return ["好的，", "我记下来了。"];
      },
    });

    const eventLog = new MemoryEventLog();
    const mindStates = new MemoryStateStore();
    const registry = new DefaultCapabilityRegistry();
    await registry.loadManifestFromYaml(capabilitiesPath);

    const memory = new MemorySidecar({
      databasePath: ":memory:",
      llmClient: llm,
      extractionSignal: scope.signal,
      onExtractionError: (err) => errors.push(err),
    });
    scope.onDispose("memory", () => memory.dispose());

    // Priority 显式硬规则
    memory.priorityRules.addRule({
      sessionId,
      ruleText: "绝对不要推荐任何含花生食物",
      source: "USER_EXPLICIT",
    });

    // 预埋一条不在画布中的冷库旧约束（用于第 4 轮验证漏检审计闭环）
    await memory.coldStore.archiveNode({
      sessionId,
      nodeId: "node-seafood-allergy",
      content: "用户对海鲜过敏，严禁推荐虾蟹",
      evidenceQuote: "海鲜过敏",
      ownUtterance: "我对海鲜过敏，严禁推荐虾蟹",
      turnId: "turn:seed",
      createdSeq: 0,
    });

    const localExecutor = new LocalTsExecutor();
    const recallExecutor = new MemoryRecallExecutor({
      coldStore: memory.coldStore,
      onRecalled: (sid, payload) => memory.recordExplicitRecall(sid, payload),
    });
    localExecutor.register(
      MEMORY_RECALL_HANDLER_KEY,
      async (input) => {
        if (recallArtificialDelayMs > 0) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, recallArtificialDelayMs);
            input.signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(input.signal.reason);
              },
              { once: true },
            );
          });
        }
        return await recallExecutor.runLocalHandler(input);
      },
      MEMORY_RECALL_TOOLS,
    );
    registry.registerExecutor("local_ts", localExecutor);
    registry.registerProjector(MEMORY_RECALL_CAP_ID, new MemoryRecallProjector());
    registry.registerSidecar(memory);

    const workers = new DefaultWorkerPool(registry, { parentScope: scope });
    const orchestrator = new DefaultSlowOrchestrator(llm, registry, workers);
    const gateway = new MockChannelGateway({ modality: "text", idlePushThresholdMs: 15_000 });
    const talker = new LlmTalker({ client: llm, cacheableSystemPrefix: "STATIC_E2E_PERSONA" });

    let gate: DefaultSpeechRunner;
    const sink: KernelEventSink = {
      onSpeechDirective: (request) => gate.startDirective(request),
      onSpeechCancel: (sessionId, turnId, reason) =>
        gate.cancelDirective(sessionId, turnId, reason),
      onMindStateUpdated: (input) => gate.onMindStateUpdated(input),
    };
    const kernel = new DefaultSilentKernel({
      eventLog,
      mindStates,
      decisionGate: new LegacyStep0DecisionGate(new DefaultStep0Router(llm), registry),
      turnLimits: { stallPulseMs: 20 },
      orchestrator,
      registry,
      sink,
      onBackgroundError: (err) => errors.push(err),
    });
    gate = new DefaultSpeechRunner({
      gateway,
      talker,
      recentTurns: (sid) => eventLog.listRecentTurns(sid, 3),
      onBotSpoke: (delivery) => kernel.handleBotSpoke(delivery),
      onError: (err) => errors.push(err),
      parentScope: scope,
    });

    // 1. 首轮对话：Priority 规则已注入 Talker，且异步更新自由画布与冷库
    await kernel.handleUserInput({
      sessionId,
      turnId: "t1",
      userText: "我家里养了一只叫土豆的橘猫，平时喜欢喝燕麦拿铁",
      modality: "text",
    });
    await waitUntil(
      () => (memory.canvasManager.getCurrentSnapshot(sessionId)?.canvasVersion ?? 0) >= 1,
    );
    expect(llm.streamChatRequests[0]?.prioritySystemContext).toContain(
      "绝对不要推荐任何含花生食物",
    );
    expect((await mindStates.get(sessionId)).workingCanvas?.contentMarkdown).toContain(
      "宠物与饮品线索",
    );

    const botSpokenTexts = async (): Promise<readonly string[]> =>
      (await eventLog.replay(sessionId))
        .filter(
          (event): event is Extract<typeof event, { type: "BOT_SPOKE" }> =>
            event.type === "BOT_SPOKE",
        )
        .map((event) => event.actualSpokenText);

    // 2. 显式 memory_recall HOLD（快速命中冷库并投影进 verifiedFacts）
    await kernel.handleUserInput({
      sessionId,
      turnId: "t2",
      userText: "你还记得我之前养的猫叫什么吗？",
      modality: "text",
    });
    await waitUntil(async () => (await botSpokenTexts()).some((text) => text.includes("土豆")));
    expect((await mindStates.get(sessionId)).verifiedFacts.some((f) => f.includes("土豆"))).toBe(
      true,
    );

    // 3. 显式 memory_recall HOLD 超时（80ms）自动降级 BRIDGE，完成后补发 DIRECT
    recallArtificialDelayMs = 180;
    await kernel.handleUserInput({
      sessionId,
      turnId: "t3",
      userText: "我平时喝什么咖啡来着？",
      modality: "text",
    });
    await waitUntil(async () => (await botSpokenTexts()).some((text) => text.includes("回忆一下")));
    await waitUntil(async () => (await botSpokenTexts()).some((text) => text.includes("燕麦拿铁")));
    recallArtificialDelayMs = 0;

    // 4. 漏检审计闭环：用户纠正海鲜过敏，触发 miss_recall_audits 并提权进画布
    await kernel.handleUserInput({
      sessionId,
      turnId: "t4",
      userText: "不对，我都说过我对海鲜过敏了，别再提虾蟹",
      modality: "text",
    });
    await waitUntil(() => memory.missAuditor.listAudits(sessionId).length >= 1);
    await waitUntil(
      () =>
        memory.canvasManager
          .getCurrentSnapshot(sessionId)
          ?.referencedNodeIds.includes("node-seafood-allergy") ?? false,
    );

    const audits = memory.missAuditor.listAudits(sessionId);
    expect(audits[0]?.missedNodeId).toBe("node-seafood-allergy");
    expect(errors).toEqual([]);
  });
});
