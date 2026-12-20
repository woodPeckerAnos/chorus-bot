import { fileURLToPath } from "node:url";
import { expect } from "vitest";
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
import {
  FakeLlmClient,
  type FakeEmbedHandler,
  type FakeStreamHandler,
  type FakeStructuredHandler,
  type FakeToolPlanHandler,
  type RawRequestPayloadEvent,
} from "@chorus-bot/llm";
import {
  MEMORY_RECALL_CAP_ID,
  MEMORY_RECALL_HANDLER_KEY,
  MEMORY_RECALL_TOOLS,
  MemoryDatabase,
  MemoryRecallExecutor,
  MemoryRecallProjector,
  MemorySidecar,
} from "@chorus-bot/plugin-memory";
import { DefaultSpeechRunner, LlmTalker } from "@chorus-bot/speech";
import { MockChannelGateway } from "@chorus-bot/speech/testing";
import { MemoryEventLog, MemoryStateStore } from "@chorus-bot/store";

export const capabilitiesPath = fileURLToPath(
  new URL("../../../config/capabilities.yaml", import.meta.url),
);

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
    // 新 Talker 的动态尾部以 SpeechDirective 为标记；前缀字节稳定断言本身保持不变。
    expect(String(tail?.["content"] ?? "")).toContain("# 发言模式：");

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

export function queryRowCount(db: MemoryDatabase, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as
    | { cnt?: number }
    | undefined;
  return Number(row?.cnt ?? 0);
}

/** 构造完整的内存态 Kernel + SpeechGate + MemorySidecar + RawRequestPayloadObserver 测试栈。 */
export function makeContractHarness(scopes: EffectScope[]) {
  return async function createContractHarness(options: {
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
    registry.registerSidecar(sidecar);

    const workers = new DefaultWorkerPool(registry, { parentScope: scope });
    const orchestrator = new DefaultSlowOrchestrator(llm, registry, workers);
    const gateway =
      options.gateway ?? new MockChannelGateway({ modality: "text", idlePushThresholdMs: 15_000 });
    const talker = new LlmTalker({ client: llm, cacheableSystemPrefix: persona });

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
      decisionGate: new LegacyStep0DecisionGate(
        new DefaultStep0Router(llm, {
          ...(options.onStep0Fallback !== undefined ? { onFallback: options.onStep0Fallback } : {}),
        }),
        registry,
      ),
      turnLimits: { stallPulseMs: 20 },
      orchestrator,
      registry,
      sink,
      onBackgroundError: (err) => errors.push(err),
    });
    gate = new DefaultSpeechRunner({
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
  };
}
