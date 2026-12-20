import { afterEach, describe, expect, it } from "vitest";
import { DefaultCapabilityRegistry, DefaultWorkerPool } from "@chorus-bot/capabilities";
import { EffectScope } from "@chorus-bot/contracts";
import {
  DefaultSilentKernel,
  DefaultSlowOrchestrator,
  DefaultStep0Router,
  LegacyStep0DecisionGate,
  EpochFlipController,
  type KernelEventSink,
} from "@chorus-bot/kernel";
import {
  FakeLlmClient,
  type LlmToolDefinition,
  type RawRequestPayloadEvent,
} from "@chorus-bot/llm";
import {
  CacheSafeForkConsolidator,
  MemoryDatabase,
  MemorySidecar,
} from "@chorus-bot/plugin-memory";
import { DefaultSpeechRunner, LlmTalker } from "@chorus-bot/speech";
import { MockChannelGateway } from "@chorus-bot/speech/testing";
import { MemoryEventLog, MemoryStateStore } from "@chorus-bot/store";
import { waitUntil } from "../helpers/harness.js";
import { capabilitiesPath, queryRowCount } from "./helpers.js";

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
              canvasEdits: [
                { op: "append", newText: `## Epoch 1 总结\n- 偏好手冲耶加雪菲 (${FORK_SENTINEL})` },
              ],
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
    gate = new DefaultSpeechRunner({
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
    expect(epochController.getSessionSnapshot(sessionId).inFlightFlip?.flipWatermarkTurnId).toBe(
      "t4",
    );

    // 断言 1 & 2：捕获的父 Talker 第 4 轮载荷与紧随其后的 Fork 载荷字节级对齐
    const parentTurn4Payload = capturedPayloads[3]!;
    const forkPayload = capturedPayloads.find((p) =>
      String(p.messages.at(-1)?.["content"] ?? "").includes(
        "[INTERNAL MEMORY CONSOLIDATION — CACHE-SAFE FORK]",
      ),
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
    await waitUntil(
      () =>
        forkCompleted && epochController.getSessionSnapshot(sessionId).inFlightFlip === undefined,
    );

    // 断言 3：Fork 响应绝不进入 EventLog（BOT_SPOKE 严格 5 条且不含任何 Fork JSON）
    const allBotSpoken = await botSpokenEvents();
    expect(allBotSpoken).toHaveLength(5);
    expect(JSON.stringify(allBotSpoken)).not.toContain(FORK_SENTINEL);
    expect(JSON.stringify(allBotSpoken)).not.toContain("canvasEdits");

    // 断言 4：Epoch 翻页后精确保留 overlap=2 桥接轮（t3, t4）+ 水位线后并发新轮（t5），裁掉 t1, t2
    expect(epochController.getCommittedTurns(sessionId).map((t) => t.turnId)).toEqual([
      "t3",
      "t4",
      "t5",
    ]);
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
    gate = new DefaultSpeechRunner({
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

    await waitUntil(
      () =>
        forkAttempted && epochController.getSessionSnapshot(sessionId).inFlightFlip === undefined,
    );

    // Fail-Closed 强断言：原 4 轮窗口 100% 不裁切、债务为 0、SQLite 零脏写、inFlightFlip 已释放
    expect(epochController.getCommittedTurns(sessionId).map((t) => t.turnId)).toEqual([
      "f1",
      "f2",
      "f3",
      "f4",
    ]);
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
