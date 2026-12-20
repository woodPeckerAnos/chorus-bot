import { EffectScope, type TurnSpeechRequest } from "@chorus-bot/contracts";
import { describe, expect, it, vi } from "vitest";
import type { BotSpokeDelivery, TalkerRequest } from "../speech-gate.js";
import { DefaultSpeechRunner } from "../speech-runner.js";
import { MockChannelGateway, MockTalker } from "../testing.js";
import { deferred, makeMindState } from "./helpers.js";
import { createGate } from "./speech-gate/support.js";

function makeDirectiveRequest(overrides: Partial<TurnSpeechRequest> = {}): TurnSpeechRequest {
  return {
    sessionId: "session-1",
    turnId: "turn-1",
    speechId: "speech-1",
    directive: { kind: "UTTER", mode: "initial", requiredFactIds: [] },
    mindState: makeMindState(),
    verifiedFacts: [],
    turnContext: { userMessage: "问题", recentHistory: [], spokenInThisTurn: [] },
    mindVersion: 1,
    scope: new EffectScope("directive-test"),
    ...overrides,
  };
}

function nextDirectiveRequest(suffix = "2"): TurnSpeechRequest {
  return makeDirectiveRequest({
    turnId: `turn-${suffix}`,
    speechId: `speech-${suffix}`,
    mindState: makeMindState({ stateVersion: 2 }),
    mindVersion: 2,
  });
}

