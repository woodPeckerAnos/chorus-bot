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
  EpochFlipController,
  type KernelEventSink,
} from "@chorus-bot/kernel";
import {
  FakeLlmClient,
  type FakeEmbedHandler,
  type FakeStreamHandler,
  type FakeStructuredHandler,
  type FakeToolPlanHandler,
  type LlmToolDefinition,
  type RawRequestPayloadEvent,
} from "@chorus-bot/llm";
import {
  CacheSafeForkConsolidator,
  MEMORY_RECALL_CAP_ID,
  MEMORY_RECALL_HANDLER_KEY,
  MEMORY_RECALL_TOOLS,
  MemoryDatabase,
  MemoryRecallExecutor,
  MemoryRecallProjector,
  MemorySidecar,
} from "@chorus-bot/plugin-memory";
import { DefaultSpeechGate, LlmTalker } from "@chorus-bot/speech";
import { MockChannelGateway } from "@chorus-bot/speech/testing";
import { MemoryEventLog, MemoryStateStore } from "@chorus-bot/store";
import { waitUntil } from "./helpers/harness.js";

const capabilitiesPath = fileURLToPath(new URL("../../config/capabilities.yaml", import.meta.url));

/**
 * 字节级 Prefix-Cache 不变性校验器。
 *
 * 严格对齐 `packages/speech/src/talker.ts` 与 `toOpenAIWireMessages` 的组装边界：
 *   [稳定前缀区]
 *     0: system = 静态 persona (`cacheableSystemPrefix`)
 *     1: system = 低频 Priority 护栏 (`prioritySystemContext`，存在时出现)
 *     2..N-2: 已提交的 recentTurns 与本轮 user 输入（随轮次只追加不回改）
 *   [动态尾部区]
 *     N-1: system = `dynamicSystemContext`（workingCanvas + pragmaticTelemetry + StanceFrame + verifiedFacts）
 *
 * 断言三项硬契约：
 * 1. 相邻轮次的 `tools` JSON 100% 字节一致；
 * 2. 第 N 轮的稳定前缀区（`messages.slice(0, -1)`）100% 成为第 N+1 轮 `messages` 的精确字节前缀；
 * 3. 稳定前缀区严禁渗入动态时间戳、语用遥测计数器、画布正文或 StanceFrame 内部标记。
 */
export function assertPrefixStable(
  capturedTalkerPayloads: readonly RawRequestPayloadEvent[],
  options: {
    readonly expectedPersonaPrefix: string;
    readonly expectedPriorityRule?: string;
    readonly forbiddenInPrefixPatterns?: readonly RegExp[];
  },
): void {
  expect(capturedTalkerPayloads.length).toBeGreaterThanOrEqual(2);

  const defaultForbidden: readonly RegExp[] = [
    /# 工作记忆画布/,
    /# 客观语用遥测/,
    /# 当前表达决策/,
    /# 最新 MindState/,
    /stateVersion=/,
    /turnId=/,
    /mentionsInLast3h/,
    ...(options.forbiddenInPrefixPatterns ?? []),
  ];

  for (let i = 0; i < capturedTalkerPayloads.length; i += 1) {
    const current = capturedTalkerPayloads[i]!;
    expect(current.messages.length).toBeGreaterThanOrEqual(2);

    // 动态尾部必须是最后一条 system 消息
    const tail = current.messages.at(-1);
    expect(tail?.["role"]).toBe("system");
    expect(String(tail?.["content"] ?? "")).toContain("# 当前表达决策");

    // 稳定前缀首条必须是静态 persona
    const prefix = current.messages.slice(0, -1);
    expect(prefix[0]).toEqual({
      role: "system",
      content: options.expectedPersonaPrefix,
    });

    // 若存在 Priority 护栏，必须紧跟静态 persona 位于 index=1
    if (options.expectedPriorityRule !== undefined) {
      expect(prefix[1]?.["role"]).toBe("system");
      expect(String(prefix[1]?.["content"] ?? "")).toContain(options.expectedPriorityRule);
    }

    // 稳定前缀内绝不允许出现动态尾部字段或遥测计数器
    const prefixJson = JSON.stringify(prefix);
    for (const pattern of defaultForbidden) {
      expect(prefixJson).not.toMatch(pattern);
    }

    // 相邻轮次校验：tools 100% 字节一致 + 前一轮稳定前缀 100% 成为下一轮消息数组精确字节前缀
    if (i > 0) {
      const prev = capturedTalkerPayloads[i - 1]!;
      expect(JSON.stringify(current.tools)).toBe(JSON.stringify(prev.tools));

      const prevPrefix = prev.messages.slice(0, -1);
      const currCorrespondingPrefix = current.messages.slice(0, prevPrefix.length);
      expect(JSON.stringify(currCorrespondingPrefix)).toBe(JSON.stringify(prevPrefix));
    }
  }
}

