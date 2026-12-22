/**
 * 独立 Talker 温和排程队列（`DecoupledSpeechQueue`）与覆写式情绪槽位单测。
 *
 * 覆盖核心不变量：
 * 1. 正在流式吐字的气泡遇到后台 `JOB_FINISHED` 触发的新发言时，新汇报礼貌排队，绝不腰斩正文；
 * 2. 首字未出前收到用户补发消息（`notifyUserFollowUp`），静默回收未出字占位气泡，不落盘空 `BOT_SPOKE`；
 * 3. `LlmTalker` 消费 `executiveDirective` 时，将覆写式当前情绪槽位与发言指令放入动态尾部，不污染静态前缀。
 */
import type { MindState } from "@chorus-bot/contracts";
import { FakeLlmClient, type StreamChatRequest } from "@chorus-bot/llm";
import { describe, expect, it } from "vitest";
import { DecoupledSpeechQueue } from "../speech-queue.js";
import { LlmTalker } from "../talker.js";
import { MockChannelGateway } from "../testing.js";
import type { BotSpokeDelivery, Talker } from "../speech-gate.js";

function makeMindState(sessionId = "s-queue"): MindState {
  return {
    sessionId,
    stateVersion: 1,
    updatedAt: "2026-12-22T00:00:00.000Z",
    emotionalState: {
      emotion: {
        mood: "calm",
        valence: 0.15,
        arousal: 0.2,
        affinity: 0.35,
        affinityBand: "warm",
        lastEvent: "neutral",
        turnCount: 3,
        updatedAt: "2026-12-22T00:00:00.000Z",
      },
    },
    recalledMemories: [],
    priorityDirectives: [],
    pragmaticTelemetry: [],
    verifiedFacts: [],
    pendingSparks: [],
    passthroughSlots: {},
  };
}

