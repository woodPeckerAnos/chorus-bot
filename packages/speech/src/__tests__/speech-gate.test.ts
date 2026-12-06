import { describe, expect, it, vi } from "vitest";
import type { TalkerRequest } from "../speech-gate.js";
import {
  DefaultSpeechGate,
  type BotSpokeDelivery,
} from "../speech-gate.js";
import { MockChannelGateway, MockTalker } from "../testing.js";
import { FakeScheduler, makeMindState, makeSpark, makeStance } from "./helpers.js";

function createGate(
  talker: MockTalker,
  options: {
    gateway?: MockChannelGateway;
    onBotSpoke?: (delivery: BotSpokeDelivery) => Promise<void>;
  } = {},
) {
  const gateway = options.gateway ?? new MockChannelGateway({ idlePushThresholdMs: 100 });
  const scheduler = new FakeScheduler();
  const deliveries: BotSpokeDelivery[] = [];
  const sink =
    options.onBotSpoke ??
    (async (delivery: BotSpokeDelivery): Promise<void> => {
      deliveries.push(delivery);
    });
  const gate = new DefaultSpeechGate({
    gateway,
    talker,
    scheduler,
    recentTurns: () => [],
    onBotSpoke: sink,
  });
  return { gate, gateway, scheduler, deliveries };
}

