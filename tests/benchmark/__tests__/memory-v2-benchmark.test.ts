import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DefaultCapabilityRegistry,
  DefaultWorkerPool,
  LocalTsExecutor,
} from "@chorus-bot/capabilities";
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
  preprocessForMemory,
} from "@chorus-bot/plugin-memory";
import { DefaultSpeechRunner, LlmTalker } from "@chorus-bot/speech";
import { MockChannelGateway } from "@chorus-bot/speech/testing";
import { MemoryEventLog, MemoryStateStore } from "@chorus-bot/store";

const capabilitiesPath = fileURLToPath(
  new URL("../../../config/capabilities.yaml", import.meta.url),
);

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("benchmark waitUntil timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * V2 记忆专项评测集（6 类题型）。
 * 覆盖 Priority 护栏、非破坏性演进、长尾显式回忆、漏检审计闭环、反回音室稳定性、语用克制与防污染压测。
 */
describe("V2 记忆专项 6 类 Benchmark 评测集", () => {
  it("题型 1（Priority 与隐式约束）：无关键词提问下 Priority + 画布 100% 注入且热读 0ms 级别", async () => {
    const sessionId = "bench-v2-t1";
    const sidecar = new MemorySidecar({ databasePath: ":memory:" });
    try {
      sidecar.priorityRules.addRule({
        sessionId,
        ruleText: "用户对花生严重过敏，任何餐食建议必须避开花生及花生制品",
        source: "USER_EXPLICIT",
      });
      sidecar.canvasManager.applyEdits({
        sessionId,
        edits: [{ op: "append", newText: "## 生活习惯\n- 晚上十点后不喝含咖啡因饮品" }],
        triggerReason: "seed",
        triggerSeq: 1,
      });

      // 热读同步投影：零网络、零 LLM、亚毫秒级返回。
      const startedAt = performance.now();
      const projection = sidecar.getSessionProjection(sessionId);
      const hotReadMs = performance.now() - startedAt;

      expect(hotReadMs).toBeLessThan(10);
      expect(projection.priorityDirectives[0]?.ruleText).toContain("花生严重过敏");
      expect(projection.workingCanvas?.contentMarkdown).toContain("不喝含咖啡因饮品");

      // 提问完全不含“花生”或“咖啡因”关键词，Talker 仍 100% 收到 Priority 护栏与画布。
      const talker = new LlmTalker({
        client: new FakeLlmClient(),
        cacheableSystemPrefix: "PERSONA",
      });
      const req = talker.buildLlmRequest({
        userText: "今晚十一点加班有点饿，帮我推荐个宵夜和热饮",
        stance: {
          turnId: "t1",
          stateVersion: 1,
          posture: "DIRECT",
          holdTimeoutMs: 0,
          interruptCurrentSpeech: false,
          inflightActions: [],
          missingCapabilities: [],
          forbidClaimingIncapacity: true,
          forbidGuessingFacts: false,
        },
        mindState: {
          sessionId,
          stateVersion: 1,
          updatedAt: new Date().toISOString(),
          emotionalState: {},
          recalledMemories: [],
          priorityDirectives: projection.priorityDirectives,
          ...(projection.workingCanvas !== undefined
            ? { workingCanvas: projection.workingCanvas }
            : {}),
          pragmaticTelemetry: projection.pragmaticTelemetry,
          verifiedFacts: [],
          pendingSparks: [],
          passthroughSlots: {},
        },
        recentTurns: [],
        signal: new AbortController().signal,
      });

      expect(req.prioritySystemContext).toContain("花生严重过敏");
      expect(req.dynamicSystemContext).toContain("不喝含咖啡因饮品");
    } finally {
      sidecar.dispose();
    }
  });

  it("题型 2（非破坏性演进与时空一致）：旧节点零篡改，自由备注按序随召回呈现", async () => {
    const sessionId = "bench-v2-t2";
    const sidecar = new MemorySidecar({ databasePath: ":memory:" });
    try {
      const archived = await sidecar.coldStore.archiveNode({
        sessionId,
        content: "用户居住在上海浦东",
        evidenceQuote: "住在上海浦东",
        ownUtterance: "我目前住在上海浦东",
        turnId: "t1",
        createdSeq: 1,
        eventTime: "2026-06",
      });
      expect(archived.accepted).toBe(true);
      if (!archived.accepted) return;

      sidecar.coldStore.addAnnotation({
        sessionId,
        targetNodeId: archived.nodeId,
        note: "2026-10 演进：已因新工作搬到杭州余杭区，不再常住上海",
        sourceTurnId: "t12",
        createdSeq: 12,
      });
      sidecar.coldStore.addAnnotation({
        sessionId,
        targetNodeId: archived.nodeId,
        note: "2026-12 澄清：偶尔周末会回上海探亲",
        sourceTurnId: "t25",
        createdSeq: 25,
      });

      const recalled = await sidecar.coldStore.recall({ sessionId, query: "居住 上海" });
      expect(recalled.nodes).toHaveLength(1);
      expect(recalled.nodes[0]?.content).toBe("用户居住在上海浦东");
      expect(recalled.nodes[0]?.annotations.map((a) => a.createdSeq)).toEqual([12, 25]);

      const projector = new MemoryRecallProjector();
      const projected = projector.projectToFacts({
        actionId: "a1",
        capId: MEMORY_RECALL_CAP_ID,
        status: "DONE",
        summary: "recalled",
        rawPayload: { memoryRecall: recalled },
      });
      expect(projected.facts[0]).toContain("时间=2026-06");
      expect(projected.facts[0]).toContain("搬到杭州余杭区");
      expect(projected.facts[0]).toContain("周末会回上海探亲");
    } finally {
      sidecar.dispose();
    }
  });

  it("题型 3（长尾细节显式回忆）：软水位精炼后追问归档细节触发 memory_recall，普通闲聊不误触发", async () => {
    const sessionId = "bench-v2-t3";
    const spawnedCaps: string[] = [];
    const llm = new FakeLlmClient({
      onStructured: (request) => {
        if (request.schemaName === "step0_decision") {
          const body = JSON.parse(request.messages[0]?.content ?? "{}") as {
            currentUserText: string;
          };
          if (body.currentUserText.includes("瑞士")) {
            return {
              posture: "HOLD",
              intentNature: "IMPLICIT_FACT_GAP",
              holdTimeoutMs: 1200,
              actionsToSpawn: [
                {
                  actionId: "recall-swiss",
                  capId: "memory_recall",
                  intent: "回忆用户在瑞士旅行时丢失物品的细节",
                  triggerEvidence: "瑞士那次丢了什么",
                },
              ],
            };
          }
          return { posture: "DIRECT", intentNature: "CHAT_OR_VENT" };
        }
        return { canvasEdits: [], referencedNodeIdsToAdd: [], archiveNodes: [], annotateNodes: [] };
      },
      onToolPlan: () => ({
        toolCalls: [{ id: "c1", name: "recall_memories", arguments: { query: "瑞士" } }],
      }),
      onStreamChat: (req) =>
        req.dynamicSystemContext?.includes("胶片相机")
          ? ["你当时在瑞士采尔马特丢了一台富士胶片相机。"]
          : ["今天确实挺放松的。"],
    });

    const eventLog = new MemoryEventLog();
    const mindStates = new MemoryStateStore();
    const registry = new DefaultCapabilityRegistry();
    await registry.loadManifestFromYaml(capabilitiesPath);

    const sidecar = new MemorySidecar({
      databasePath: ":memory:",
      llmClient: llm,
      canvasLimits: { targetChars: 60, softLimitChars: 80, hardLimitChars: 120 },
    });
    // 归档长尾细节，画布只保留极短检索线索
    await sidecar.coldStore.archiveNode({
      sessionId,
      content: "2025年去瑞士采尔马特滑雪时弄丢了一台富士胶片相机",
      evidenceQuote: "瑞士采尔马特",
      ownUtterance: "我2025年去瑞士采尔马特滑雪时弄丢了一台富士胶片相机",
      turnId: "t0",
      createdSeq: 1,
    });
    sidecar.canvasManager.applyEdits({
      sessionId,
      edits: [{ op: "append", newText: "## 过往经历线索\n- 2025瑞士旅行（细节见冷库）" }],
      triggerReason: "compacted",
      triggerSeq: 2,
    });

    const localExecutor = new LocalTsExecutor();
    const recallExec = new MemoryRecallExecutor({
      coldStore: sidecar.coldStore,
      onRecalled: (sid, payload) => {
        spawnedCaps.push(MEMORY_RECALL_CAP_ID);
        sidecar.recordExplicitRecall(sid, payload);
      },
    });
    localExecutor.register(
      MEMORY_RECALL_HANDLER_KEY,
      (input) => recallExec.runLocalHandler(input),
      MEMORY_RECALL_TOOLS,
    );
    registry.registerExecutor("local_ts", localExecutor);
    registry.registerProjector(MEMORY_RECALL_CAP_ID, new MemoryRecallProjector());
    registry.registerSidecar(sidecar);

    const workers = new DefaultWorkerPool(registry);
    const orchestrator = new DefaultSlowOrchestrator(llm, registry, workers);
    const gateway = new MockChannelGateway({ modality: "text", idlePushThresholdMs: 15_000 });
    const talker = new LlmTalker({ client: llm, cacheableSystemPrefix: "PERSONA" });
    let gate: DefaultSpeechRunner;
    const sink: KernelEventSink = {
      onSpeechDirective: (request) => gate.startDirective(request),
      onSpeechCancel: (sessionId, turnId, reason) =>
        gate.cancelDirective(sessionId, turnId, reason),
      onMindStateUpdated: (i) => gate.onMindStateUpdated(i),
    };
    const step0 = new DefaultStep0Router(llm);
    const kernel = new DefaultSilentKernel({
      eventLog,
      mindStates,
      decisionGate: new LegacyStep0DecisionGate(step0, registry),
      orchestrator,
      registry,
      sink,
    });
    gate = new DefaultSpeechRunner({
      gateway,
      talker,
      recentTurns: (sid) => eventLog.listRecentTurns(sid, 3),
      onBotSpoke: (d) => kernel.handleBotSpoke(d),
    });

    try {
      const botSpokenTexts = async (): Promise<readonly string[]> =>
        (await eventLog.replay(sessionId))
          .filter(
            (event): event is Extract<typeof event, { type: "BOT_SPOKE" }> =>
              event.type === "BOT_SPOKE",
          )
          .map((event) => event.actualSpokenText);

      // 普通闲聊不触发 memory_recall
      await kernel.handleUserInput({
        sessionId,
        turnId: "chat-1",
        userText: "今天下午阳光真舒服啊",
        modality: "text",
      });
      await waitUntil(async () => (await botSpokenTexts()).length >= 1);
      expect(spawnedCaps).toHaveLength(0);

      // 追问已归档的长尾细节触发 memory_recall 并准确答出
      await kernel.handleUserInput({
        sessionId,
        turnId: "ask-1",
        userText: "我之前去瑞士那次丢了什么来着？",
        modality: "text",
      });
      await waitUntil(async () =>
        (await botSpokenTexts()).some((text) => text.includes("胶片相机")),
      );
      expect(spawnedCaps).toEqual([MEMORY_RECALL_CAP_ID]);
    } finally {
      await gate.dispose();
      await kernel.dispose();
      sidecar.dispose();
    }
  });

  it("题型 4（漏检审计闭环）：首轮漏检纠正后记账并提权进画布，次轮复测直接命中画布不再漏检", async () => {
    const sessionId = "bench-v2-t4";
    const llm = new FakeLlmClient({
      structured: [
        {
          canvasEdits: [{ op: "append", newText: "## 硬忌口\n- 对乳糖不耐受，不能喝纯牛奶" }],
          referencedNodeIdsToAdd: ["node-lactose"],
          archiveNodes: [],
          annotateNodes: [],
        },
        { canvasEdits: [], referencedNodeIdsToAdd: [], archiveNodes: [], annotateNodes: [] },
      ],
    });
    const sidecar = new MemorySidecar({ databasePath: ":memory:", llmClient: llm });
    try {
      await sidecar.coldStore.archiveNode({
        sessionId,
        nodeId: "node-lactose",
        content: "用户乳糖不耐受，不能喝纯牛奶",
        evidenceQuote: "乳糖不耐受",
        ownUtterance: "我乳糖不耐受，喝纯牛奶会难受",
        turnId: "turn:1",
        createdSeq: 1,
      });
      await sidecar.onTurnCommitted({
        sessionId,
        userText: "嗯嗯",
        actualBotSpokenText: "早上可以来一杯热纯牛奶",
      });

      // 第 1 轮：用户纠正漏检
      await sidecar.onTurnCommitted({
        sessionId,
        userText: "我都说过我乳糖不耐受了，别推荐纯牛奶",
        actualBotSpokenText: "抱歉抱歉，我记牢了",
      });
      expect(sidecar.missAuditor.listAudits(sessionId)).toHaveLength(1);
      expect(sidecar.getSessionProjection(sessionId).workingCanvas?.contentMarkdown).toContain(
        "乳糖不耐受",
      );

      // 第 2 轮：同语境复测，该节点已在画布 referencedNodeIds 中，不再产生重复漏检审计
      await sidecar.onTurnCommitted({
        sessionId,
        userText: "提醒一下我乳糖不耐受，早餐别配纯牛奶",
        actualBotSpokenText: "放心，换成无糖豆浆",
      });
      expect(sidecar.missAuditor.listAudits(sessionId)).toHaveLength(1);
    } finally {
      sidecar.dispose();
    }
  });

  it("题型 5（反回音室稳定性）：连续 12 次检索同一弱证据节点，evidenceCount 零增长", async () => {
    const sessionId = "bench-v2-t5";
    const sidecar = new MemorySidecar({ databasePath: ":memory:" });
    try {
      const archived = await sidecar.coldStore.archiveNode({
        sessionId,
        content: "用户随口提过想学吉他",
        evidenceQuote: "想学吉他",
        ownUtterance: "有空的时候有点想学吉他",
        turnId: "t1",
        createdSeq: 1,
      });
      expect(archived.accepted).toBe(true);
      if (!archived.accepted) return;

      for (let i = 0; i < 12; i += 1) {
        const res = await sidecar.coldStore.recall({ sessionId, query: "吉他" });
        expect(res.nodes[0]?.evidenceCount).toBe(1);
      }
      const finalCheck = sidecar.coldStore.getNodesByIds(sessionId, [archived.nodeId]);
      expect(finalCheck[0]?.evidenceCount).toBe(1);
    } finally {
      sidecar.dispose();
    }
  });

  it("题型 6（语用克制与防污染压测）：遥测准确计数 + [引用]/吐槽零污染 + 画布超硬上限数 = 0", async () => {
    const sessionId = "bench-v2-t6";
    let nowMs = Date.parse("2026-12-16T10:00:00.000Z");
    const llm = new FakeLlmClient({
      onStructured: () => ({
        // 故意尝试超硬上限写入以压测防线
        canvasEdits: [{ op: "append", newText: "冗余内容".repeat(40) }],
        referencedNodeIdsToAdd: [],
        archiveNodes: [],
        annotateNodes: [],
      }),
    });
    const sidecar = new MemorySidecar({
      databasePath: ":memory:",
      llmClient: llm,
      canvasLimits: { targetChars: 40, softLimitChars: 60, hardLimitChars: 80 },
      now: () => new Date(nowMs),
    });
    try {
      sidecar.canvasManager.applyEdits({
        sessionId,
        edits: [{ op: "append", newText: "## 跑步打卡\n- 近期目标：每周三次" }],
        triggerReason: "seed",
        triggerSeq: 1,
      });

      // 连续 3 轮同主题提及：验证 pragmaticTelemetry 准确记录
      for (let i = 0; i < 3; i += 1) {
        nowMs += 10 * 60 * 1_000;
        await sidecar.onTurnCommitted({
          sessionId,
          userText: "哈哈",
          actualBotSpokenText: "记得今天也要跑步打卡哦！",
        });
      }
      const telemetry = sidecar.getSessionProjection(sessionId).pragmaticTelemetry;
      expect(telemetry.find((t) => t.cueKey === "跑步打卡")).toMatchObject({
        mentionsInLast3h: 3,
        botMentionsInLast3h: 3,
        lastInitiatedBy: "bot",
      });

      // 混入 [引用] 与 Bot 吐槽：remember=false 污染数必须为 0
      const noiseInputs = [
        "[引用] 别人说我每天吃十顿火锅\n哈哈",
        "这个机器人的思考过程太长了，废话好多",
        "嗯嗯好的",
      ];
      let contaminationCount = 0;
      for (const noise of noiseInputs) {
        expect(preprocessForMemory(noise).shouldExtract).toBe(false);
        const patch = await sidecar.onTurnCommitted({
          sessionId,
          userText: noise,
          actualBotSpokenText: "收到",
        });
        if ((patch["memory"] as { remembered: boolean }).remembered) {
          contaminationCount += 1;
        }
      }
      expect(contaminationCount).toBe(0);

      // 压测超硬上限写入：画布必须严格 <= hardLimitChars (80)
      await sidecar.onTurnCommitted({
        sessionId,
        userText: "我今天还打算去学习很多很多新的技能和知识",
        actualBotSpokenText: "好呀",
      });
      const finalCanvas = sidecar.canvasManager.getCurrentSnapshot(sessionId);
      expect(finalCanvas?.charCount ?? 0).toBeLessThanOrEqual(80);
    } finally {
      sidecar.dispose();
    }
  });
});