describe("DecoupledSpeechQueue 温和排程与零 No-speech 墓碑", () => {
  it("流式播报中途收到后台 JOB_FINISHED 新汇报时温和排队，两段完整独立冒泡互不腰斩", async () => {
    const gateway = new MockChannelGateway({ modality: "text" });
    const deliveries: BotSpokeDelivery[] = [];
    let releaseFirstSecondHalf!: () => void;
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((r) => {
      firstStarted = r;
    });

    let callNum = 0;
    const talker: Talker = {
      async *streamReply() {
        const myCall = ++callNum;
        if (myCall === 1) {
          yield "前半句正在说，";
          firstStarted();
          await new Promise<void>((resolve) => {
            releaseFirstSecondHalf = resolve;
          });
          yield "后半句完整说完。";
          return;
        }
        yield "后台查询已完成：今日金价 628.5 元/克。";
      },
    };

    const queue = new DecoupledSpeechQueue({
      gateway,
      talker,
      recentTurns: () => [],
      onBotSpoke: async (d) => {
        deliveries.push(d);
      },
    });

    try {
      const p1 = queue.speak({
        sessionId: "s-q",
        turnId: "t1",
        directive: { intent: "闲聊", facts: [] },
        mindState: makeMindState("s-q"),
      });
      await firstStartedPromise;

      // 第一条正在吐字时，后台任务完成并请求汇报 -> 必须排队等待 p1 说完
      const p2 = queue.speak({
        sessionId: "s-q",
        turnId: "t2",
        directive: { intent: "汇报金价", facts: ["今日金价 628.5 元/克"] },
        mindState: makeMindState("s-q"),
      });

      releaseFirstSecondHalf();
      const [r1, r2] = await Promise.all([p1, p2]);

      expect(r1.wasInterrupted).toBe(false);
      expect(r1.spokenText).toBe("前半句正在说，后半句完整说完。");
      expect(r2.wasInterrupted).toBe(false);
      expect(r2.spokenText).toBe("后台查询已完成：今日金价 628.5 元/克。");
      expect(deliveries).toHaveLength(2);
      expect(deliveries.every((d) => !d.wasInterrupted)).toBe(true);
    } finally {
      await queue.dispose();
    }
  });

  it("Talker 尚未吐出首个正文字符前收到用户补发消息时，静默回收占位气泡且不写空 BOT_SPOKE", async () => {
    const gateway = new MockChannelGateway({ modality: "text" });
    const deliveries: BotSpokeDelivery[] = [];
    const discarded: string[] = [];
    let enteredTalker!: () => void;
    const enteredPromise = new Promise<void>((r) => {
      enteredTalker = r;
    });

    const talker: Talker = {
      async *streamReplyEvents(req) {
        yield { type: "thought", text: "还在组织语言…" };
        enteredTalker();
        await new Promise<void>((resolve) => {
          req.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
      async *streamReply() {
        // unused
      },
    };

    const queue = new DecoupledSpeechQueue({
      gateway,
      talker,
      recentTurns: () => [],
      onBotSpoke: async (d) => {
        deliveries.push(d);
      },
      onDiscardPlaceholder: ({ utteranceId }) => {
        discarded.push(utteranceId);
      },
    });

    try {
      const pending = queue.speak({
        sessionId: "s-recycle",
        turnId: "t1",
        directive: { intent: "回答", facts: [] },
        mindState: makeMindState("s-recycle"),
      });
      await enteredPromise;

      const recycled = await queue.notifyUserFollowUp("s-recycle");
      expect(recycled).toBe(true);
      const res = await pending;
      expect(res.skipped).toBe(true);
      expect(res.spokenText).toBe("");
      expect(discarded).toHaveLength(1);
      expect(deliveries).toHaveLength(0);
    } finally {
      await queue.dispose();
    }
  });

  it("LlmTalker 独立消费 executiveDirective 与覆写式情绪槽位，不污染可缓存系统前缀", () => {
    const talker = new LlmTalker({
      client: new FakeLlmClient(),
      cacheableSystemPrefix: "STATIC_CHARACTER_CARD_PREFIX",
    });
    const mindState = makeMindState("s-slot");
    const req = talker.buildLlmRequest({
      stance: {
        turnId: "t1",
        stateVersion: 1,
        posture: "DIRECT",
        holdTimeoutMs: 0,
        interruptCurrentSpeech: false,
        inflightActions: [],
        missingCapabilities: [],
        forbidClaimingIncapacity: false,
        forbidGuessingFacts: true,
      },
      mindState,
      recentTurns: [{ role: "user", text: "hello?" }],
      signal: new AbortController().signal,
      executiveDirective: {
        intent: "轻松问候用户",
        facts: ["后台搜索仍在运行"],
        tone: "自然温和",
      },
    });

    expect(req.cacheableSystemPrefix).toBe("STATIC_CHARACTER_CARD_PREFIX");
    expect(req.dynamicContextAtTail).toBe(true);
    expect(req.dynamicSystemContext).toContain("当前情绪状态（覆写式实时槽位）");
    expect(req.dynamicSystemContext).toContain("当前情绪=calm");
    expect(req.dynamicSystemContext).toContain("发言意图：轻松问候用户");
    expect(req.dynamicSystemContext).toContain("后台搜索仍在运行");
    expect(req.dynamicSystemContext).toContain("语气提示：自然温和");
    // 未显式传 think 时，解耦发言路径默认关闭推理（disableReasoning: true）。
    expect(req.disableReasoning).toBe(true);
  });

  it("DecoupledSpeechQueue 将 think=off|on（默认 off）透传给 Talker，并把唯一 utteranceId 回写到 BotSpokeDelivery", async () => {
    const gateway = new MockChannelGateway({ modality: "text" });
    const captured: StreamChatRequest[] = [];
    const deliveries: BotSpokeDelivery[] = [];
    const llm = new FakeLlmClient({
      onStreamChat: (request) => {
        captured.push(request);
        return [request.disableReasoning ? "快回正文" : "深思正文"];
      },
    });
    // 刻意以 disableReasoning: false 构造 LlmTalker，验证单次 think="off" 仍能强制关闭本次推理。
    const talker = new LlmTalker({
      client: llm,
      cacheableSystemPrefix: "STATIC_CARD_PREFIX",
      disableReasoning: false,
    });
    const queue = new DecoupledSpeechQueue({
      gateway,
      talker,
      recentTurns: () => [{ role: "user", text: "你好" }],
      onBotSpoke: async (d) => {
        deliveries.push(d);
      },
    });

    try {
      // 1. 缺省 think -> 默认 off (disableReasoning: true)
      const rDefault = await queue.speak({
        sessionId: "s-think",
        turnId: "t-same",
        directive: { intent: "派发安抚", facts: ["已启动检索"] },
        mindState: makeMindState("s-think"),
      });
      // 2. 显式 think: "off" -> disableReasoning: true
      const rOff = await queue.speak({
        sessionId: "s-think",
        turnId: "t-same",
        directive: { intent: "简短确认", facts: ["收到"], think: "off" },
        mindState: makeMindState("s-think"),
      });
      // 3. 显式 think: "on" -> disableReasoning: false
      const rOn = await queue.speak({
        sessionId: "s-think",
        turnId: "t-same",
        directive: { intent: "复杂长文分析", facts: ["多维数据"], think: "on" },
        mindState: makeMindState("s-think"),
      });

      expect(captured).toHaveLength(3);
      expect(captured[0]?.disableReasoning).toBe(true);
      expect(captured[1]?.disableReasoning).toBe(true);
      expect(captured[2]?.disableReasoning).toBe(false);
      // 三次请求静态前缀与情绪槽位均保持原样不受影响
      for (const req of captured) {
        expect(req.cacheableSystemPrefix).toBe("STATIC_CARD_PREFIX");
        expect(req.dynamicContextAtTail).toBe(true);
        expect(req.dynamicSystemContext).toContain("当前情绪=calm");
      }

      // 同一 turnId 下的 3 条气泡拥有各自唯一且回写到 BotSpokeDelivery 的 utteranceId
      expect(deliveries).toHaveLength(3);
      const utteranceIds = deliveries.map((d) => d.utteranceId);
      expect(utteranceIds).toEqual([rDefault.utteranceId, rOff.utteranceId, rOn.utteranceId]);
      expect(new Set(utteranceIds).size).toBe(3);
    } finally {
      await queue.dispose();
    }
  });
});
