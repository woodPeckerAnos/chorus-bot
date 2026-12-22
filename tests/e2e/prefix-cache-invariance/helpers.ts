/**
 * Prefix-Cache 字节级不变性 E2E 辅助工具（适配 FreehandExecutiveLoop + DecoupledSpeechQueue）。
 *
 * 校验两条核心前缀缓存不变性：
 * 1. **主循环 + 变体 A Fork 前缀不变性**：相邻步进中 `tools: [BASH_TOOL]` 字节一致，
 *    Epoch 内消息数组严格只追加不回改；Fork 整理完整复刻主循环热前缀（含 `tools`、
 *    相同 `disableReasoning`、相同 `prompt_cache_key`/`session_id`，严禁 `tool_choice: "none"`）；
 * 2. **独立 Talker 前缀不变性**：`system(persona) → system(priority) → recentTurns` 逐轮严格追加，
 *    动态情绪槽位、发言指令、动态世界书只落入尾部 `dynamicSystemContext`。
 */
import { expect } from "vitest";
import { EffectScope } from "@chorus-bot/contracts";
import {
  EpochFlipController,
  FreehandExecutiveLoop,
  type EpochFlipConfigInput,
} from "@chorus-bot/kernel";
import {
  FakeLlmClient,
  type FakeStreamCompletionHandler,
  type FakeStreamHandler,
  type RawRequestPayloadEvent,
} from "@chorus-bot/llm";
import {
  CacheSafeForkConsolidator,
  MemoryDatabase,
  MemorySidecar,
} from "@chorus-bot/plugin-memory";
import { DecoupledSpeechQueue, LlmTalker } from "@chorus-bot/speech";
import { MockChannelGateway } from "@chorus-bot/speech/testing";
import { MemoryEventLog, MemoryStateStore } from "@chorus-bot/store";

export function queryRowCount(db: MemoryDatabase, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as
    | { cnt?: number }
    | undefined;
  return Number(row?.cnt ?? 0);
}

/** 校验独立 Talker 相邻轮次稳定前缀 100% 字节一致。 */
export function assertTalkerPrefixStable(
  capturedTalkerPayloads: readonly RawRequestPayloadEvent[],
  options: {
    readonly expectedPersonaPrefix: string;
    readonly expectedPriorityRule?: string;
  },
): void {
  expect(capturedTalkerPayloads.length).toBeGreaterThanOrEqual(2);
  for (let i = 0; i < capturedTalkerPayloads.length; i += 1) {
    const current = capturedTalkerPayloads[i]!;
    expect(current.messages.length).toBeGreaterThanOrEqual(2);
    const tail = current.messages.at(-1);
    expect(tail?.["role"]).toBe("system");
    expect(String(tail?.["content"] ?? "")).toContain("# 本次发言指令");

    const prefix = current.messages.slice(0, -1);
    expect(prefix[0]).toEqual({ role: "system", content: options.expectedPersonaPrefix });
    if (options.expectedPriorityRule !== undefined) {
      expect(prefix[1]?.["role"]).toBe("system");
      expect(String(prefix[1]?.["content"] ?? "")).toContain(options.expectedPriorityRule);
    }

    if (i > 0) {
      const prev = capturedTalkerPayloads[i - 1]!;
      const prevPrefix = prev.messages.slice(0, -1);
      expect(JSON.stringify(current.messages.slice(0, prevPrefix.length))).toBe(
        JSON.stringify(prevPrefix),
      );
    }
  }
}

/** 校验主循环同一 Epoch 内多步请求严格只追加（Append-Only），前一步消息数组 100% 成为下一步前缀。 */
export function assertExecutiveEpochAppendOnly(
  capturedExecutivePayloads: readonly RawRequestPayloadEvent[],
): void {
  expect(capturedExecutivePayloads.length).toBeGreaterThanOrEqual(2);
  for (let i = 1; i < capturedExecutivePayloads.length; i += 1) {
    const prev = capturedExecutivePayloads[i - 1]!;
    const curr = capturedExecutivePayloads[i]!;
    expect(JSON.stringify(curr.tools)).toBe(JSON.stringify(prev.tools));
    expect(curr.disableReasoning).toBe(prev.disableReasoning);
    expect(curr.headers?.["prompt_cache_key"]).toBe(prev.headers?.["prompt_cache_key"]);
    expect(curr.headers?.["session_id"]).toBe(prev.headers?.["session_id"]);
    expect(JSON.stringify(curr.messages.slice(0, prev.messages.length))).toBe(
      JSON.stringify(prev.messages),
    );
  }
}

