/**
 * 服务端思考流 `utteranceId` 隔离、`stepId -> utteranceId` 平滑交接、`utterance.discard` 清理、
 * 历史回放对齐以及 `chorus speak --think off|on` 不影响变体 A 热缓存契约的专项集成测试。
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASH_TOOL } from "@chorus-bot/kernel";
import {
  FakeLlmClient,
  type RawRequestPayloadEvent,
  type StreamChatRequest,
} from "@chorus-bot/llm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWebBot, type WebBot, type WebLlm } from "../app.js";
import { EventBus, type ServerEvent } from "../event-bus.js";
import { createHttpApp } from "../routes.js";
import { TelemetryRecorder } from "../telemetry.js";
import { WebChannelGateway } from "../web-channel.js";

const MINIMAL_CAPABILITIES_YAML = `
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

describe("WebChannelGateway 按 utteranceId 隔离思考缓存、stepId 临时键交接与 discard 清理", () => {
  it("同 turnId 多气泡严格按 utteranceId 独立归档思考内容，无思考气泡不落入缓存，discard 彻底清理不串台", async () => {
    const bus = new EventBus();
    const published: ServerEvent[] = [];
    bus.subscribe("s-iso", (event) => published.push(event));
    const gateway = new WebChannelGateway({
      bus,
      telemetry: new TelemetryRecorder(),
      prefetchBudgetMs: 80,
    });

    // 气泡 1（--think off）：无任何 thought.delta，仅输出安抚正文。
    await gateway.beginUtterance("web-text:s-iso:1", "turn-shared", { stepId: "step-1" });
    await gateway.pushChunk({
      utteranceId: "web-text:s-iso:1",
      turnId: "turn-shared",
      deltaText: "好的，我去帮你查一下。",
      isFinal: true,
    });
    await gateway.finishUtterance("web-text:s-iso:1");

    // 气泡 2（--think on）：思考流早于 utterance.begin 启动，先用临时 stepId="step-2" 承载。
    gateway.pushPendingThoughtChunk({
      sessionId: "s-iso",
      turnId: "turn-shared",
      stepId: "step-2",
      deltaText: "前置检索思考：",
      chunkIndex: 0,
    });
    await gateway.beginUtterance("web-text:s-iso:2", "turn-shared", { stepId: "step-2" });
    await gateway.pushThoughtChunk({
      utteranceId: "web-text:s-iso:2",
      turnId: "turn-shared",
      stepId: "step-2",
      deltaText: "核对金价数据并整理结论。",
      chunkIndex: 1,
    });
    await gateway.pushChunk({
      utteranceId: "web-text:s-iso:2",
      turnId: "turn-shared",
      deltaText: "查到了，今日金价 628.5 元/克。",
      isFinal: true,
    });
    await gateway.finishUtterance("web-text:s-iso:2");

    // 气泡 3：先吐出思考，未出正文首字即被 utterance.discard 静默回收。
    await gateway.beginUtterance("web-text:s-iso:3", "turn-shared", { stepId: "step-3" });
    await gateway.pushThoughtChunk({
      utteranceId: "web-text:s-iso:3",
      turnId: "turn-shared",
      stepId: "step-3",
      deltaText: "这段废弃思考绝不能残留或串台到下一条气泡",
      chunkIndex: 0,
    });
    await gateway.discardUtterance("web-text:s-iso:3", "superseded_before_first_char");

    // 气泡 4：同 turnId 的下一条有思考气泡，只包含自身独立思考。
    await gateway.beginUtterance("web-text:s-iso:4", "turn-shared", { stepId: "step-4" });
    await gateway.pushThoughtChunk({
      utteranceId: "web-text:s-iso:4",
      turnId: "turn-shared",
      stepId: "step-4",
      deltaText: "补充说明细节。",
      chunkIndex: 0,
    });
    await gateway.pushChunk({
      utteranceId: "web-text:s-iso:4",
      turnId: "turn-shared",
      deltaText: "另外再补一条参考。",
      isFinal: true,
    });
    await gateway.finishUtterance("web-text:s-iso:4");

    // SSE：前置增量只携带临时 stepId，begin 事件负责精确绑定到 utteranceId。
    const firstThoughtEvent = published.find((event) => event.type === "thought.delta");
    expect(firstThoughtEvent).toMatchObject({
      type: "thought.delta",
      turnId: "turn-shared",
      stepId: "step-2",
      deltaText: "前置检索思考：",
    });
    expect(
      firstThoughtEvent?.type === "thought.delta" ? firstThoughtEvent.utteranceId : null,
    ).toBeUndefined();

    const secondBegin = published.find(
      (event) => event.type === "utterance.begin" && event.utteranceId === "web-text:s-iso:2",
    );
    expect(secondBegin).toMatchObject({
      type: "utterance.begin",
      utteranceId: "web-text:s-iso:2",
      stepId: "step-2",
    });

    const discardEvent = published.find((event) => event.type === "utterance.discard");
    expect(discardEvent).toMatchObject({
      type: "utterance.discard",
      utteranceId: "web-text:s-iso:3",
      stepId: "step-3",
    });

    // 回放快照只保留气泡 2 与气泡 4，文本完全隔离，off/discard 气泡均无条目。
    const thoughts = gateway.getSessionThoughts("s-iso");
    expect(Object.keys(thoughts).sort()).toEqual(["web-text:s-iso:2", "web-text:s-iso:4"]);
    expect(thoughts["web-text:s-iso:1"]).toBeUndefined();
    expect(thoughts["web-text:s-iso:3"]).toBeUndefined();
    expect(thoughts["web-text:s-iso:2"]).toEqual({
      utteranceId: "web-text:s-iso:2",
      turnId: "turn-shared",
      stepId: "step-2",
      text: "前置检索思考：核对金价数据并整理结论。",
      streaming: false,
    });
    expect(thoughts["web-text:s-iso:4"]).toEqual({
      utteranceId: "web-text:s-iso:4",
      turnId: "turn-shared",
      stepId: "step-4",
      text: "补充说明细节。",
      streaming: false,
    });
  });
});

describe("端到端 REST 历史回放对齐（BOT_SPOKE.utteranceId + thoughtsByUtterance + 变体 A 不变）", () => {
  let directory: string;
  let dataDirectory: string;
  let bot: WebBot | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "chorus-web-thought-iso-"));
    dataDirectory = path.join(directory, "data");
    await writeFile(path.join(directory, "persona.md"), "基础人设。", "utf8");
    await writeFile(path.join(directory, "capabilities.yaml"), MINIMAL_CAPABILITIES_YAML, "utf8");
  });

  afterEach(async () => {
    await bot?.close();
    bot = undefined;
    await rm(directory, { recursive: true, force: true });
  });

  it("同一 turnId 连续产出 off/on 两条气泡后，GET /events 严格隔离思考记录，且主循环/Fork 变体 A 不受影响", async () => {
    const capturedTalkerRequests: StreamChatRequest[] = [];
    const rawExecutivePayloads: RawRequestPayloadEvent[] = [];

    let execStep = 0;
    let talkerCall = 0;
    const fake = new FakeLlmClient({
      onRawRequestPayload: (payload) => rawExecutivePayloads.push(payload),
      onStreamCompletion: () => {
        execStep += 1;
        if (execStep === 1) {
          // 同一 turnId 内串联两条 speak：第一条默认 off（安抚），第二条显式 on（汇报）。
          return {
            toolCalls: [
              {
                id: "tc_two_bubbles",
                name: "bash",
                arguments: {
                  command: [
                    `chorus speak --intent "简短安抚" --facts "已收到请求"`,
                    `chorus speak --intent "深入分析并汇报" --facts "已核实两项关键指标" --think on --yield`,
                  ].join(" && "),
                },
              },
            ],
          };
        }
        return { content: "" };
      },
      onStreamChat: (request) => {
        capturedTalkerRequests.push(request);
        return ["fallback"];
      },
    });

    const llm: WebLlm = Object.assign(fake, {
      async *streamChatEvents(request: StreamChatRequest) {
        capturedTalkerRequests.push(request);
        const index = ++talkerCall;
        if (index === 1) {
          // 模拟 --think off 路径：不产出 thought，只产出正文。
          yield { type: "speech" as const, text: "好的，我先帮你看一下。" };
          return;
        }
        yield { type: "thought" as const, text: "先对比两项指标再给结论。" };
        yield { type: "speech" as const, text: "核对完毕：两项指标均达标。" };
      },
      status: () => ({
        profiles: [],
        source: "thought-isolation-fake",
        loadedAt: new Date().toISOString(),
        reloadError: null,
        watching: false,
      }),
      reload: async () => ({ ok: true as const, changed: false, profiles: [] }),
      dispose: vi.fn(() => undefined),
    });

    bot = await createWebBot({
      configDirectory: directory,
      dataDirectory,
      llm,
      probeCapabilities: false,
      watchModels: false,
      idleTickIntervalMs: 0,
      defaultCoalesceMs: 0,
    });

    const app = createHttpApp(bot);
    const sessionId = "s-two-bubbles";
    const response = await app.request(`/api/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "帮我查并详细分析", turnId: "turn-multi", coalesceMs: 0 }),
    });
    expect(response.status).toBe(200);
    await bot.executive.waitForIdle(sessionId);

    // 两次 Talker 调用的 disableReasoning 严格受 --think 控制。
    expect(capturedTalkerRequests).toHaveLength(2);
    expect(capturedTalkerRequests[0]?.disableReasoning).toBe(true);
    expect(capturedTalkerRequests[1]?.disableReasoning).toBe(false);

    // ExecutiveLoop 与变体 A 热缓存 Fork 前缀完全不受 Talker --think 影响。
    expect(bot.executive.disableReasoning).toBe(false);
    expect(rawExecutivePayloads[0]?.disableReasoning).toBe(false);
    const forkPrefix = bot.executive.buildForkStablePrefix(sessionId);
    expect(forkPrefix.disableReasoning).toBe(false);
    expect(forkPrefix.tools).toEqual([BASH_TOOL]);

    // 模拟页面刷新：GET /events 同时返回独立 utteranceId 与按 utteranceId 索引的思考记录。
    const eventsResponse = await app.request(`/api/sessions/${sessionId}/events`);
    expect(eventsResponse.status).toBe(200);
    const body = (await eventsResponse.json()) as {
      events: Array<{
        type: string;
        turnId?: string;
        utteranceId?: string;
        actualSpokenText?: string;
      }>;
      thoughtsByUtterance: Record<
        string,
        { utteranceId: string; turnId: string; text: string; streaming: boolean }
      >;
    };

    const botEvents = body.events.filter((event) => event.type === "BOT_SPOKE");
    expect(botEvents).toHaveLength(2);
    const utterance1 = botEvents[0]?.utteranceId ?? "";
    const utterance2 = botEvents[1]?.utteranceId ?? "";
    expect(utterance1).not.toBe("");
    expect(utterance2).not.toBe("");
    expect(utterance1).not.toBe(utterance2);
    expect(botEvents[0]?.turnId).toBe("turn-multi");
    expect(botEvents[1]?.turnId).toBe("turn-multi");

    // off 气泡无思考条目；on 气泡只包含自己的精确思考文本。
    expect(body.thoughtsByUtterance[utterance1]).toBeUndefined();
    expect(body.thoughtsByUtterance[utterance2]).toEqual({
      utteranceId: utterance2,
      turnId: "turn-multi",
      stepId: "step-1",
      text: "先对比两项指标再给结论。",
      streaming: false,
    });
  });
});
