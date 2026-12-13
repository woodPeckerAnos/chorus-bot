import {
  EffectScope,
  createTurnLatencyTrace,
  getCurrentTurnTrace,
  runWithTurnTrace,
  type ScopeSnapshot,
  type TurnLatencyTrace,
} from "@chorus-bot/contracts";
import { describe, expect, it, vi } from "vitest";
import type { TalkerRequest } from "../speech-gate.js";
import { DefaultSpeechGate, type BotSpokeDelivery } from "../speech-gate.js";
import { MockChannelGateway, MockTalker } from "../testing.js";
import { FakeScheduler, deferred, makeMindState, makeStance } from "./helpers.js";

/** 递归汇总整棵作用域树的活跃定时器：打断后必须归零，不能留幽灵降级定时器。 */
function countActiveTimers(snapshot: ScopeSnapshot): number {
  return snapshot.children.reduce(
    (total, child) => total + countActiveTimers(child),
    snapshot.activeTimers,
  );
}

function listScopeNames(snapshot: ScopeSnapshot): string[] {
  return [
    snapshot.name,
    ...snapshot.children.flatMap((child) => listScopeNames(child)),
  ];
}

function turnScopeNames(gate: DefaultSpeechGate): string[] {
  return listScopeNames(gate.scopesSnapshot()).filter((name) =>
    name.startsWith("turn:"),
  );
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function createGate(
  talker: MockTalker,
  options: {
    readonly parentScope?: EffectScope;
    /** false 时不注入 FakeScheduler，HOLD 定时器走（可被 vi 伪造的）全局定时器。 */
    readonly useFakeScheduler?: boolean;
  } = {},
) {
  const gateway = new MockChannelGateway({ idlePushThresholdMs: 100 });
  const scheduler = new FakeScheduler();
  const deliveries: BotSpokeDelivery[] = [];
  const gate = new DefaultSpeechGate({
    gateway,
    talker,
    ...(options.useFakeScheduler === false ? {} : { scheduler }),
    recentTurns: () => [],
    onBotSpoke: async (delivery: BotSpokeDelivery): Promise<void> => {
      deliveries.push(delivery);
    },
    ...(options.parentScope !== undefined
      ? { parentScope: options.parentScope }
      : {}),
  });
  return { gate, gateway, scheduler, deliveries };
}

describe("DefaultSpeechGate 作用域收口", () => {
  it("HOLD 等待期间 interruptCurrentSpeech：推进时间后不触发幽灵 BRIDGE", async () => {
    const talker = new MockTalker([["直接回答。"], ["幽灵暖场。"]]);
    const { gate, scheduler, deliveries } = createGate(talker);

    await gate.onStanceFrame({
      sessionId: "session-1",
      userText: "快查一下",
      stance: makeStance({ posture: "HOLD", holdTimeoutMs: 1_800 }),
      mindState: makeMindState(),
    });
    expect(scheduler.callbacks.size).toBe(1);
    expect(countActiveTimers(gate.scopesSnapshot())).toBe(1);

    await gate.onStanceFrame({
      sessionId: "session-1",
      userText: "别说了",
      stance: makeStance({ posture: "DIRECT", interruptCurrentSpeech: true }),
      mindState: makeMindState({ stateVersion: 2 }),
    });
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));

    // 降级定时器已随 turn 作用域销毁：推进时间只能是 no-op。
    expect(scheduler.callbacks.size).toBe(0);
    scheduler.runNext();
    await flushMicrotasks();

    expect(talker.requests).toHaveLength(1);
    expect(talker.requests[0]?.stance.posture).toBe("DIRECT");
    expect(countActiveTimers(gate.scopesSnapshot())).toBe(0);
    await gate.dispose();
  });

  it("HOLD 等待期间 barge-in：真实定时器推进后仍不触发降级发言", async () => {
    vi.useFakeTimers();
    try {
      const talker = new MockTalker([["幽灵暖场。"]]);
      const { gate, deliveries } = createGate(talker, {
        useFakeScheduler: false,
      });

      await gate.onStanceFrame({
        sessionId: "session-1",
        userText: "帮我查价格",
        stance: makeStance({ posture: "HOLD", holdTimeoutMs: 1_800 }),
        mindState: makeMindState(),
      });
      expect(countActiveTimers(gate.scopesSnapshot())).toBe(1);

      await gate.onUserBargeIn("session-1", "已播出");
      // 越过 holdTimeoutMs：被打断的那一轮不允许再降级成 BRIDGE。
      await vi.advanceTimersByTimeAsync(5_000);

      expect(talker.requests).toHaveLength(0);
      expect(deliveries).toHaveLength(0);
      expect(countActiveTimers(gate.scopesSnapshot())).toBe(0);
      await gate.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("HOLD 正常到期降级 BRIDGE：显式恢复原 trace，一次性定时器已从快照摘除", async () => {
    const talkerTraces: Array<TurnLatencyTrace | undefined> = [];
    const talker = new MockTalker([
      async function* (): AsyncIterable<string> {
        talkerTraces.push(getCurrentTurnTrace());
        yield "暖场。";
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
    expect(countActiveTimers(gate.scopesSnapshot())).toBe(1);

    // 在另一个 Turn 上下文中手动触发定时器：排除隐式 ALS 碰巧传递。
    runWithTurnTrace(otherTrace, () => scheduler.runNext());
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));

    expect(talkerTraces[0]).toBe(trace);
    expect(talker.requests[0]?.stance.posture).toBe("BRIDGE");
    // 一次性定时器自然触发后已自动摘除。
    expect(scheduler.callbacks.size).toBe(0);
    expect(countActiveTimers(gate.scopesSnapshot())).toBe(0);
    expect(otherTrace.holdWaitMs).toBe(0);
    expect(otherTrace.tTalkerDispatch).toBeUndefined();
    await gate.dispose();
  });

  it("正常发言结束后 turn:* 子域被摘除，只保留会话子域", async () => {
    const release = deferred();
    const talker = new MockTalker([
      async function* (): AsyncIterable<string> {
        yield "前半句。";
        await release.promise;
        yield "后半句。";
      },
    ]);
    const { gate, gateway, deliveries } = createGate(talker);

    await gate.onStanceFrame({
      sessionId: "session-1",
      userText: "问题",
      stance: makeStance(),
      mindState: makeMindState(),
    });
    await vi.waitFor(() => expect(gateway.chunks).toHaveLength(1));
    // 发言进行中：本轮资源确实挂在 turn 作用域下。
    expect(turnScopeNames(gate)).toEqual(["turn:turn-1"]);

    release.resolve();
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));
    await vi.waitFor(() => expect(turnScopeNames(gate)).toEqual([]));

    const names = listScopeNames(gate.scopesSnapshot());
    expect(gate.scopesSnapshot().name).toBe("speech-gate");
    expect(names).toContain("speech:session-1");
    expect(countActiveTimers(gate.scopesSnapshot())).toBe(0);
    await gate.dispose();
  });

  it("parentScope 停机触发同一套收尾：活跃流被截断对账", async () => {
    const parent = new EffectScope("app:bot-web");
    const talker = new MockTalker([
      async function* (request: TalkerRequest): AsyncIterable<string> {
        yield "已播出。";
        await new Promise<void>((resolve) => {
          if (request.signal.aborted) {
            resolve();
            return;
          }
          request.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        yield "尚未播出。";
      },
    ]);
    const { gate, gateway, deliveries } = createGate(talker, {
      parentScope: parent,
    });

    await gate.onStanceFrame({
      sessionId: "session-1",
      userText: "问题",
      stance: makeStance({ posture: "BRIDGE" }),
      mindState: makeMindState(),
    });
    await vi.waitFor(() => expect(gateway.chunks).toHaveLength(1));
    expect(listScopeNames(parent.snapshot())).toContain("speech-gate");
    expect(gate.scope.signal.aborted).toBe(false);

    await parent.dispose("app shutdown");

    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({
      actualSpokenText: "已播出。",
      wasInterrupted: true,
    });
    expect(gateway.chunks.map((chunk) => chunk.deltaText)).not.toContain("尚未播出。");
    expect(gate.scopesSnapshot().state).toBe("DISPOSED");
    // dispose() 幂等：重复调用复用同一个已完成报告。
    await gate.dispose();
    expect(gate.scopesSnapshot().state).toBe("DISPOSED");
  });
});
