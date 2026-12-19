import { describe, expect, it, vi } from "vitest";
import {
  DefaultSpeechGate,
  type BotSpokeDelivery,
  type SpeechErrorContext,
  type TalkerRequest,
} from "../../speech-gate.js";
import { MockChannelGateway, MockTalker } from "../../testing.js";
import { FakeScheduler, makeMindState, makeSpark, makeStance } from "../helpers.js";
import { createGate } from "./support.js";

describe("DefaultSpeechGate delivery、barge-in 与生命周期", () => {
  it("sink 重入模拟 kernel 同一 session 锁时，barge-in 不死锁且只回报截断文本", async () => {
    const first = async function* (request: TalkerRequest): AsyncIterable<string> {
      yield "已播出。";
      await new Promise<void>((resolve) => {
        request.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      yield "尚未播出。";
    };
    const talker = new MockTalker([first]);
    let kernelQueue = Promise.resolve();
    const deliveries: BotSpokeDelivery[] = [];
    const inKernel = <T>(operation: () => Promise<T>): Promise<T> => {
      const result = kernelQueue.then(operation);
      kernelQueue = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    };
    const { gate, gateway } = createGate(talker, {
      onBotSpoke: async (delivery) => {
        await inKernel(async () => {
          deliveries.push(delivery);
        });
      },
    });
    await gate.onStanceFrame({
      sessionId: "session-1",
      userText: "问题",
      stance: makeStance({ posture: "BRIDGE" }),
      mindState: makeMindState(),
    });
    await vi.waitFor(() => expect(gateway.chunks).toHaveLength(1));

    await inKernel(() => gate.onUserBargeIn("session-1"));
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));
    expect(deliveries[0]?.actualSpokenText).toBe("已播出。");
    expect(deliveries[0]?.wasInterrupted).toBe(true);
    await gate.dispose();
  });

  it("barge-in 回传 actualSpokenText 时以渠道实际已播文本对账，且不泄漏到下一条", async () => {
    const first = async function* (request: TalkerRequest): AsyncIterable<string> {
      yield "已播出。";
      await new Promise<void>((resolve) => {
        request.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      yield "尚未播出。";
    };
    const talker = new MockTalker([first, ["新的回答。"]]);
    const { gate, deliveries } = createGate(talker);

    await gate.onStanceFrame({
      sessionId: "session-1",
      userText: "问题",
      stance: makeStance({ posture: "BRIDGE" }),
      mindState: makeMindState(),
    });
    await vi.waitFor(() => expect(talker.requests).toHaveLength(1));

    // 语音端只播出了前三个字；服务端缓冲里的“已播出。”被渠道回传文本覆盖。
    await gate.onUserBargeIn("session-1", "已播出");
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));
    expect(deliveries[0]).toMatchObject({ actualSpokenText: "已播出", wasInterrupted: true });

    // 覆盖只对被打断的那条 utterance 生效一次。
    await gate.onStanceFrame({
      sessionId: "session-1",
      userText: "新问题",
      stance: makeStance({ turnId: "turn-2", stateVersion: 2 }),
      mindState: makeMindState({ stateVersion: 2 }),
    });
    await vi.waitFor(() => expect(deliveries).toHaveLength(2));
    expect(deliveries[1]).toMatchObject({ actualSpokenText: "新的回答。", wasInterrupted: false });
    await gate.dispose();
  });

  it("没有活跃 utterance 时忽略回传文本，不影响后续交付", async () => {
    const talker = new MockTalker([["回答。"]]);
    const { gate, deliveries } = createGate(talker);

    await gate.onUserBargeIn("session-1", "上一轮残留文本");
    await gate.onStanceFrame({
      sessionId: "session-1",
      userText: "问题",
      stance: makeStance(),
      mindState: makeMindState(),
    });
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));
    expect(deliveries[0]?.actualSpokenText).toBe("回答。");
    await gate.dispose();
  });

  it("idle 阈值来自 gateway，逐 Spark 消费并回报实际 SparkIds", async () => {
    const talker = new MockTalker([["空闲进展一。"], ["空闲进展二。"]]);
    const { gate, deliveries } = createGate(talker);
    const mind = makeMindState({
      pendingSparks: [
        makeSpark({ sparkId: "opportunity", urgency: "OPPORTUNISTIC" }),
        makeSpark({ sparkId: "idle", urgency: "IDLE_PUSH" }),
      ],
    });
    await gate.onIdleTick("session-1", 99, mind);
    expect(talker.requests).toHaveLength(0);

    await gate.onIdleTick("session-1", 100, mind);
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));
    expect(deliveries[0]?.consumedSparkIds).toEqual(["idle"]);

    await gate.onIdleTick("session-1", 101, mind);
    await vi.waitFor(() => expect(deliveries).toHaveLength(2));
    expect(deliveries[1]?.consumedSparkIds).toEqual(["opportunity"]);

    await gate.onIdleTick("session-1", 102, mind);
    expect(talker.requests).toHaveLength(2);
    await gate.dispose();
  });

  it("SPARK_ADDED 的 INTERRUPT 可以无用户输入主动播报", async () => {
    const talker = new MockTalker([["重要进展。"]]);
    const { gate, deliveries } = createGate(talker);
    await gate.onMindStateUpdated({
      sessionId: "session-1",
      mindState: makeMindState({
        pendingSparks: [makeSpark({ sparkId: "urgent", urgency: "INTERRUPT" })],
      }),
      triggerReason: "SPARK_ADDED",
    });
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));
    expect(talker.requests[0]?.stance.posture).toBe("DIRECT");
    expect(talker.requests[0]?.stance.interruptCurrentSpeech).toBe(true);
    expect(deliveries[0]?.consumedSparkIds).toEqual(["urgent"]);
    await gate.dispose();
  });

  it("dispose 清理 HOLD timer，abort 活跃流并等待后台 delivery", async () => {
    const first = async function* (request: TalkerRequest): AsyncIterable<string> {
      yield "一。";
      yield "二。";
      await new Promise<void>((resolve) => {
        request.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    };
    const talker = new MockTalker([first, ["不会生成。"]]);
    const { gate, gateway, scheduler, deliveries } = createGate(talker);
    await gate.onStanceFrame({
      sessionId: "session-1",
      stance: makeStance({ posture: "BRIDGE" }),
      mindState: makeMindState(),
    });
    await vi.waitFor(() => expect(gateway.chunks.length).toBeGreaterThan(0));
    await gate.dispose();
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.wasInterrupted).toBe(true);

    await gate.onStanceFrame({
      sessionId: "session-2",
      stance: makeStance({ posture: "HOLD", holdTimeoutMs: 100 }),
      mindState: makeMindState({ sessionId: "session-2" }),
    });
    expect(scheduler.callbacks.size).toBe(0);
  });

  it("Talker 抛错时截断渠道，并通过 onError 报告会话/轮次/utterance 定位", async () => {
    const talker = new MockTalker();
    talker.enqueueHandler(() =>
      (async function* (): AsyncIterable<string> {
        yield "半句";
        throw new Error("upstream 401");
      })(),
    );
    const gateway = new MockChannelGateway({ idlePushThresholdMs: 100 });
    const deliveries: BotSpokeDelivery[] = [];
    const errors: { error: unknown; context: SpeechErrorContext | undefined }[] = [];
    const gate = new DefaultSpeechGate({
      gateway,
      talker,
      scheduler: new FakeScheduler(),
      recentTurns: () => [],
      onBotSpoke: async (delivery) => {
        deliveries.push(delivery);
      },
      onError: (error, context) => {
        errors.push({ error, context });
      },
    });

    await gate.onStanceFrame({
      sessionId: "session-1",
      userText: "hi",
      stance: makeStance(),
      mindState: makeMindState(),
    });
    await vi.waitFor(() => expect(errors).toHaveLength(1));

    expect(gateway.abortReasons.get("mock-channel:session-1:1")).toBe("TALKER_OR_GATEWAY_ERROR");
    expect(errors[0]?.error).toBeInstanceOf(Error);
    expect(errors[0]?.context).toEqual({
      sessionId: "session-1",
      turnId: "turn-1",
      utteranceId: "mock-channel:session-1:1",
    });
    // 已送达的半句仍按渠道实际文本对账，不因生成失败而丢失。
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));
    expect(deliveries[0]).toMatchObject({ actualSpokenText: "半句", wasInterrupted: true });
    await gate.dispose();
  });
});