function queryRowCount(db: MemoryDatabase, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt?: number } | undefined;
  return Number(row?.cnt ?? 0);
}

describe("A1: 全异常工况下的字节级 Prefix-Cache 不变性契约", () => {
  const scopes: EffectScope[] = [];

  afterEach(async () => {
    for (const scope of scopes.splice(0)) {
      await scope.dispose("test-cleanup");
    }
  });

  /** 构造完整的内存态 Kernel + SpeechGate + MemorySidecar + RawRequestPayloadObserver 测试栈。 */
  async function createContractHarness(options: {
    readonly sessionId: string;
    readonly persona?: string;
    readonly priorityRule?: string;
    readonly gateway?: MockChannelGateway;
    readonly onStructured: FakeStructuredHandler;
    readonly onToolPlan?: FakeToolPlanHandler;
    readonly onStreamChat: FakeStreamHandler;
    readonly onEmbed?: FakeEmbedHandler;
    readonly recallDelayMs?: () => number;
    readonly onStep0Fallback?: (error: unknown) => void;
    readonly onEmbeddingError?: (error: unknown) => void;
    readonly onRecalled?: (mode: string) => void;
  }) {
    const scope = new EffectScope(`prefix-cache:${options.sessionId}`);
    scopes.push(scope);

    const persona = options.persona ?? "STATIC_PERSONA_PREFIX_V2_1";
    const capturedTalkerPayloads: RawRequestPayloadEvent[] = [];
    const errors: unknown[] = [];

    const llm = new FakeLlmClient({
      onStructured: options.onStructured,
      ...(options.onToolPlan !== undefined ? { onToolPlan: options.onToolPlan } : {}),
      onStreamChat: options.onStreamChat,
      ...(options.onEmbed !== undefined ? { onEmbed: options.onEmbed } : {}),
      onRawRequestPayload: (event) => {
        if (event.profile === "talker_chat") {
          capturedTalkerPayloads.push(event);
        }
      },
    });

    const db = new MemoryDatabase(":memory:");
    const sidecar = new MemorySidecar({
      database: db.raw,
      llmClient: llm,
      extractionSignal: scope.signal,
      onExtractionError: (err) => {
        options.onEmbeddingError?.(err);
      },
    });
    scope.onDispose("memory-db", () => {
      sidecar.dispose();
      db.close();
    });

    if (options.priorityRule !== undefined) {
      sidecar.priorityRules.addRule({
        sessionId: options.sessionId,
        ruleText: options.priorityRule,
        source: "USER_EXPLICIT",
      });
    }

    const eventLog = new MemoryEventLog();
    const mindStates = new MemoryStateStore();
    const registry = new DefaultCapabilityRegistry();
    await registry.loadManifestFromYaml(capabilitiesPath);

    const localExecutor = new LocalTsExecutor();
    const recallExecutor = new MemoryRecallExecutor({
      coldStore: sidecar.coldStore,
      resolveSessionId: () => options.sessionId,
      onRecalled: (sid, payload) => {
        options.onRecalled?.(payload.mode);
        sidecar.recordExplicitRecall(sid, payload);
      },
    });
    localExecutor.register(
      MEMORY_RECALL_HANDLER_KEY,
      async (input) => {
        const delayMs = options.recallDelayMs?.() ?? 0;
        if (delayMs > 0) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, delayMs);
            input.signal.addEventListener("abort", () => {
              clearTimeout(timer);
              reject(input.signal.reason);
            }, { once: true });
          });
        }
        return await recallExecutor.runLocalHandler(input);
      },
      MEMORY_RECALL_TOOLS,
    );
    registry.registerExecutor("local_ts", localExecutor);
    registry.registerProjector(MEMORY_RECALL_CAP_ID, new MemoryRecallProjector());
    registry.registerSidecar(sidecar);

    const workers = new DefaultWorkerPool(registry, { parentScope: scope });
    const orchestrator = new DefaultSlowOrchestrator(llm, registry, workers);
    const gateway = options.gateway ?? new MockChannelGateway({ modality: "text", idlePushThresholdMs: 15_000 });
    const talker = new LlmTalker({ client: llm, cacheableSystemPrefix: persona });

    let gate: DefaultSpeechGate;
    const sink: KernelEventSink = {
      onStanceReady: (input) => gate.onStanceFrame(input),
      onMindStateUpdated: (input) => gate.onMindStateUpdated(input),
    };
    const kernel = new DefaultSilentKernel({
      eventLog,
      mindStates,
      step0: new DefaultStep0Router(llm, {
        ...(options.onStep0Fallback !== undefined ? { onFallback: options.onStep0Fallback } : {}),
      }),
      orchestrator,
      registry,
      sink,
      onBackgroundError: (err) => errors.push(err),
    });
    gate = new DefaultSpeechGate({
      gateway,
      talker,
      // 传入足够大的 recentTurns 窗口以验证完整多轮前缀严格单调追加。
      recentTurns: (sid) => eventLog.listRecentTurns(sid, 20),
      onBotSpoke: (delivery) => kernel.handleBotSpoke(delivery),
      onError: (err) => errors.push(err),
      parentScope: scope,
    });

    const botSpokenTexts = async (): Promise<readonly string[]> =>
      (await eventLog.replay(options.sessionId))
        .filter((e): e is Extract<typeof e, { type: "BOT_SPOKE" }> => e.type === "BOT_SPOKE")
        .map((e) => e.actualSpokenText);

    return {
      scope,
      db,
      sidecar,
      eventLog,
      mindStates,
      kernel,
      gate,
      gateway,
      persona,
      capturedTalkerPayloads,
      errors,
      botSpokenTexts,
    };
  }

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
            canvasEdits: [{ op: "replace", oldText: "喜欢手冲耶加雪菲", newText: "喜欢手冲耶加雪菲" }],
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
    await waitUntil(() => (h.sidecar.canvasManager.getCurrentSnapshot(sessionId)?.canvasVersion ?? 0) === 1);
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
    await waitUntil(() => (h.sidecar.canvasManager.getCurrentSnapshot(sessionId)?.canvasVersion ?? 0) === 2);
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
              actionsToSpawn: [{
                actionId: "recall-slow-bridge",
                capId: "memory_recall",
                intent: "回忆用户的咖啡偏好",
                triggerEvidence: "我平时喝什么咖啡",
              }],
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
              actionsToSpawn: [{
                actionId: "recall-embed-fallback",
                capId: "memory_recall",
                intent: "回忆用户的露营装备",
                triggerEvidence: "我那顶帐篷是什么牌子",
              }],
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

