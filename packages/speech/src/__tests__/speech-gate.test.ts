import { performance } from "node:perf_hooks";
import {
  createTurnLatencyTrace,
  getCurrentTurnTrace,
  runWithTurnTrace,
  type TurnLatencyTrace,
} from "@chorus-bot/contracts";
import { describe, expect, it, vi } from "vitest";
import type { TalkerRequest, SpeechErrorContext } from "../speech-gate.js";
import {
  DefaultSpeechGate,
  type BotSpokeDelivery,
} from "../speech-gate.js";
import { MockChannelGateway, MockTalker } from "../testing.js";
import {
  FakeScheduler,
  deferred,
  makeMindState,
  makeSpark,
  makeStance,
} from "./helpers.js";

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

function expectNonNegativeLatencySegments(trace: TurnLatencyTrace): void {
  const segments = [
    (trace.tStep0End ?? 0) - trace.tIngress,
    (trace.tTalkerDispatch ?? 0) - (trace.tStep0End ?? 0) - trace.holdWaitMs,
    (trace.tLlmFirstContent ?? 0) - (trace.tTalkerDispatch ?? 0),
    (trace.tGatewayFirstChunk ?? 0) - (trace.tLlmFirstContent ?? 0),
  ];
  for (const segment of segments) {
    expect(Number.isFinite(segment)).toBe(true);
    expect(segment).toBeGreaterThanOrEqual(0);
  }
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
      "push",
      "finish",
    ]);
    expect(gateway.chunks.map((chunk) => chunk.deltaText)).toEqual([
      "城市是",
      "上海。",
    ]);
    expect(gateway.chunks.every((chunk) => !chunk.isFinal)).toBe(true);
    expect(deliveries[0]).toEqual({
      sessionId: "session-1",
      turnId: "turn-1",
      actualSpokenText: "城市是上海。",
      wasInterrupted: false,
      consumedSparkIds: [],
    });
    await gate.dispose();
  });

  it("首个普通 talker chunk 立即可见，不等待下一块或 finish", async () => {
    const release = deferred();
    const first = async function* (): AsyncIterable<string> {
      yield "首块";
      await release.promise;
      yield "第二块";
    };
    const talker = new MockTalker([first]);
    const { gate, gateway, deliveries } = createGate(talker);
    const trace = createTurnLatencyTrace("session-1", "turn-1");

    await runWithTurnTrace(trace, () =>
      gate.onStanceFrame({
        sessionId: "session-1",
        stance: makeStance(),
        mindState: makeMindState(),
      }),
    );
    await vi.waitFor(() => expect(gateway.chunks).toHaveLength(1));
    expect(gateway.chunks[0]).toMatchObject({
      deltaText: "首块",
      isFinal: false,
    });
    expect(gateway.events.map((event) => event.type)).toEqual(["begin", "push"]);
    expect(deliveries).toHaveLength(0);
    expect(trace.tTalkerDispatch).toEqual(expect.any(Number));
    expect(trace.tGatewayFirstChunk).toEqual(expect.any(Number));

    release.resolve();
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));
    expect(gateway.chunks.map((chunk) => chunk.deltaText)).toEqual([
      "首块",
      "第二块",
    ]);
    expect(gateway.chunks.every((chunk) => !chunk.isFinal)).toBe(true);
    expect(gateway.events.map((event) => event.type)).toEqual([
      "begin",
      "push",
      "push",
      "finish",
    ]);
    await gate.dispose();
  });

  it("合法 slot 全部水合为空时保留安全回退且不 push 空 final chunk", async () => {
    const talker = new MockTalker([["{{slot_missing}}"]]);
    const { gate, gateway, deliveries } = createGate(talker);
    await gate.onStanceFrame({
      sessionId: "session-1",
      stance: makeStance(),
      mindState: makeMindState(),
    });
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));

    expect(gateway.chunks).toHaveLength(1);
    expect(gateway.chunks[0]?.deltaText).toBe(
      "请补充关键细节，以便基于已确认的信息准确回答。",
    );
    expect(gateway.chunks[0]?.isFinal).toBe(false);
    expect(gateway.events.map((event) => event.type)).toEqual([
      "begin",
      "push",
      "finish",
    ]);
    await gate.dispose();
  });

  it("HOLD 到期显式恢复原 Turn trace，累计等待且四段时间不串台", async () => {
    const talkerTraces: Array<TurnLatencyTrace | undefined> = [];
    const talker = new MockTalker([
      async function* (): AsyncIterable<string> {
        const trace = getCurrentTurnTrace();
        talkerTraces.push(trace);
        if (trace !== undefined) {
          // MockTalker 是零网络 LLM 替身，在内容入口补齐同口径标记。
          const now = performance.now();
          trace.tLlmFirstRawSse ??= now;
          trace.tLlmFirstContent ??= now;
        }
        yield "暖场。";
      },
    ]);
    let gatewayTrace: TurnLatencyTrace | undefined;
    const gateway = new MockChannelGateway({
      idlePushThresholdMs: 100,
      beforePush: () => {
        gatewayTrace = getCurrentTurnTrace();
      },
    });
    const { gate, scheduler, deliveries } = createGate(talker, { gateway });
    const trace = createTurnLatencyTrace("session-1", "turn-1");
    trace.tStep0Start = trace.tIngress;
    trace.tStep0End = performance.now();
    const otherTrace = createTurnLatencyTrace("session-2", "turn-2");

    await runWithTurnTrace(trace, () =>
      gate.onStanceFrame({
        sessionId: "session-1",
        userText: "问题",
        stance: makeStance({ posture: "HOLD", holdTimeoutMs: 20 }),
        mindState: makeMindState(),
      }),
    );
    // 在另一个 Turn 中手动触发 FakeScheduler，排除隐式 ALS 碰巧传递。
    runWithTurnTrace(otherTrace, () => scheduler.runNext());
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));

    expect(talkerTraces[0]).toBe(trace);
    expect(gatewayTrace).toBe(trace);
    expect(trace.holdWaitMs).toBeGreaterThanOrEqual(0);
    expectNonNegativeLatencySegments(trace);
    expect(otherTrace.holdWaitMs).toBe(0);
    expect(otherTrace.tTalkerDispatch).toBeUndefined();
    expect(otherTrace.tLlmFirstContent).toBeUndefined();
    expect(otherTrace.tGatewayFirstChunk).toBeUndefined();
    await gate.dispose();
  });

  it("WORKER_DONE 提前释放 HOLD 同样恢复原 trace 并只累计一次等待", async () => {
    const talkerTraces: Array<TurnLatencyTrace | undefined> = [];
    const talker = new MockTalker([
      async function* (): AsyncIterable<string> {
        talkerTraces.push(getCurrentTurnTrace());
        yield "完成回答。";
      },
    ]);
    const { gate, scheduler, deliveries } = createGate(talker);
    const trace = createTurnLatencyTrace("session-1", "turn-1");
    const otherTrace = createTurnLatencyTrace("session-2", "turn-2");

    await runWithTurnTrace(trace, () =>
      gate.onStanceFrame({
        sessionId: "session-1",
        userText: "问题",
        stance: makeStance({ posture: "HOLD", holdTimeoutMs: 20 }),
        mindState: makeMindState(),
      }),
    );
    await runWithTurnTrace(otherTrace, () =>
      gate.onMindStateUpdated({
        sessionId: "session-1",
        mindState: makeMindState({
          stateVersion: 2,
          verifiedFacts: ["完成事实"],
        }),
        triggerReason: "WORKER_DONE",
      }),
    );
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));

    expect(talkerTraces[0]).toBe(trace);
    expect(trace.holdWaitMs).toBeGreaterThanOrEqual(0);
    expect(trace.tTalkerDispatch).toEqual(expect.any(Number));
    expect(trace.tGatewayFirstChunk).toEqual(expect.any(Number));
    expect(otherTrace.holdWaitMs).toBe(0);
    expect(otherTrace.tTalkerDispatch).toBeUndefined();
    expect(otherTrace.tGatewayFirstChunk).toBeUndefined();
    expect(scheduler.callbacks.size).toBe(0);
    const recordedWait = trace.holdWaitMs;
    scheduler.runNext();
    expect(trace.holdWaitMs).toBe(recordedWait);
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

  it("interrupt=true + BRIDGE（改口重做）：先熔断旧流截断对账，再发起新 BRIDGE 流", async () => {
    const first = async function* (request: TalkerRequest): AsyncIterable<string> {
      yield "旧暖场前半句。";
      await new Promise<void>((resolve) => {
        if (request.signal.aborted) {
          resolve();
          return;
        }
        request.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      yield "旧流污染。";
    };
    const talker = new MockTalker([first, ["新任务先暖场。"]]);
    const { gate, gateway, deliveries } = createGate(talker);
    await gate.onStanceFrame({
      sessionId: "session-1",
      userText: "画一张水彩",
      stance: makeStance({ posture: "BRIDGE" }),
      mindState: makeMindState(),
    });
    await vi.waitFor(() => expect(gateway.chunks).toHaveLength(1));

    await gate.onStanceFrame({
      sessionId: "session-1",
      userText: "别画水彩了，改画赛博朋克",
      stance: makeStance({
        posture: "BRIDGE",
        interruptCurrentSpeech: true,
        inflightActions: [{ actionId: "a2", capId: "creative_image_gen", intent: "画赛博朋克", etaTier: "LONG" }],
      }),
      mindState: makeMindState({ stateVersion: 2 }),
    });
    await vi.waitFor(() => expect(deliveries).toHaveLength(2));

    // 阶段 1 熔断：旧流被 INTERRUPT_CURRENT_SPEECH 截断并完成截断对账；
    // 阶段 2 派发：新流仍按 BRIDGE 姿态开口，inflightActions 完整透传。
    expect([...gateway.abortReasons.values()]).toContain("INTERRUPT_CURRENT_SPEECH");
    expect(deliveries[0]?.wasInterrupted).toBe(true);
    expect(deliveries[0]?.actualSpokenText).toBe("旧暖场前半句。");
    expect(talker.requests).toHaveLength(2);
    expect(talker.requests[1]?.stance.posture).toBe("BRIDGE");
    expect(talker.requests[1]?.stance.interruptCurrentSpeech).toBe(true);
    expect(talker.requests[1]?.stance.inflightActions).toHaveLength(1);
    expect(talker.requests[1]?.stance.forbidClaimingIncapacity).toBe(true);
    expect(deliveries[1]?.actualSpokenText).toBe("新任务先暖场。");
    expect(gateway.chunks.map((chunk) => chunk.deltaText)).not.toContain("旧流污染。");
    await gate.dispose();
  });

  it("interrupt=true + DIRECT（纯叫停）：熔断旧流后自然简短回应停止", async () => {
    const first = async function* (request: TalkerRequest): AsyncIterable<string> {
      yield "还在念旧结果。";
      await new Promise<void>((resolve) => {
        if (request.signal.aborted) {
          resolve();
          return;
        }
        request.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    };
    const talker = new MockTalker([first, ["好，已停。"]]);
    const { gate, gateway, deliveries } = createGate(talker);
    await gate.onStanceFrame({
      sessionId: "session-1",
      userText: "帮我查价格",
      stance: makeStance({ posture: "BRIDGE" }),
      mindState: makeMindState(),
    });
    await vi.waitFor(() => expect(gateway.chunks).toHaveLength(1));

    await gate.onStanceFrame({
      sessionId: "session-1",
      userText: "算了，别查了",
      stance: makeStance({ posture: "DIRECT", interruptCurrentSpeech: true }),
      mindState: makeMindState({ stateVersion: 2 }),
    });
    await vi.waitFor(() => expect(deliveries).toHaveLength(2));

    expect([...gateway.abortReasons.values()]).toContain("INTERRUPT_CURRENT_SPEECH");
    expect(deliveries[0]?.wasInterrupted).toBe(true);
    expect(talker.requests[1]?.stance.posture).toBe("DIRECT");
    expect(deliveries[1]?.actualSpokenText).toBe("好，已停。");
    await gate.dispose();
  });

  it("interrupt=true 取消未到期 HOLD 定时器并立即回应，HOLD 降级不再触发", async () => {
    const talker = new MockTalker([["不等了，直接说。"]]);
    const { gate, scheduler, deliveries } = createGate(talker);
    await gate.onStanceFrame({
      sessionId: "session-1",
      userText: "快查一下",
      stance: makeStance({ posture: "HOLD", holdTimeoutMs: 1_800 }),
      mindState: makeMindState(),
    });
    expect(scheduler.callbacks.size).toBe(1);

    await gate.onStanceFrame({
      sessionId: "session-1",
      userText: "别说了",
      stance: makeStance({ posture: "DIRECT", interruptCurrentSpeech: true }),
      mindState: makeMindState({ stateVersion: 2 }),
    });
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));
    expect(scheduler.callbacks.size).toBe(0);
    expect(talker.requests[0]?.stance.posture).toBe("DIRECT");
    await gate.dispose();
  });

  it("高版本事实型 DONE abort 旧流，旧 generation 后续 chunk 不污染新流", async () => {
    const first = async function* (request: TalkerRequest): AsyncIterable<string> {
      yield "旧一。";
      await new Promise<void>((resolve) => {
        if (request.signal.aborted) {
          resolve();
          return;
        }
        request.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      yield "旧二。";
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
    await vi.waitFor(() => expect(gateway.chunks.length).toBeGreaterThan(0));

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
    talker.enqueueHandler(() => (async function* (): AsyncIterable<string> {
      yield "半句";
      throw new Error("upstream 401");
    })());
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
