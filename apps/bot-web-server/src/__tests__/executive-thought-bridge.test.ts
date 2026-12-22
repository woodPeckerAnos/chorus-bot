/** 生产组合根 Executive→WebChannel 前置思考接线、无 speak 清理与正常空输出回收回归。 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FakeLlmClient, LlmProviderError, type FakeStreamCompletionHandler } from "@chorus-bot/llm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWebBot, type WebBot, type WebLlm } from "../app.js";
import type { ServerEvent } from "../event-bus.js";

const CAPABILITIES_YAML = `
capabilities:
  - capId: dummy_local
    domain: 本地工具
    summaryForRouter: 占位测试能力
    latencyTier: FAST
    defaultPosture: DIRECT
    enabled: false
    transport:
      type: local_ts
      handlerKey: dummy
      allowedTools: [noop]
    executionPolicy: { timeoutMs: 1000 }
    projectionRule: { targetSlot: verified_facts }
`;

function makeLlm(
  onStreamCompletion: FakeStreamCompletionHandler,
  speechChunks: readonly string[],
  talkerThought?: string,
): WebLlm {
  const fake = new FakeLlmClient({
    onStreamCompletion,
    onStreamChat: () => speechChunks,
  });
  return Object.assign(fake, {
    ...(talkerThought === undefined
      ? {}
      : {
          async *streamChatEvents() {
            yield { type: "thought" as const, text: talkerThought };
            for (const chunk of speechChunks) {
              yield { type: "speech" as const, text: chunk };
            }
          },
        }),
    status: () => ({
      profiles: [],
      source: "executive-thought-bridge-test",
      loadedAt: new Date().toISOString(),
      reloadError: null,
      watching: false,
    }),
    reload: async () => ({ ok: true as const, changed: false, profiles: [] }),
    dispose: vi.fn(() => undefined),
  });
}

describe("生产 Executive thought stepId 桥接与空输出 discard", () => {
  let directory: string;
  let bot: WebBot | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "chorus-exec-thought-bridge-"));
    await writeFile(path.join(directory, "persona.md"), "基础人设。", "utf8");
    await writeFile(path.join(directory, "capabilities.yaml"), CAPABILITIES_YAML, "utf8");
  });

  afterEach(async () => {
    await bot?.close();
    bot = undefined;
    await rm(directory, { recursive: true, force: true });
  });

  async function startBot(llm: WebLlm): Promise<{
    readonly sessionId: string;
    readonly events: ServerEvent[];
    readonly runtime: WebBot;
  }> {
    const sessionId = "s-exec-thought";
    bot = await createWebBot({
      configDirectory: directory,
      dataDirectory: path.join(directory, "data"),
      llm,
      probeCapabilities: false,
      watchModels: false,
      idleTickIntervalMs: 0,
      defaultCoalesceMs: 0,
    });
    const events: ServerEvent[] = [];
    bot.bus.subscribe(sessionId, (event) => events.push(event));
    return { sessionId, events, runtime: bot };
  }

  it("主循环 thought.delta 先按 stepId 流出，并在 chorus speak begin 后归入对应 utteranceId", async () => {
    const llm = makeLlm(
      () => ({
        thoughtChunks: ["主循环先核对事实，再交给 Talker。"],
        toolCalls: [
          {
            id: "tc-speak",
            name: "bash",
            arguments: {
              command: `chorus speak --intent "直接汇报" --facts "事实已核实" --think on --yield`,
            },
          },
        ],
      }),
      ["已核实，直接告诉你结论。"],
      "Talker 整理表达。",
    );
    const { sessionId, events, runtime } = await startBot(llm);
    runtime.executive.enqueueEvent(sessionId, {
      type: "USER_SPOKE",
      turnId: "turn-production",
      text: "请汇报",
    });
    await runtime.executive.waitForIdle(sessionId);

    const thoughtEvents = events.filter(
      (event): event is Extract<ServerEvent, { type: "thought.delta" }> =>
        event.type === "thought.delta",
    );
    expect(thoughtEvents.length).toBeGreaterThanOrEqual(2);
    expect(thoughtEvents[0]).toMatchObject({
      turnId: "turn-production",
      stepId: "step-1",
      deltaText: "主循环先核对事实，再交给 Talker。",
    });
    expect(thoughtEvents[0]?.utteranceId).toBeUndefined();
    const begin = events.find((event) => event.type === "utterance.begin");
    expect(begin).toMatchObject({ type: "utterance.begin", stepId: "step-1" });
    const boundThought = thoughtEvents.find((event) => event.utteranceId !== undefined);
    expect(boundThought).toMatchObject({ stepId: "step-1" });

    const thoughts = runtime.getSessionThoughts?.(sessionId) ?? {};
    expect(Object.values(thoughts)).toHaveLength(1);
    expect(Object.values(thoughts)[0]).toMatchObject({
      turnId: "turn-production",
      stepId: "step-1",
      text: "主循环先核对事实，再交给 Talker。Talker 整理表达。",
      streaming: false,
    });
  });

  it("无 chorus speak 的步进在收口时发布 step discard，清理前后端 pending 与 tombstone", async () => {
    const llm = makeLlm(() => ({ thoughtChunks: ["只需内部分析，无需发言。"], content: "" }), []);
    const { sessionId, events, runtime } = await startBot(llm);
    runtime.executive.enqueueEvent(sessionId, {
      type: "USER_SPOKE",
      turnId: "turn-no-speak",
      text: "内部分析即可",
    });
    await runtime.executive.waitForIdle(sessionId);

    expect(events.some((event) => event.type === "utterance.begin")).toBe(false);
    const discard = events.find((event) => event.type === "utterance.discard");
    expect(discard).toMatchObject({
      type: "utterance.discard",
      utteranceId: "step:step-1",
      stepId: "step-1",
      reason: "step_completed_without_utterance",
    });
    expect(runtime.getPendingThoughts?.(sessionId)).toEqual({});
    expect(runtime.getDiscardedUtterances?.(sessionId)).toContainEqual({
      utteranceId: "step:step-1",
      turnId: "turn-no-speak",
      stepId: "step-1",
    });
  });

  it("Talker 正常空流直接发布 empty_model_output discard，不发 finish、不落空 BOT_SPOKE", async () => {
    const llm = makeLlm(
      () => ({
        toolCalls: [
          {
            id: "tc-empty",
            name: "bash",
            arguments: {
              command: `chorus speak --intent "尝试回复" --facts "没有可输出内容" --yield`,
            },
          },
        ],
      }),
      [],
    );
    const { sessionId, events, runtime } = await startBot(llm);
    runtime.executive.enqueueEvent(sessionId, {
      type: "USER_SPOKE",
      turnId: "turn-empty",
      text: "触发空输出",
    });
    await runtime.executive.waitForIdle(sessionId);

    expect(events.some((event) => event.type === "utterance.begin")).toBe(true);
    expect(events.some((event) => event.type === "utterance.finish")).toBe(false);
    const discard = events.find((event) => event.type === "utterance.discard");
    expect(discard).toMatchObject({
      type: "utterance.discard",
      stepId: "step-1",
      reason: "empty_model_output",
    });
    const botSpokeEvents = (await runtime.eventLog.replay(sessionId)).filter(
      (event) => event.type === "BOT_SPOKE",
    );
    expect(botSpokeEvents).toHaveLength(0);
  });

  it("同一 step 模型修复重试时发出 attempt reset，历史思考只保留最终 NEW 而非 OLDNEW", async () => {
    let attempts = 0;
    const llm = makeLlm(() => {
      attempts += 1;
      if (attempts === 1) {
        return (async function* () {
          yield { type: "thought" as const, text: "OLD" };
          throw new LlmProviderError("No tool output found for function call legacy-open", {
            status: 400,
            responseBody: "No tool output found for function call legacy-open",
          });
        })();
      }
      return {
        thoughtChunks: ["NEW"],
        toolCalls: [
          {
            id: "tc-retry-success",
            name: "bash",
            arguments: {
              command: `chorus speak --intent "重试后回复" --facts "修复成功" --yield`,
            },
          },
        ],
      };
    }, ["重试后的正文"]);
    const { sessionId, events, runtime } = await startBot(llm);

    // 预置一个未闭合 tool_call，第一次 OLD 流失败后会触发内核 repairOpenToolCalls 并重试。
    const transcript = runtime.executive.getTranscriptStore(sessionId);
    await transcript.loadIfNeeded();
    transcript.ensureEpochHeader("[EPOCH #0 TEST]");
    transcript.append([
      {
        kind: "assistant_step",
        groupId: "legacy-open",
        message: {
          role: "assistant",
          content: "",
          toolCalls: [
            { id: "legacy-open", name: "bash", arguments: { command: "chorus job status" } },
          ],
        },
      },
    ]);
    runtime.executive.enqueueEvent(sessionId, {
      type: "USER_SPOKE",
      turnId: "turn-retry",
      text: "触发自动修复重试",
    });
    await runtime.executive.waitForIdle(sessionId);
    expect(attempts).toBe(2);

    const thoughtEvents = events.filter(
      (event): event is Extract<ServerEvent, { type: "thought.delta" }> =>
        event.type === "thought.delta",
    );
    expect(thoughtEvents[0]).toMatchObject({
      attemptId: "step-1:attempt-1",
      deltaText: "OLD",
    });
    expect(thoughtEvents.some((event) => event.reset === true)).toBe(true);
    expect(thoughtEvents.at(-1)).toMatchObject({
      attemptId: "step-1:attempt-2",
      deltaText: "NEW",
    });

    const thoughts = Object.values(runtime.getSessionThoughts?.(sessionId) ?? {});
    expect(thoughts).toHaveLength(1);
    expect(thoughts[0]).toMatchObject({
      attemptId: "step-1:attempt-2",
      text: "NEW",
      streaming: false,
    });
    expect(thoughts[0]?.text).not.toContain("OLD");
  });
});