describe("DefaultSpeechRunner 异常终态与取消生命周期", () => {
  it("stale directive 在 sink 重入同 session 队列时仍 exactly-once 空对账", async () => {
    const gateway = new MockChannelGateway();
    const talker = new MockTalker();
    const deliveries: BotSpokeDelivery[] = [];
    let runner: DefaultSpeechRunner | undefined;
    runner = new DefaultSpeechRunner({
      gateway,
      talker,
      recentTurns: () => [],
      onBotSpoke: async (delivery) => {
        // 模拟 sink -> kernel -> gate 的同 session 串行重入；若 startDirective
        // 在队列内 await sink，这里会永久死锁。
        await runner?.cancelDirective(delivery.sessionId, delivery.turnId, "SINK_REENTRY");
        deliveries.push(delivery);
      },
    });
    await runner.onMindStateUpdated({
      sessionId: "session-1",
      mindState: makeMindState({ stateVersion: 2 }),
      triggerReason: "WORKER_CLUE",
    });
    const stale = makeDirectiveRequest({
      turnId: "turn-stale",
      speechId: "speech-stale",
      directive: { kind: "ACK", maxChars: 20, focusHint: "过期确认" },
      mindVersion: 9,
    });

    runner.startDirective(stale);
    runner.startDirective(stale);

    await vi.waitFor(() => expect(deliveries).toHaveLength(1));
    expect(deliveries).toEqual([
      {
        sessionId: "session-1",
        turnId: "turn-stale",
        actualSpokenText: "",
        wasInterrupted: true,
        consumedSparkIds: [],
        speechKind: "ack",
        mindVersion: 9,
        speechId: "speech-stale",
      },
    ]);
    expect(talker.requests).toHaveLength(0);
    expect(gateway.events).toEqual([]);
    expect(stale.scope.state).toBe("DISPOSED");
    await runner.dispose();
    expect(deliveries).toHaveLength(1);
  });

  it("Talker 与 abort 双失败仍按已 push 文本对账、清 active 并允许新流", async () => {
    const talker = new MockTalker([
      async function* (): AsyncIterable<string> {
        yield "已推送半句";
        throw new Error("talker failed");
      },
      ["下一条回答"],
    ]);
    let abortCalls = 0;
    const gateway = new MockChannelGateway({
      beforeAbort: () => {
        abortCalls += 1;
        throw new Error("abort failed");
      },
    });
    const { gate, deliveries } = createGate(talker, { gateway });
    const first = makeDirectiveRequest();

    gate.startDirective(first);
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));
    expect(deliveries[0]).toMatchObject({
      speechId: "speech-1",
      actualSpokenText: "已推送半句",
      wasInterrupted: true,
      speechKind: "utter",
      mindVersion: 1,
    });
    expect(abortCalls).toBe(1);
    await vi.waitFor(() => expect(first.scope.state).toBe("DISPOSED"));

    const second = nextDirectiveRequest();
    gate.startDirective(second);
    await vi.waitFor(() => expect(deliveries).toHaveLength(2));
    expect(deliveries[1]).toMatchObject({
      speechId: "speech-2",
      actualSpokenText: "下一条回答",
      wasInterrupted: false,
    });
    await gate.dispose();
    expect(deliveries.filter((delivery) => delivery.speechId === "speech-1")).toHaveLength(1);
  });

  it("abort 失败且 Talker 无视 AbortSignal 时，250ms 后不阻塞新流或 dispose", async () => {
    const talker = new MockTalker([
      async function* (_request: TalkerRequest): AsyncIterable<string> {
        yield "旧片段";
        await new Promise<void>(() => undefined);
        yield "不应送达的旧污染";
      },
      ["新回答"],
    ]);
    let abortCalls = 0;
    const gateway = new MockChannelGateway({
      beforeAbort: () => {
        abortCalls += 1;
        throw new Error("abort unavailable");
      },
    });
    const { gate, scheduler, deliveries } = createGate(talker, { gateway });
    const first = makeDirectiveRequest();
    gate.startDirective(first);
    await vi.waitFor(() =>
      expect(gateway.chunks.map((chunk) => chunk.deltaText)).toEqual(["旧片段"]),
    );

    const second = nextDirectiveRequest();
    gate.startDirective(second);
    await vi.waitFor(() => expect(scheduler.callbacks.size).toBe(1));
    expect([...scheduler.callbacks.values()].map((callback) => callback.timeoutMs)).toEqual([250]);
    scheduler.runNext();

    await vi.waitFor(() => expect(deliveries).toHaveLength(2));
    expect(deliveries[0]).toMatchObject({
      speechId: "speech-1",
      actualSpokenText: "旧片段",
      wasInterrupted: true,
    });
    expect(deliveries[1]).toMatchObject({
      speechId: "speech-2",
      actualSpokenText: "新回答",
      wasInterrupted: false,
    });
    expect(abortCalls).toBe(1);
    expect(gateway.chunks.map((chunk) => chunk.deltaText)).toEqual(["旧片段", "新回答"]);
    expect(first.scope.state).toBe("DISPOSED");
    expect(scheduler.callbacks.size).toBe(0);

    await gate.dispose();
    expect(deliveries.filter((delivery) => delivery.speechId === "speech-1")).toHaveLength(1);
  });

  it("finishUtterance 抛错仍投递 interrupted 终端，且不残留 active", async () => {
    const talker = new MockTalker([["收尾前半句"], ["恢复后的回答"]]);
    let finishCalls = 0;
    let abortCalls = 0;
    const gateway = new MockChannelGateway({
      beforeFinish: () => {
        finishCalls += 1;
        if (finishCalls === 1) throw new Error("finish failed");
      },
      beforeAbort: () => {
        abortCalls += 1;
      },
    });
    const { gate, deliveries } = createGate(talker, { gateway });
    const first = makeDirectiveRequest();

    gate.startDirective(first);
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));
    expect(deliveries[0]).toMatchObject({
      speechId: "speech-1",
      actualSpokenText: "收尾前半句",
      wasInterrupted: true,
    });
    expect(abortCalls).toBe(0);
    await vi.waitFor(() => expect(first.scope.state).toBe("DISPOSED"));

    gate.startDirective(nextDirectiveRequest());
    await vi.waitFor(() => expect(deliveries).toHaveLength(2));
    expect(deliveries[1]).toMatchObject({
      speechId: "speech-2",
      actualSpokenText: "恢复后的回答",
      wasInterrupted: false,
    });
    await gate.dispose();
    expect(deliveries.filter((delivery) => delivery.speechId === "speech-1")).toHaveLength(1);
  });

  it("finish 不返回时取消宽限有界，迟到的真实结果不会重复投递", async () => {
    const finishStarted = deferred();
    const releaseFinish = deferred();
    const talker = new MockTalker([["等待收尾"], ["后续回答"]]);
    let finishCalls = 0;
    let abortCalls = 0;
    const gateway = new MockChannelGateway({
      beforeFinish: async () => {
        finishCalls += 1;
        if (finishCalls === 1) {
          finishStarted.resolve();
          await releaseFinish.promise;
        }
      },
      beforeAbort: () => {
        abortCalls += 1;
      },
    });
    const { gate, scheduler, deliveries } = createGate(talker, { gateway });
    const first = makeDirectiveRequest();
    gate.startDirective(first);
    await finishStarted.promise;

    const cancelling = gate.cancelDirective("session-1", "turn-1", "TEST_CANCEL");
    await vi.waitFor(() => expect(scheduler.callbacks.size).toBe(1));
    scheduler.runNext();
    await cancelling;
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));
    expect(deliveries[0]).toMatchObject({
      speechId: "speech-1",
      actualSpokenText: "等待收尾",
      wasInterrupted: true,
    });
    expect(abortCalls).toBe(0);
    expect(first.scope.state).toBe("DISPOSED");

    releaseFinish.resolve();
    await vi.waitFor(() =>
      expect(gateway.events.some((event) => event.type === "finish")).toBe(true),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(deliveries).toHaveLength(1);

    gate.startDirective(nextDirectiveRequest());
    await vi.waitFor(() => expect(deliveries).toHaveLength(2));
    await gate.dispose();
    expect(deliveries.filter((delivery) => delivery.speechId === "speech-1")).toHaveLength(1);
    expect(scheduler.callbacks.size).toBe(0);
  });
});
