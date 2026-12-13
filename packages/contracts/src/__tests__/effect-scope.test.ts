import { describe, expect, it, vi } from "vitest";

import {
  EffectScope,
  type DisposeErrorEntry,
  type ScopeTimers,
} from "../effect-scope.js";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** 可手动推进的定时器边界：让断言不依赖真实时间。 */
function fakeTimers(): ScopeTimers & { fire(handle: unknown): void; size(): number } {
  const handles = new Map<number, () => void>();
  let sequence = 0;
  const register = (callback: () => void): number => {
    const id = ++sequence;
    handles.set(id, callback);
    return id;
  };
  return {
    setTimeout: (callback) => register(callback),
    clearTimeout: (handle) => {
      handles.delete(handle as number);
    },
    setInterval: (callback) => register(callback),
    clearInterval: (handle) => {
      handles.delete(handle as number);
    },
    fire: (handle) => {
      const callback = handles.get(handle as number);
      handles.delete(handle as number);
      callback?.();
    },
    size: () => handles.size,
  };
}

describe("EffectScope", () => {
  it("严格 LIFO：先子域后自身，且各自按注册逆序逐个 await", async () => {
    const order: string[] = [];
    const parent = new EffectScope("parent");
    parent.onDispose("A", () => {
      order.push("A");
    });
    parent.onDispose("B", async () => {
      await flushMicrotasks();
      order.push("B");
    });
    const child = parent.fork("child");
    child.onDispose("C", () => {
      order.push("C");
    });
    child.onDispose("D", () => {
      order.push("D");
    });

    const report = await parent.dispose("test");

    expect(order).toEqual(["D", "C", "B", "A"]);
    expect(report.errors).toEqual([]);
    expect(parent.state).toBe("DISPOSED");
    expect(child.state).toBe("DISPOSED");
  });

  it("单步超时与异常隔离：记录 TIMEOUT / ERROR 且其余清理项照常执行", async () => {
    const observed: DisposeErrorEntry[] = [];
    const scope = new EffectScope("isolated", {
      defaultStepTimeoutMs: 20,
      onCleanupError: (entry) => observed.push(entry),
    });
    const ran: string[] = [];
    scope.onDispose("hang", () => new Promise<void>(() => undefined));
    scope.onDispose("boom", () => {
      throw new Error("清理失败");
    });
    scope.onDispose("ok", () => {
      ran.push("ok");
    });

    const report = await scope.dispose("test");

    expect(ran).toEqual(["ok"]);
    expect(report.errors.map((entry) => [entry.label, entry.reason])).toEqual([
      ["boom", "ERROR"],
      ["hang", "TIMEOUT"],
    ]);
    expect(report.errors[0]?.scopeName).toBe("isolated");
    expect(observed).toHaveLength(2);
    expect(scope.state).toBe("DISPOSED");
  });

  it("子域清理失败会汇总进父域报告，便于停机排查", async () => {
    const parent = new EffectScope("parent");
    const child = parent.fork("child");
    child.onDispose("boom", () => {
      throw new Error("子域清理失败");
    });

    const report = await parent.dispose("test");

    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toMatchObject({
      scopeName: "child",
      label: "boom",
      reason: "ERROR",
    });
  });

  it("幂等 dispose：并发与重复调用复用同一份报告，清理只跑一轮", async () => {
    const scope = new EffectScope("idempotent");
    const cleanup = vi.fn();
    scope.onDispose("once", cleanup);

    const first = scope.dispose("first");
    const second = scope.dispose("second");
    expect(second).toBe(first);

    const [reportA, reportB] = await Promise.all([first, second]);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(reportA).toBe(reportB);
    expect(await scope.dispose("third")).toBe(reportA);
  });

  it("子域早退零泄漏：100 个短命子域 dispose 后父域不再持有引用", async () => {
    const parent = new EffectScope("long-lived");
    for (let index = 0; index < 100; index += 1) {
      const child = parent.fork(`short:${index}`);
      child.onDispose("noop", () => undefined);
      await child.dispose("finished");
    }

    expect(parent.snapshot().children).toHaveLength(0);
    expect(parent.snapshot().state).toBe("ACTIVE");
  });

  it("一次性 setTimeout 自然触发后自动摘除，setInterval 在销毁时清除", async () => {
    const timers = fakeTimers();
    const scope = new EffectScope("timers", { timers });
    const fired = vi.fn();
    const tick = vi.fn();

    const handle = scope.setTimeout("debounce", fired, 900);
    scope.setInterval("heartbeat", tick, 3_000);
    expect(scope.snapshot().activeTimers).toBe(2);
    expect(scope.snapshot().cleanupLabels).toEqual(["timer:debounce", "interval:heartbeat"]);

    timers.fire(1);
    expect(fired).toHaveBeenCalledTimes(1);
    expect(scope.snapshot().activeTimers).toBe(1);

    handle();
    expect(timers.size()).toBe(1);
    await scope.dispose("test");
    expect(timers.size()).toBe(0);
    expect(tick).not.toHaveBeenCalled();
  });

  it("竞态补清理：对已 DISPOSED 作用域登记的清理项立刻异步执行一次", async () => {
    const scope = new EffectScope("race");
    await scope.dispose("test");
    const late = vi.fn();

    scope.onDispose("late", late);
    expect(late).not.toHaveBeenCalled();
    await flushMicrotasks();

    expect(late).toHaveBeenCalledTimes(1);
    expect(scope.snapshot().activeCleanups).toBe(0);
  });

  it("销毁同步中止 signal；父域已非 ACTIVE 时 fork 返回已中止子域", async () => {
    const parent = new EffectScope("parent");
    const aborted = vi.fn();
    parent.signal.addEventListener("abort", aborted, { once: true });
    const child = parent.fork("child");
    child.setTimeout("hold-fallback", () => undefined, 1_800);

    const disposing = parent.dispose("shutdown");
    expect(parent.signal.aborted).toBe(true);
    expect(aborted).toHaveBeenCalledTimes(1);
    await disposing;

    const orphan = parent.fork("orphan");
    expect(orphan.signal.aborted).toBe(true);
    await flushMicrotasks();
    expect(orphan.state).toBe("DISPOSED");
  });

  it("snapshot 只含元信息与标签，不泄漏清理项闭包内容", async () => {
    const root = new EffectScope("app:bot-web");
    const child = root.fork("sse:s1");
    child.onDispose("bus-subscribe", () => undefined);
    child.setInterval("sse-heartbeat", () => undefined, 3_000);

    const snapshot = root.snapshot();
    expect(snapshot).toMatchObject({
      name: "app:bot-web",
      state: "ACTIVE",
      aborted: false,
      activeCleanups: 0,
      activeTimers: 0,
      cleanupLabels: [],
    });
    expect(snapshot.children).toHaveLength(1);
    expect(snapshot.children[0]).toMatchObject({
      name: "sse:s1",
      activeCleanups: 1,
      activeTimers: 1,
      cleanupLabels: ["bus-subscribe", "interval:sse-heartbeat"],
    });
    expect(Number.isNaN(Date.parse(snapshot.createdAt))).toBe(false);
    expect(snapshot.uptimeMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(snapshot)).not.toContain("function");
  });
});
