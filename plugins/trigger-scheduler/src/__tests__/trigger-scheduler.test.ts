import { afterEach, describe, expect, it, vi } from "vitest";

import { TriggerScheduler } from "../trigger-scheduler.js";

const schedulers: TriggerScheduler[] = [];

function track(scheduler: TriggerScheduler): TriggerScheduler {
  schedulers.push(scheduler);
  return scheduler;
}

afterEach(() => {
  for (const scheduler of schedulers.splice(0)) scheduler.dispose();
  vi.useRealTimers();
});

describe("TriggerScheduler manual ticks", () => {
  it("dispatches sessionId/source/payload once when due", async () => {
    let now = 1_000;
    const callback = vi.fn();
    const scheduler = track(new TriggerScheduler(callback, { autoStart: false, now: () => now }));
    const registration = scheduler.register({
      sessionId: "session-1",
      source: "calendar",
      payload: { event: "standup" },
      delayMs: 100,
    });

    await scheduler.tick(1_099);
    expect(callback).not.toHaveBeenCalled();
    now = 1_100;
    await scheduler.tick();
    expect(callback).toHaveBeenCalledExactlyOnceWith("session-1", "calendar", { event: "standup" });
    expect(scheduler.listTriggers()).toEqual([]);

    await scheduler.tick(2_000);
    expect(callback).toHaveBeenCalledOnce();
    registration.dispose();
  });

  it("coalesces missed recurring intervals and supports registration disposal", async () => {
    const callback = vi.fn();
    const scheduler = track(new TriggerScheduler(callback, { autoStart: false, now: () => 0 }));
    const recurring = scheduler.register({
      sessionId: "session-recurring",
      source: "heartbeat",
      intervalMs: 100,
    });
    const cancelled = scheduler.register({
      sessionId: "session-cancelled",
      source: "cancelled",
      delayMs: 50,
    });
    cancelled.dispose();

    await scheduler.tick(350);
    expect(callback).toHaveBeenCalledOnce();
    expect(callback).toHaveBeenCalledWith("session-recurring", "heartbeat", {});
    expect(scheduler.listTriggers()[0]).toEqual(
      expect.objectContaining({
        id: recurring.id,
        dueAt: 400,
        runCount: 1,
      }),
    );
    await scheduler.tick(399);
    expect(callback).toHaveBeenCalledOnce();
    await scheduler.tick(400);
    expect(callback).toHaveBeenCalledTimes(2);

    recurring.dispose();
    await scheduler.tick(1_000);
    expect(callback).toHaveBeenCalledTimes(2);
  });

  it("isolates callback failures and preserves later triggers", async () => {
    const onError = vi.fn();
    const callback = vi.fn((sessionId: string) => {
      if (sessionId === "bad") throw new Error("kernel unavailable");
    });
    const scheduler = track(
      new TriggerScheduler(callback, { autoStart: false, now: () => 0, onError }),
    );
    scheduler.register({ sessionId: "bad", source: "test" });
    scheduler.register({ sessionId: "good", source: "test" });

    await expect(scheduler.tick(0)).resolves.toBeUndefined();
    expect(callback).toHaveBeenCalledTimes(2);
    expect(callback).toHaveBeenLastCalledWith("good", "test", {});
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]?.[0]).toEqual(new Error("kernel unavailable"));
  });

  it("does not re-enter while an asynchronous callback is running", async () => {
    let release: (() => void) | undefined;
    const callback = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const scheduler = track(new TriggerScheduler(callback, { autoStart: false, now: () => 0 }));
    scheduler.register({ sessionId: "slow", source: "test" });

    const first = scheduler.tick(0);
    const second = scheduler.tick(1);
    expect(second).toBe(first);
    expect(callback).toHaveBeenCalledOnce();
    release?.();
    await first;
    scheduler.dispose();
  });
});

describe("TriggerScheduler timer lifecycle", () => {
  it("runs automatic timer ticks and stops them on dispose", async () => {
    vi.useFakeTimers();
    const callback = vi.fn();
    const scheduler = track(new TriggerScheduler(callback, { tickIntervalMs: 10 }));
    scheduler.register({ sessionId: "timer", source: "timeout", delayMs: 1 });

    await vi.advanceTimersByTimeAsync(11);
    expect(callback).toHaveBeenCalledOnce();
    scheduler.dispose();
    scheduler.dispose();
    await vi.advanceTimersByTimeAsync(100);
    expect(callback).toHaveBeenCalledOnce();
    expect(() => scheduler.register({ sessionId: "late", source: "test" })).toThrow(/disposed/u);
    expect(() => scheduler.start()).toThrow(/disposed/u);
  });

  it("validates registration and timer inputs", () => {
    const scheduler = track(new TriggerScheduler(vi.fn(), { autoStart: false }));
    expect(() => scheduler.register({ sessionId: "", source: "test" })).toThrow(/sessionId/u);
    expect(() => scheduler.register({ sessionId: "s", source: "" })).toThrow(/source/u);
    expect(() => scheduler.register({ sessionId: "s", source: "t", delayMs: -1 })).toThrow(
      RangeError,
    );
    expect(() => scheduler.register({ sessionId: "s", source: "t", intervalMs: 0 })).toThrow(
      RangeError,
    );
  });
});