describe("DefaultSpeechGate", () => {
  it("DIRECT 逐 chunk begin/push/finish，跨 chunk 水合且回传渠道实际文本", async () => {
    const talker = new MockTalker([["城市是", "{{slot_", "city}}。"]]);
    const { gate, gateway, deliveries } = createGate(talker);

    await gate.onStanceFrame({
      sessionId: "session-1",
      userText: "城市？",
      stance: makeStance(),
      mindState: makeMindState({ passthroughSlots: { slot_city: "上海" } }),
    });
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));

    expect(gateway.events.map((event) => event.type)).toEqual([
      "begin",
      "push",
      "finish",
    ]);
    expect(gateway.chunks.map((chunk) => chunk.deltaText)).toEqual(["城市是上海。"]);
    expect(gateway.chunks[0]?.isFinal).toBe(true);
    expect(deliveries[0]).toEqual({
      sessionId: "session-1",
      turnId: "turn-1",
      actualSpokenText: "城市是上海。",
      wasInterrupted: false,
      consumedSparkIds: [],
    });
    await gate.dispose();
  });

  it("HOLD 到期前 WORKER_DONE 只释放一次 DIRECT，并取消 timer", async () => {
    const talker = new MockTalker([["完整回答。"], ["不应出现。"]]);
    const { gate, scheduler, deliveries } = createGate(talker);
    await gate.onStanceFrame({
      sessionId: "session-1",
      userText: "请完整回答",
      stance: makeStance({ posture: "HOLD", holdTimeoutMs: 1_800 }),
      mindState: makeMindState(),
    });
    expect(scheduler.callbacks.size).toBe(1);
    expect(talker.requests).toHaveLength(0);

    await gate.onMindStateUpdated({
      sessionId: "session-1",
      mindState: makeMindState({ stateVersion: 2, verifiedFacts: ["完成事实"] }),
      triggerReason: "WORKER_DONE",
      completedActionId: "action-1",
    });
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));
    expect(scheduler.callbacks.size).toBe(0);
    expect(talker.requests).toHaveLength(1);
    expect(talker.requests[0]?.stance.posture).toBe("DIRECT");
    expect(talker.requests[0]?.mindState.verifiedFacts).toEqual(["完成事实"]);

    scheduler.runNext();
    await gate.onMindStateUpdated({
      sessionId: "session-1",
      mindState: makeMindState({ stateVersion: 2, verifiedFacts: ["完成事实"] }),
      triggerReason: "WORKER_DONE",
    });
    expect(talker.requests).toHaveLength(1);
    await gate.dispose();
  });

  it("HOLD 到期自动转 BRIDGE，之后 DONE 不重复触发暖场", async () => {
    const talker = new MockTalker([["先解释已知内容。"]]);
    const { gate, scheduler, deliveries } = createGate(talker);
    await gate.onStanceFrame({
      sessionId: "session-1",
      userText: "问题",
      stance: makeStance({ posture: "HOLD", holdTimeoutMs: 20 }),
      mindState: makeMindState(),
    });
    scheduler.runNext();
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));
    expect(talker.requests[0]?.stance.posture).toBe("BRIDGE");

    await gate.onMindStateUpdated({
      sessionId: "session-1",
      mindState: makeMindState({ stateVersion: 2 }),
      triggerReason: "WORKER_DONE",
    });
    expect(talker.requests).toHaveLength(1);
    await gate.dispose();
  });

  it("暖场已自然结束后，事实型 WORKER_DONE 仍补发 DIRECT 完整回答", async () => {
    const talker = new MockTalker([["暖场。"], ["最终事实完整回答。"]]);
    const { gate, scheduler, deliveries } = createGate(talker);
    await gate.onStanceFrame({
      sessionId: "session-1",
      userText: "创作结果是什么？",
      stance: makeStance({ posture: "HOLD", holdTimeoutMs: 20 }),
      mindState: makeMindState(),
    });
    scheduler.runNext();
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));
    expect(talker.requests[0]?.stance.posture).toBe("BRIDGE");

    await gate.onMindStateUpdated({
      sessionId: "session-1",
      mindState: makeMindState({
        stateVersion: 2,
        verifiedFacts: ["作品已经完成"],
      }),
      triggerReason: "WORKER_DONE",
      completedActionId: "action-1",
    });
    await vi.waitFor(() => expect(deliveries).toHaveLength(2));
    expect(talker.requests).toHaveLength(2);
    expect(talker.requests[1]?.stance.posture).toBe("DIRECT");
    expect(talker.requests[1]?.userText).toBe("创作结果是什么？");
    expect(deliveries[1]?.actualSpokenText).toBe("最终事实完整回答。");
    await gate.dispose();
  });

  it("高版本事实型 DONE abort 旧流，旧 generation 后续 chunk 不污染新流", async () => {
    const first = async function* (request: TalkerRequest): AsyncIterable<string> {
      yield "旧一。";
      yield "旧二。";
      await new Promise<void>((resolve) => {
        if (request.signal.aborted) {
          resolve();
          return;
        }
        request.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      yield "旧流污染。";
    };
    const talker = new MockTalker([first, ["新一。新二。"]]);
    const { gate, gateway, deliveries } = createGate(talker);
    await gate.onStanceFrame({
      sessionId: "session-1",
      userText: "问题",
      stance: makeStance({ posture: "BRIDGE" }),
      mindState: makeMindState(),
    });
    await vi.waitFor(() => expect(gateway.chunks).toHaveLength(1));

    await gate.onMindStateUpdated({
      sessionId: "session-1",
      mindState: makeMindState({ stateVersion: 2, verifiedFacts: ["最终事实"] }),
      triggerReason: "WORKER_DONE",
    });
    await vi.waitFor(() => expect(deliveries).toHaveLength(2));

    expect(talker.requests).toHaveLength(2);
    expect(talker.requests[1]?.mindState.stateVersion).toBe(2);
    expect(talker.requests[1]?.stance.posture).toBe("DIRECT");
    expect(gateway.abortReasons.size).toBe(1);
    expect(deliveries[0]?.wasInterrupted).toBe(true);
    expect(deliveries[0]?.actualSpokenText).toBe("旧一。");
    expect(deliveries[1]?.actualSpokenText).toBe("新一。新二。");
    expect(gateway.events.map((event) => event.type)).toEqual([
      "begin",
      "push",
      "abort",
      "begin",
      "push",
      "finish",
    ]);
    expect(gateway.chunks.map((chunk) => chunk.deltaText)).not.toContain("旧流污染。");
    await gate.dispose();
  });

  it("Spark-only DONE 只更新快照，不打断活跃对话", async () => {
    const release = Promise.withResolvers<void>();
    const first = async function* (): AsyncIterable<string> {
      yield "正在说话。";
      yield "后半句。";
      await release.promise;
      yield "自然结束。";
    };
    const talker = new MockTalker([first]);
    const { gate, gateway } = createGate(talker);
    await gate.onStanceFrame({
      sessionId: "session-1",
      userText: "聊天",
      stance: makeStance({ posture: "BRIDGE" }),
      mindState: makeMindState(),
    });
    await vi.waitFor(() => expect(gateway.chunks).toHaveLength(1));

    await gate.onMindStateUpdated({
      sessionId: "session-1",
      mindState: makeMindState({
        stateVersion: 2,
        pendingSparks: [makeSpark({ urgency: "OPPORTUNISTIC" })],
      }),
      triggerReason: "WORKER_DONE",
    });
    expect(gateway.abortReasons.size).toBe(0);
    expect(talker.requests).toHaveLength(1);
    release.resolve();
    await vi.waitFor(() =>
      expect(gateway.events.map((event) => event.type)).toContain("finish"),
    );
    await gate.dispose();
  });

  it("sink 重入模拟 kernel 同一 session 锁时，barge-in 不死锁且只回报截断文本", async () => {
    const first = async function* (request: TalkerRequest): AsyncIterable<string> {
      yield "已播出。";
      yield "尚未播出。";
      await new Promise<void>((resolve) => {
        request.signal.addEventListener("abort", () => resolve(), { once: true });
      });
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
    expect(talker.requests[0]?.stance.posture).toBe("PREEMPT");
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
    await vi.waitFor(() => expect(gateway.chunks).toHaveLength(1));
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
});
