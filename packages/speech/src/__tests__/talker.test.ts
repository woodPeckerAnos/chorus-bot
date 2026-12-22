import type { LlmClient, StreamChatRequest } from "@chorus-bot/llm";
import { describe, expect, it } from "vitest";
import { LlmTalker } from "../talker.js";
import { makeMindState, makeStance } from "./helpers.js";

function fakeClient(
  requests: StreamChatRequest[],
  chunks: readonly string[] = ["回答"],
): LlmClient {
  return {
    streamChat(request: StreamChatRequest): AsyncIterable<string> {
      requests.push(request);
      return (async function* (): AsyncIterable<string> {
        for (const chunk of chunks) {
          yield chunk;
        }
      })();
    },
  } as unknown as LlmClient;
}

describe("LlmTalker", () => {
  it("静态 persona 与动态 MindState 分离，并保留 recentTurns 和 signal", async () => {
    const requests: StreamChatRequest[] = [];
    const client = fakeClient(requests, ["上", "海"]);
    const talker = new LlmTalker({ client, persona: "STATIC PERSONA" });
    const controller = new AbortController();
    const stance = makeStance({
      posture: "BRIDGE",
      stateVersion: 7,
      forbidClaimingIncapacity: false,
      forbidGuessingFacts: false,
    });
    const mindState = makeMindState({
      stateVersion: 7,
      verifiedFacts: ["已确认事实"],
      passthroughSlots: { slot_city: "上海" },
    });

    const chunks: string[] = [];
    for await (const chunk of talker.streamReply({
      userText: "现在怎样？",
      stance,
      mindState,
      recentTurns: [
        { role: "user", text: "之前的问题" },
        { role: "assistant", text: "之前的回答" },
      ],
      signal: controller.signal,
    })) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual(["上", "海"]);
    expect(requests).toHaveLength(1);
    const request = requests[0];
    expect(request?.profile).toBe("talker_chat");
    expect(request?.disableReasoning).toBe(true);
    expect(request?.cacheableSystemPrefix).toBe("STATIC PERSONA");
    expect(request?.dynamicSystemContext).toContain("posture=BRIDGE");
    expect(request?.dynamicSystemContext).toContain("我查不了");
    expect(request?.dynamicSystemContext).toContain("严禁猜测");
    expect(request?.dynamicSystemContext).toContain("{{slot_city}}");
    expect(request?.dynamicSystemContext).toContain("已确认事实");
    expect(request?.cacheableSystemPrefix).not.toContain("已确认事实");
    expect(request?.messages).toEqual([
      { role: "user", content: "之前的问题" },
      { role: "assistant", content: "之前的回答" },
      { role: "user", content: "现在怎样？" },
    ]);
    expect(request?.signal).toBe(controller.signal);
  });

  it("HOLD 提示完整答透，interrupt=true 要求作废旧内容只响应最新输入", () => {
    const client = fakeClient([]);
    const talker = new LlmTalker(client, "PERSONA");
    const hold = talker.buildLlmRequest({
      userText: "写一篇文章",
      stance: makeStance({ posture: "HOLD" }),
      mindState: makeMindState(),
      recentTurns: [],
      signal: new AbortController().signal,
    });
    expect(hold.dynamicSystemContext).toContain("完整答透");
    expect(hold.dynamicSystemContext).toContain("不得只给一句等待提示");

    const interrupted = talker.buildLlmRequest({
      stance: makeStance({ interruptCurrentSpeech: true, suggestedAngle: "紧急新事实" }),
      mindState: makeMindState({ stateVersion: 2 }),
      recentTurns: [],
      signal: new AbortController().signal,
    });
    expect(interrupted.dynamicSystemContext).toContain("interrupt=true");
    expect(interrupted.dynamicSystemContext).toContain("作废");
    expect(interrupted.dynamicSystemContext).toContain("紧急新事实");
    expect(interrupted.messages.at(-1)?.content).toContain("主动表达");
  });

  it("ACK 不携带事实上下文；delta_update 只接收新增完整事实与本轮实际发言", () => {
    const talker = new LlmTalker(fakeClient([]), "STATIC_PERSONA");
    const mindState = makeMindState({ verifiedFacts: ["不应进入 ACK 的事实"] });
    const base = {
      userText: "继续",
      stance: makeStance({ posture: "DIRECT" }),
      mindState,
      recentTurns: [{ role: "user" as const, text: "稳定历史" }],
      turnContext: {
        userMessage: "继续",
        recentHistory: [{ role: "user" as const, text: "稳定历史" }],
        spokenInThisTurn: [{ kind: "UTTER" as const, text: "前文", mindVersion: 1 }],
      },
      signal: new AbortController().signal,
    };
    const ack = talker.buildLlmRequest({
      ...base,
      speechDirective: { kind: "ACK", maxChars: 12, focusHint: "仍在核实" },
      verifiedFacts: [],
      mindVersion: 1,
    });
    expect(ack.dynamicSystemContext).toContain("不得超过 12");
    expect(ack.dynamicSystemContext).not.toContain("不应进入 ACK");
    expect(ack.cacheableSystemPrefix).toBe("STATIC_PERSONA");

    const delta = talker.buildLlmRequest({
      ...base,
      speechDirective: {
        kind: "UTTER",
        mode: "delta_update",
        requiredFactIds: ["memory:n2"],
      },
      verifiedFacts: [
        {
          factId: "memory:n2",
          text: "新增节点的完整正文与 createdAt",
          workerId: "w2",
          kind: "memory_recall",
          nodeId: "n2",
          createdAt: "2026-12-20T00:00:00.000Z",
          mindVersion: 2,
        },
      ],
      mindVersion: 2,
    });
    expect(delta.dynamicSystemContext).toContain("新增节点的完整正文与 createdAt");
    expect(delta.dynamicSystemContext).toContain("本轮已经实际送达的内容");
    expect(delta.dynamicSystemContext).toContain("前文");
    expect(delta.dynamicSystemContext).toContain("不重复已讲过的铺垫");
  });

  it("缺失能力时允许坦诚说明暂不可用，其余能力缺失禁令仍然生效", () => {
    const talker = new LlmTalker(fakeClient([]), "PERSONA");
    const request = talker.buildLlmRequest({
      userText: "帮我画一张图",
      stance: makeStance({ posture: "DIRECT", missingCapabilities: ["creative_image_gen"] }),
      mindState: makeMindState(),
      recentTurns: [],
      signal: new AbortController().signal,
    });

    expect(request.dynamicSystemContext).toContain("本轮暂不可用的能力");
    expect(request.dynamicSystemContext).toContain("creative_image_gen");
    expect(request.dynamicSystemContext).toContain("暂时还用不了");
    expect(request.dynamicSystemContext).toContain("不要说成永久没有该功能");
    // 仍然禁止对其他能力声称“无能”。
    expect(request.dynamicSystemContext).toContain("严禁声称自己不能");

    const healthy = talker.buildLlmRequest({
      stance: makeStance({ posture: "BRIDGE" }),
      mindState: makeMindState(),
      recentTurns: [],
      signal: new AbortController().signal,
    });
    expect(healthy.dynamicSystemContext).not.toContain("本轮暂不可用的能力");
  });

  it("V2 KV Cache 保护顺序：静态 persona、低频 priorityDirectives、recentTurns、动态尾部画布与语用遥测", () => {
    const talker = new LlmTalker(fakeClient([]), "STATIC_PERSONA_PREFIX");
    const request = talker.buildLlmRequest({
      userText: "今晚吃什么？",
      stance: makeStance({ posture: "DIRECT" }),
      mindState: makeMindState({
        priorityDirectives: [
          {
            ruleId: "prio-1",
            ruleText: "严禁推荐任何含花生的菜品",
            source: "USER_EXPLICIT",
            createdAt: "2026-12-16T00:00:00.000Z",
          },
        ],
        workingCanvas: {
          canvasVersion: 2,
          sha256Hash: "hash-2",
          contentMarkdown: "## 饮食偏好\n- 喜欢清淡川菜",
          charCount: 16,
          hardLimitChars: 2200,
          referencedNodeIds: ["node-1"],
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
        pragmaticTelemetry: [
          {
            cueKey: "饮食偏好",
            mentionsInLast3h: 3,
            botMentionsInLast3h: 2,
            mentionsInLast7d: 4,
            lastInitiatedBy: "bot",
          },
        ],
      }),
      recentTurns: [{ role: "user", text: "你好" }],
      signal: new AbortController().signal,
    });

    expect(request.cacheableSystemPrefix).toBe("STATIC_PERSONA_PREFIX");
    expect(request.prioritySystemContext).toContain("Priority 最高优先硬约束");
    expect(request.prioritySystemContext).toContain("严禁推荐任何含花生的菜品");
    expect(request.dynamicContextAtTail).toBe(true);
    expect(request.dynamicSystemContext).toContain("工作记忆画布");
    expect(request.dynamicSystemContext).toContain("记忆存储物理分工");
    expect(request.dynamicSystemContext).toContain("时间戳更新的证据为准");
    expect(request.dynamicSystemContext).toContain("不代表该事件未发生");
    expect(request.dynamicSystemContext).toContain("喜欢清淡川菜");
    expect(request.dynamicSystemContext).toContain("客观语用遥测");
    expect(request.dynamicSystemContext).toContain("近3小时提及 3 次");
    expect(request.cacheableSystemPrefix).not.toContain("花生");
    expect(request.cacheableSystemPrefix).not.toContain("清淡川菜");
  });

  it("recentTurns 尾部已包含当前 userText 时不重复追加，保护 KV Cache 前缀稳定", () => {
    const talker = new LlmTalker(fakeClient([]), "STATIC_PERSONA");
    const request = talker.buildLlmRequest({
      userText: "今晚吃什么？",
      stance: makeStance({ posture: "DIRECT" }),
      mindState: makeMindState(),
      recentTurns: [
        { role: "user", text: "你好" },
        { role: "assistant", text: "你好！" },
        { role: "user", text: "今晚吃什么？" },
      ],
      signal: new AbortController().signal,
    });
    expect(request.messages).toEqual([
      { role: "user", content: "你好" },
      { role: "assistant", content: "你好！" },
      { role: "user", content: "今晚吃什么？" },
    ]);
  });

  it("单次 think=on|off 的 Wire 请求与 Talker 稳定前缀快照使用同一 effective disableReasoning", () => {
    const talker = new LlmTalker({
      client: fakeClient([]),
      cacheableSystemPrefix: "STATIC_PERSONA",
      disableReasoning: true,
    });
    const mindState = makeMindState();
    const recentTurns = [{ role: "user" as const, text: "请做复杂分析" }];
    const baseRequest = {
      stance: makeStance({ posture: "DIRECT" }),
      mindState,
      recentTurns,
      signal: new AbortController().signal,
    };

    const onRequest = talker.buildLlmRequest({
      ...baseRequest,
      think: "on",
      executiveDirective: { intent: "复杂分析", facts: ["已核实数据"], think: "on" },
    });
    expect(onRequest.disableReasoning).toBe(false);
    expect(
      talker.buildStablePrefix(mindState, recentTurns, onRequest.disableReasoning).disableReasoning,
    ).toBe(false);

    const offRequest = talker.buildLlmRequest({
      ...baseRequest,
      think: "off",
      executiveDirective: { intent: "简短确认", facts: ["收到"], think: "off" },
    });
    expect(offRequest.disableReasoning).toBe(true);
    expect(
      talker.buildStablePrefix(mindState, recentTurns, offRequest.disableReasoning)
        .disableReasoning,
    ).toBe(true);
    expect(offRequest.cacheableSystemPrefix).toBe("STATIC_PERSONA");
  });
});
