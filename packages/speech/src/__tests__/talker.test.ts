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
});