export function makeExecutivePrefixHarness(scopes: EffectScope[]) {
  return async function createHarness(options: {
    readonly sessionId: string;
    readonly persona?: string;
    readonly priorityRule?: string;
    readonly disableReasoning?: boolean;
    readonly epochConfig?: EpochFlipConfigInput;
    readonly onStreamCompletion?: FakeStreamCompletionHandler;
    readonly onStreamChat: FakeStreamHandler;
  }) {
    const scope = new EffectScope(`prefix-cache:${options.sessionId}`);
    scopes.push(scope);

    const persona = options.persona ?? "STATIC_PERSONA_PREFIX_V2_2";
    const capturedExecutivePayloads: RawRequestPayloadEvent[] = [];
    const capturedTalkerPayloads: RawRequestPayloadEvent[] = [];
    const capturedForkPayloads: RawRequestPayloadEvent[] = [];

    let callSeq = 0;
    const llm = new FakeLlmClient({
      onStreamCompletion:
        options.onStreamCompletion ??
        (() => ({
          reasoningContent: `step ${++callSeq} thought`,
          toolCalls: [
            {
              id: `tc_${callSeq}`,
              name: "bash",
              arguments: {
                command: `chorus speak --intent "回复第${callSeq}轮" --facts "已核实" --yield`,
              },
            },
          ],
          usage: { inputTokens: 2000, outputTokens: 60, cachedPromptTokens: 1800 },
        })),
      onStreamChat: options.onStreamChat,
      onRawRequestPayload: (event) => {
        const lastContent = String(event.messages.at(-1)?.["content"] ?? "");
        if (lastContent.includes("[INTERNAL MEMORY CONSOLIDATION — CACHE-SAFE FORK]")) {
          capturedForkPayloads.push(event);
        } else if (event.profile === "talker_chat") {
          capturedTalkerPayloads.push(event);
        } else if (event.profile === "slow_planner") {
          capturedExecutivePayloads.push(event);
        }
      },
    });

    const db = new MemoryDatabase(":memory:");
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

    if (options.priorityRule !== undefined) {
      sidecar.priorityRules.addRule({
        sessionId: options.sessionId,
        ruleText: options.priorityRule,
        source: "USER_EXPLICIT",
      });
    }

    const forkConsolidator = new CacheSafeForkConsolidator({
      llmClient: llm,
      canvasManager: sidecar.canvasManager,
      coldStore: sidecar.coldStore,
      database: db,
      signal: scope.signal,
    });
    const epochController = new EpochFlipController(
      options.epochConfig === undefined ? undefined : { config: options.epochConfig },
    );
    const eventLog = new MemoryEventLog();
    const mindStates = new MemoryStateStore();
    const gateway = new MockChannelGateway({ modality: "text" });
    const talker = new LlmTalker({ client: llm, cacheableSystemPrefix: persona });
    const speechQueue = new DecoupledSpeechQueue({
      gateway,
      talker,
      recentTurns: (sid) => eventLog.listRecentTurns(sid, 20),
      onBotSpoke: async (delivery) => {
        await eventLog.append({
          type: "BOT_SPOKE",
          eventId: `bot:${delivery.turnId}:${Date.now()}`,
          sessionId: delivery.sessionId,
          timestamp: new Date().toISOString(),
          turnId: delivery.turnId,
          actualSpokenText: delivery.actualSpokenText,
          wasInterrupted: delivery.wasInterrupted,
          consumedSparkIds: [],
        });
      },
      parentScope: scope,
    });

    const loop = new FreehandExecutiveLoop({
      llmClient: llm,
      parentScope: scope,
      epochController,
      config: {
        profile: "slow_planner",
        disableReasoning: options.disableReasoning ?? false,
      },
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
    });

    const sendTurn = async (turnId: string, text: string): Promise<void> => {
      await eventLog.append({
        type: "USER_SPOKE",
        eventId: `user:${turnId}`,
        sessionId: options.sessionId,
        timestamp: new Date().toISOString(),
        turnId,
        text,
        modality: "text",
      });
      loop.enqueueEvent(options.sessionId, { type: "USER_SPOKE", turnId, text });
      await loop.waitForIdle(options.sessionId);
    };

    return {
      scope,
      db,
      sidecar,
      epochController,
      eventLog,
      mindStates,
      loop,
      speechQueue,
      persona,
      capturedExecutivePayloads,
      capturedTalkerPayloads,
      capturedForkPayloads,
      sendTurn,
    };
  };
}