describe("V2.2: 同模型 Cache-Safe Fork 与前台 Epoch 整块翻页字节级契约", () => {
  const scopes: EffectScope[] = [];

  afterEach(async () => {
    for (const scope of scopes.splice(0)) {
      await scope.dispose("v2-2-test-cleanup");
    }
  });

  const sharedTalkerTools: readonly LlmToolDefinition[] = [
    {
      name: "recall_memories",
      description: "Search immutable cold-store memories",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    },
  ];

  it("契约 1：Fork 与父 Talker 的 tools 及第 N 轮稳定前缀 100% 字节一致，Fork 响应零污染，并发水位线翻页正确保留 overlap 与新消息", async () => {
    const sessionId = "v22-fork-epoch-ok";
    const scope = new EffectScope(`v22:${sessionId}`);
    scopes.push(scope);

    const persona = "STATIC_PERSONA_PREFIX_V2_2_EPOCH_FORK";
    const priorityRule = "永久硬约束：绝不推荐含花生的食谱";
    const FORK_SENTINEL = "FORK_INTERNAL_JSON_MUST_NEVER_LEAK_INTO_CHAT";

    const capturedPayloads: RawRequestPayloadEvent[] = [];
    const errors: unknown[] = [];

    // 用可控 Promise 暂停后台 Fork 整理，精确制造“翻页进行中用户继续发来新消息”的并发窗口。
    let releaseFork: (() => void) | undefined;
    let forkStarted = false;
    let forkCompleted = false;

    const llm = new FakeLlmClient({
      onRawRequestPayload: (event) => {
        if (event.profile === "talker_chat") {
          capturedPayloads.push(event);
        }
      },
      onStructured: (req) => {
        if (req.schemaName === "step0_decision") {
          return { posture: "DIRECT", intentNature: "CHAT_OR_VENT" };
        }
        return { canvasEdits: [], referencedNodeIdsToAdd: [], archiveNodes: [], annotateNodes: [] };
      },
      onStreamChat: (req) => {
        const lastContent = req.messages.at(-1)?.content ?? "";
        if (lastContent.includes("[INTERNAL MEMORY CONSOLIDATION — CACHE-SAFE FORK]")) {
          forkStarted = true;
          return (async function* () {
            await new Promise<void>((resolve) => {
              releaseFork = resolve;
            });
            yield JSON.stringify({
              canvasEdits: [{ op: "append", newText: `## Epoch 1 总结\n- 偏好手冲耶加雪菲 (${FORK_SENTINEL})` }],
              referencedNodeIdsToAdd: [],
              archiveNodes: [],
              annotateNodes: [],
            });
          })();
        }
        return [`主回复：${lastContent.slice(0, 16)}`];
      },
    });

    const db = new MemoryDatabase(":memory:");
    const sidecar = new MemorySidecar({
      database: db.raw,
      llmClient: llm,
      consolidationStrategy: "talker_cache_safe_fork",
      extractionSignal: scope.signal,
    });
    scope.onDispose("v22-db", () => {
      sidecar.dispose();
      db.close();
    });
    sidecar.priorityRules.addRule({
      sessionId,
      ruleText: priorityRule,
      source: "USER_EXPLICIT",
    });

    const forkConsolidator = new CacheSafeForkConsolidator({
      llmClient: llm,
      canvasManager: sidecar.canvasManager,
      coldStore: sidecar.coldStore,
      database: db,
      signal: scope.signal,
    });

    // 4 轮触发评估，overlap=2；每轮文本等长，evict=2 轮、keep=2 轮 => G_save = 16*S > C_rewrite = 10*S，第 4 轮必放行翻页。
    const epochController = new EpochFlipController({
      config: {
        epochFlipTurns: 4,
        epochFlipTokens: 100_000,
        epochHardCeilingTokens: 200_000,
        epochOverlapTurns: 2,
        epochCostHorizonTurns: 16,
        cacheWriteReadRatio: 10,
      },
    });

    const eventLog = new MemoryEventLog();
    const mindStates = new MemoryStateStore();
    const registry = new DefaultCapabilityRegistry();
    await registry.loadManifestFromYaml(capabilitiesPath);
    registry.registerSidecar(sidecar);

    const workers = new DefaultWorkerPool(registry, { parentScope: scope });
    const orchestrator = new DefaultSlowOrchestrator(llm, registry, workers);
    const gateway = new MockChannelGateway({ modality: "text", idlePushThresholdMs: 15_000 });
    const talker = new LlmTalker({
      client: llm,
      cacheableSystemPrefix: persona,
      tools: sharedTalkerTools,
    });

    let gate: DefaultSpeechGate;
    const sink: KernelEventSink = {
      onStanceReady: (input) => gate.onStanceFrame(input),
      onMindStateUpdated: (input) => gate.onMindStateUpdated(input),
    };
    const kernel = new DefaultSilentKernel({
      eventLog,
      mindStates,
      step0: new DefaultStep0Router(llm),
      orchestrator,
      registry,
      sink,
      consolidationStrategy: "talker_cache_safe_fork",
      epochController,
      consolidationSignal: scope.signal,
      onForkConsolidate: async (trigger) => {
        const committedTurns = epochController.getCommittedRecentTurnsUpTo(
          trigger.sessionId,
          trigger.flipWatermarkTurnId,
        );
        const stablePrefix = talker.buildStablePrefix(trigger.mindState, committedTurns);
        const result = await forkConsolidator.consolidate({
          sessionId: trigger.sessionId,
          stablePrefix,
          triggerSeq: trigger.botSpokeSeqId,
          ...(trigger.signal !== undefined ? { signal: trigger.signal } : {}),
        });
        forkCompleted = true;
        return {
          forkOk: result.ok,
          v2Projection: sidecar.getSessionProjection(trigger.sessionId),
        };
      },
      onBackgroundError: (err) => errors.push(err),
    });
    gate = new DefaultSpeechGate({
      gateway,
      talker,
      recentTurns: (sid) => epochController.getActiveRecentTurns(sid),
      onBotSpoke: (delivery) => kernel.handleBotSpoke(delivery),
      onError: (err) => errors.push(err),
      parentScope: scope,
    });

    const botSpokenEvents = async () =>
      (await eventLog.replay(sessionId)).filter(
        (e): e is Extract<typeof e, { type: "BOT_SPOKE" }> => e.type === "BOT_SPOKE",
      );

    // 连续跑 4 轮对话，前 4 轮处于 Epoch 0 内，第 4 轮落账后触发 Epoch 翻页 + 趁热 Fork 整理。
    for (let i = 1; i <= 4; i += 1) {
      await kernel.handleUserInput({
        sessionId,
        turnId: `t${i}`,
        userText: `第${i}轮对话内容：今天聊一下手冲咖啡豆的产区与烘焙风味记录编号${i}`,
        modality: "text",
      });
      await waitUntil(async () => (await botSpokenEvents()).length >= i);
    }

    // 等待后台 Fork 请求发出并暂停在可控栅栏处
    await waitUntil(() => forkStarted);
    expect(epochController.getSessionSnapshot(sessionId).inFlightFlip?.flipWatermarkTurnId).toBe("t4");

    // 断言 1 & 2：捕获的父 Talker 第 4 轮载荷与紧随其后的 Fork 载荷字节级对齐
    const parentTurn4Payload = capturedPayloads[3]!;
    const forkPayload = capturedPayloads.find((p) =>
      String(p.messages.at(-1)?.["content"] ?? "").includes("[INTERNAL MEMORY CONSOLIDATION — CACHE-SAFE FORK]"),
    );
    expect(forkPayload).toBeDefined();
    // 1) tools 100% 字节一致
    expect(JSON.stringify(forkPayload!.tools)).toBe(JSON.stringify(parentTurn4Payload.tools));
    expect(forkPayload!.tools.length).toBe(1);
    // 2) 父 Talker 第 4 轮稳定前缀（messages.slice(0, -1)）100% 成为 Fork 请求的精确字节前缀
    const parentTurn4StablePrefix = parentTurn4Payload.messages.slice(0, -1);
    expect(JSON.stringify(forkPayload!.messages.slice(0, parentTurn4StablePrefix.length))).toBe(
      JSON.stringify(parentTurn4StablePrefix),
    );
    // 且 Fork 紧随其后包含第 4 轮刚提交的 assistant 回复，末尾仅追加 1 条 user 整理消息
    expect(forkPayload!.messages[parentTurn4StablePrefix.length]?.["role"]).toBe("assistant");
    expect(forkPayload!.messages.length).toBe(parentTurn4StablePrefix.length + 2);
    expect(forkPayload!.messages.at(-1)?.["role"]).toBe("user");
    expect(forkPayload!.bodyJson).not.toContain("response_format");

    // 翻页进行期间，用户并发发送第 5 轮新消息（位于 flipWatermarkTurnId="t4" 之后）
    await kernel.handleUserInput({
      sessionId,
      turnId: "t5",
      userText: "第5轮并发新消息：请务必完整保留我刚发来的这条消息",
      modality: "text",
    });
    await waitUntil(async () => (await botSpokenEvents()).length >= 5);

    // 放行后台 Fork 整理落盘并完成水位线裁切
    releaseFork?.();
    await waitUntil(() => forkCompleted && epochController.getSessionSnapshot(sessionId).inFlightFlip === undefined);

    // 断言 3：Fork 响应绝不进入 EventLog（BOT_SPOKE 严格 5 条且不含任何 Fork JSON）
    const allBotSpoken = await botSpokenEvents();
    expect(allBotSpoken).toHaveLength(5);
    expect(JSON.stringify(allBotSpoken)).not.toContain(FORK_SENTINEL);
    expect(JSON.stringify(allBotSpoken)).not.toContain("canvasEdits");

    // 断言 4：Epoch 翻页后精确保留 overlap=2 桥接轮（t3, t4）+ 水位线后并发新轮（t5），裁掉 t1, t2
    expect(epochController.getCommittedTurns(sessionId).map((t) => t.turnId)).toEqual(["t3", "t4", "t5"]);
    expect(sidecar.canvasManager.getCurrentSnapshot(sessionId)?.canvasVersion).toBe(1);

    // 再发第 6 轮验证：第 6 轮 Talker 稳定前缀中绝不混入 Fork 响应文本，同时保留 t3, t4, t5
    await kernel.handleUserInput({
      sessionId,
      turnId: "t6",
      userText: "第6轮继续对话，验证新 Epoch 窗口干净",
      modality: "text",
    });
    await waitUntil(async () => (await botSpokenEvents()).length >= 6);

    const turn6TalkerPayload = capturedPayloads.at(-1)!;
    const turn6StablePrefixJson = JSON.stringify(turn6TalkerPayload.messages.slice(0, -1));
    expect(turn6StablePrefixJson).not.toContain(FORK_SENTINEL);
    expect(turn6StablePrefixJson).not.toContain("第1轮对话内容");
    expect(turn6StablePrefixJson).toContain("第3轮对话内容");
    expect(turn6StablePrefixJson).toContain("第4轮对话内容");
    expect(turn6StablePrefixJson).toContain("第5轮并发新消息");
    expect(errors).toEqual([]);
  });

  it("契约 2：Fork 整理失败/中断时严格 Fail-Closed（不裁窗、不更新债务、SQLite 零脏写）", async () => {
    const sessionId = "v22-fork-epoch-fail-closed";
    const scope = new EffectScope(`v22:${sessionId}`);
    scopes.push(scope);

    const errors: unknown[] = [];
    let forkAttempted = false;

    const llm = new FakeLlmClient({
      onStructured: (req) => {
        if (req.schemaName === "step0_decision") {
          return { posture: "DIRECT", intentNature: "CHAT_OR_VENT" };
        }
        return { canvasEdits: [], referencedNodeIdsToAdd: [], archiveNodes: [], annotateNodes: [] };
      },
      onStreamChat: (req) => {
        const lastContent = req.messages.at(-1)?.content ?? "";
        if (lastContent.includes("[INTERNAL MEMORY CONSOLIDATION — CACHE-SAFE FORK]")) {
          forkAttempted = true;
          // 故意返回损坏的非 JSON 文本触发校验失败
          return ["MALFORMED_NON_JSON_FORK_OUTPUT_SHOULD_FAIL_CLOSED"];
        }
        return [`正常回复(${req.messages.length})`];
      },
    });

    const db = new MemoryDatabase(":memory:");
    const sidecar = new MemorySidecar({
      database: db.raw,
      llmClient: llm,
      consolidationStrategy: "talker_cache_safe_fork",
      extractionSignal: scope.signal,
    });
    scope.onDispose("v22-db-fail", () => {
      sidecar.dispose();
      db.close();
    });

    // 预先写入种子画布 v1 作为基线
    sidecar.canvasManager.applyEdits({
      sessionId,
      edits: [{ op: "append", newText: "## 基线记录\n- 住在深圳" }],
      triggerReason: "seed",
      triggerSeq: 1,
    });
    const snapshotsBefore = queryRowCount(db, "working_canvas_snapshots");
    const chaptersBefore = queryRowCount(db, "working_canvas_chapters");
    const nodesBefore = queryRowCount(db, "memory_nodes");

    const forkConsolidator = new CacheSafeForkConsolidator({
      llmClient: llm,
      canvasManager: sidecar.canvasManager,
      coldStore: sidecar.coldStore,
      database: db,
      signal: scope.signal,
    });

    const epochController = new EpochFlipController({
      config: {
        epochFlipTurns: 4,
        epochFlipTokens: 100_000,
        epochHardCeilingTokens: 200_000,
        epochOverlapTurns: 2,
        epochCostHorizonTurns: 16,
        cacheWriteReadRatio: 10,
      },
    });

    const eventLog = new MemoryEventLog();
    const mindStates = new MemoryStateStore();
    const registry = new DefaultCapabilityRegistry();
    await registry.loadManifestFromYaml(capabilitiesPath);
    registry.registerSidecar(sidecar);

    const workers = new DefaultWorkerPool(registry, { parentScope: scope });
    const orchestrator = new DefaultSlowOrchestrator(llm, registry, workers);
    const gateway = new MockChannelGateway({ modality: "text", idlePushThresholdMs: 15_000 });
    const talker = new LlmTalker({
      client: llm,
      cacheableSystemPrefix: "STATIC_PERSONA_FAIL_CLOSED",
      tools: sharedTalkerTools,
    });

    let gate: DefaultSpeechGate;
    const sink: KernelEventSink = {
      onStanceReady: (input) => gate.onStanceFrame(input),
      onMindStateUpdated: (input) => gate.onMindStateUpdated(input),
    };
    const kernel = new DefaultSilentKernel({
      eventLog,
      mindStates,
      step0: new DefaultStep0Router(llm),
      orchestrator,
      registry,
      sink,
      consolidationStrategy: "talker_cache_safe_fork",
      epochController,
      consolidationSignal: scope.signal,
      onForkConsolidate: async (trigger) => {
        const committedTurns = epochController.getCommittedRecentTurnsUpTo(
          trigger.sessionId,
          trigger.flipWatermarkTurnId,
        );
        const stablePrefix = talker.buildStablePrefix(trigger.mindState, committedTurns);
        const result = await forkConsolidator.consolidate({
          sessionId: trigger.sessionId,
          stablePrefix,
          triggerSeq: trigger.botSpokeSeqId,
          ...(trigger.signal !== undefined ? { signal: trigger.signal } : {}),
        });
        return {
          forkOk: result.ok,
          v2Projection: sidecar.getSessionProjection(trigger.sessionId),
        };
      },
      onBackgroundError: (err) => errors.push(err),
    });
    gate = new DefaultSpeechGate({
      gateway,
      talker,
      recentTurns: (sid) => epochController.getActiveRecentTurns(sid),
      onBotSpoke: (delivery) => kernel.handleBotSpoke(delivery),
      onError: (err) => errors.push(err),
      parentScope: scope,
    });

    const botSpokenCount = async () =>
      (await eventLog.replay(sessionId)).filter((e) => e.type === "BOT_SPOKE").length;

    for (let i = 1; i <= 4; i += 1) {
      await kernel.handleUserInput({
        sessionId,
        turnId: `f${i}`,
        userText: `第${i}轮失败回退测试消息：记录一段足够长的文本用于触发门控评估`,
        modality: "text",
      });
      await waitUntil(async () => (await botSpokenCount()) >= i);
    }

    await waitUntil(() => forkAttempted && epochController.getSessionSnapshot(sessionId).inFlightFlip === undefined);

    // Fail-Closed 强断言：原 4 轮窗口 100% 不裁切、债务为 0、SQLite 零脏写、inFlightFlip 已释放
    expect(epochController.getCommittedTurns(sessionId).map((t) => t.turnId)).toEqual(["f1", "f2", "f3", "f4"]);
    const snap = epochController.getSessionSnapshot(sessionId);
    expect(snap.unpaidCacheDebt).toBe(0);
    expect(snap.flipCount).toBe(0);
    expect(snap.failedFlipCount).toBe(1);
    expect(queryRowCount(db, "working_canvas_snapshots")).toBe(snapshotsBefore);
    expect(queryRowCount(db, "working_canvas_chapters")).toBe(chaptersBefore);
    expect(queryRowCount(db, "memory_nodes")).toBe(nodesBefore);
    expect(errors).toEqual([]);
  });
});
