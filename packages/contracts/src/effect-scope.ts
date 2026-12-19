import { randomUUID } from "node:crypto";

/**
 * 轻量树状作用域：资源的所有权与销毁。
 *
 * 与 AsyncLocalStorage（TurnLatencyTrace）严格正交：ALS 追踪单轮请求的时间因果，
 * 这里只管资源在空间上的归属与释放顺序。没有 Proxy，也不提供动态服务容器；
 * 所有协作者仍由组合根显式构造注入。
 *
 * 不变量：
 *  1. dispose 幂等：并发/重复调用复用同一个 Promise<DisposeReport>。
 *  2. 严格 LIFO：先中止 signal，再按注册逆序逐个 await 子域，最后按注册逆序
 *     逐个 await 自身登记的清理项。
 *  3. 单步隔离：每个清理项都有独立超时守卫；抛错或超时只记入 errors，绝不中断
 *     其余子域与资源的释放。
 *  4. 竞态兜底：对非 ACTIVE 作用域登记的清理项立刻（异步）执行。
 */

export type ScopeState = "ACTIVE" | "DISPOSING" | "DISPOSED";
export type DisposeErrorReason = "TIMEOUT" | "ERROR";

export interface DisposeErrorEntry {
  readonly scopeId: string;
  readonly scopeName: string;
  readonly label: string;
  readonly reason: DisposeErrorReason;
  readonly error: unknown;
}

export interface DisposeReport {
  readonly scopeId: string;
  readonly scopeName: string;
  readonly durationMs: number;
  readonly errors: readonly DisposeErrorEntry[];
}

/** 只读诊断视图：只有元信息与标签，绝不含密钥或用户隐私内容。 */
export interface ScopeSnapshot {
  readonly id: string;
  readonly name: string;
  readonly state: ScopeState;
  readonly createdAt: string;
  readonly uptimeMs: number;
  readonly aborted: boolean;
  readonly activeCleanups: number;
  readonly activeTimers: number;
  readonly cleanupLabels: readonly string[];
  readonly children: readonly ScopeSnapshot[];
}

export type CleanupFn = () => void | Promise<void>;

/** 可注入的定时器边界；生产用全局定时器，测试用假调度器。 */
export interface ScopeTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(callback: () => void, intervalMs: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface EffectScopeOptions {
  /** 单个清理项的默认超时；缺省 3000ms。 */
  readonly defaultStepTimeoutMs?: number;
  readonly onCleanupError?: (entry: DisposeErrorEntry) => void;
  readonly timers?: ScopeTimers;
}

export const DEFAULT_STEP_TIMEOUT_MS = 3_000;

const PROCESS_PREFIX = randomUUID().slice(0, 8);
let sequence = 0;

/** 释放超时守卫永远用全局定时器：注入的假调度器只托管业务定时器。 */
const guardTimers = {
  setTimeout: (callback: () => void, delayMs: number): ReturnType<typeof globalThis.setTimeout> =>
    globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle: ReturnType<typeof globalThis.setTimeout>): void =>
    globalThis.clearTimeout(handle),
};

const globalTimers: ScopeTimers = {
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) =>
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
  setInterval: (callback, intervalMs) => globalThis.setInterval(callback, intervalMs),
  clearInterval: (handle) =>
    globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>),
};

class StepTimeoutError extends Error {
  public override readonly name = "StepTimeoutError";
}

interface CleanupEntry {
  readonly label: string;
  readonly fn: CleanupFn;
  readonly timeoutMs: number | undefined;
  readonly timer: boolean;
}

export class EffectScope {
  readonly #id = `${PROCESS_PREFIX}-${++sequence}`;
  readonly #name: string;
  readonly #createdAtMs = Date.now();
  readonly #controller = new AbortController();
  readonly #entries: CleanupEntry[] = [];
  readonly #children = new Set<EffectScope>();
  readonly #errors: DisposeErrorEntry[] = [];
  readonly #stepTimeoutMs: number;
  readonly #timers: ScopeTimers;
  readonly #onCleanupError: ((entry: DisposeErrorEntry) => void) | undefined;
  #parent: EffectScope | undefined;
  #state: ScopeState = "ACTIVE";
  #disposePromise: Promise<DisposeReport> | undefined;

  public constructor(name: string, options: EffectScopeOptions = {}, parent?: EffectScope) {
    this.#name = name;
    this.#parent = parent;
    // 私有字段不能出现在可选链里；显式取父域默认值，子域可逐项覆盖。
    const inheritedTimeout = parent === undefined ? DEFAULT_STEP_TIMEOUT_MS : parent.#stepTimeoutMs;
    const inheritedTimers = parent === undefined ? globalTimers : parent.#timers;
    const inheritedOnError = parent === undefined ? undefined : parent.#onCleanupError;
    this.#stepTimeoutMs = options.defaultStepTimeoutMs ?? inheritedTimeout;
    this.#timers = options.timers ?? inheritedTimers;
    this.#onCleanupError = options.onCleanupError ?? inheritedOnError;
  }

  public get id(): string {
    return this.#id;
  }

  public get name(): string {
    return this.#name;
  }

  public get state(): ScopeState {
    return this.#state;
  }

  public get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /** 派生子域；父域已非 ACTIVE 时立即销毁并返回已中止的子域。 */
  public fork(name: string, options: EffectScopeOptions = {}): EffectScope {
    const child = new EffectScope(name, options, this);
    if (this.#state === "ACTIVE") {
      this.#children.add(child);
      return child;
    }
    void child.dispose(`parent ${this.#name} is ${this.#state}`);
    return child;
  }

  /** 幂等：并发/重复调用复用同一个 Promise。 */
  public dispose(reason?: string): Promise<DisposeReport> {
    this.#disposePromise ??= this.#runDispose(reason);
    return this.#disposePromise;
  }

  /** 登记清理项；返回 unregister。作用域已非 ACTIVE 时立刻异步执行 fn。 */
  public onDispose(label: string, fn: CleanupFn, timeoutMs?: number): () => void {
    if (this.#state !== "ACTIVE") {
      void this.#step(label, fn, timeoutMs);
      return () => undefined;
    }
    const entry: CleanupEntry = { label, fn, timeoutMs, timer: false };
    this.#entries.push(entry);
    return () => this.#unregister(entry);
  }

  /** 立即执行 setup，并把它返回的清理函数登记到本作用域。 */
  public effect(label: string, setup: (signal: AbortSignal) => CleanupFn | void): () => void {
    const cleanup = setup(this.#controller.signal);
    return cleanup === undefined ? () => undefined : this.onDispose(label, cleanup);
  }

  /** 托管一次性定时器；自然触发后自动从清理表摘除，销毁时自动 clearTimeout。 */
  public setTimeout(label: string, fn: () => void, delayMs: number): () => void {
    let handle: unknown;
    const entry: CleanupEntry = {
      label: `timer:${label}`,
      fn: () => this.#timers.clearTimeout(handle),
      timeoutMs: undefined,
      timer: true,
    };
    handle = this.#schedule(
      () => {
        this.#unregister(entry);
        fn();
      },
      delayMs,
      false,
    );
    const unregister = this.#registerTimer(entry);
    return () => {
      unregister();
      this.#timers.clearTimeout(handle);
    };
  }

  /** 托管周期定时器；销毁时自动 clearInterval。 */
  public setInterval(label: string, fn: () => void, intervalMs: number): () => void {
    let handle: unknown;
    const entry: CleanupEntry = {
      label: `interval:${label}`,
      fn: () => this.#timers.clearInterval(handle),
      timeoutMs: undefined,
      timer: true,
    };
    handle = this.#schedule(fn, intervalMs, true);
    const unregister = this.#registerTimer(entry);
    return () => {
      unregister();
      this.#timers.clearInterval(handle);
    };
  }

  public snapshot(): ScopeSnapshot {
    return Object.freeze({
      id: this.#id,
      name: this.#name,
      state: this.#state,
      createdAt: new Date(this.#createdAtMs).toISOString(),
      uptimeMs: Math.max(0, Date.now() - this.#createdAtMs),
      aborted: this.#controller.signal.aborted,
      activeCleanups: this.#entries.filter((entry) => !entry.timer).length,
      activeTimers: this.#entries.filter((entry) => entry.timer).length,
      cleanupLabels: Object.freeze(this.#entries.map((entry) => entry.label)),
      children: Object.freeze([...this.#children].map((child) => child.snapshot())),
    });
  }

  async #runDispose(reason: string | undefined): Promise<DisposeReport> {
    const startedAt = Date.now();
    this.#state = "DISPOSING";
    // 同步摘除：长驻父域不会继续累积已结束的子域引用。
    const parent = this.#parent;
    this.#parent = undefined;
    if (parent !== undefined) parent.#children.delete(this);
    // 同步触发 scope.signal：下游监听器在同一 tick 内收到中止。
    this.#controller.abort(reason);

    for (const child of [...this.#children].reverse()) {
      await this.#step(
        `child:${child.name}`,
        async () => {
          const report = await child.dispose(reason);
          // 子域自身的失败也要出现在父域报告里：排查停机问题时不必逐层展开。
          for (const entry of report.errors) this.#errors.push(entry);
        },
        undefined,
      );
    }
    while (this.#entries.length > 0) {
      const entry = this.#entries.pop();
      if (entry === undefined) break;
      await this.#step(entry.label, entry.fn, entry.timeoutMs);
    }
    this.#state = "DISPOSED";
    return Object.freeze({
      scopeId: this.#id,
      scopeName: this.#name,
      durationMs: Math.max(0, Date.now() - startedAt),
      errors: Object.freeze([...this.#errors]),
    });
  }

  /** 单步超时守卫：抛错或超时只记入 errors，绝不中断其余释放。 */
  async #step(label: string, fn: CleanupFn, timeoutMs: number | undefined): Promise<void> {
    const limitMs = timeoutMs ?? this.#stepTimeoutMs;
    let guard: ReturnType<typeof globalThis.setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => fn()),
        new Promise<never>((_resolve, reject) => {
          guard = guardTimers.setTimeout(
            () => reject(new StepTimeoutError(`${this.#name}/${label} 清理超时（${limitMs}ms）`)),
            limitMs,
          );
          guard.unref?.();
        }),
      ]);
    } catch (error) {
      this.#record({
        scopeId: this.#id,
        scopeName: this.#name,
        label,
        reason: error instanceof StepTimeoutError ? "TIMEOUT" : "ERROR",
        error,
      });
    } finally {
      if (guard !== undefined) guardTimers.clearTimeout(guard);
    }
  }

  #record(entry: DisposeErrorEntry): void {
    this.#errors.push(entry);
    try {
      this.#onCleanupError?.(entry);
    } catch {
      // 观测回调失败不影响资源释放本身。
    }
  }

  #registerTimer(entry: CleanupEntry): () => void {
    if (this.#state !== "ACTIVE") {
      // 竞态兜底：作用域已销毁时立即（异步）清掉刚创建的定时器。
      void this.#step(entry.label, entry.fn, entry.timeoutMs);
      return () => undefined;
    }
    this.#entries.push(entry);
    return () => this.#unregister(entry);
  }

  #unregister(entry: CleanupEntry): void {
    const index = this.#entries.indexOf(entry);
    if (index >= 0) this.#entries.splice(index, 1);
  }

  #schedule(callback: () => void, delayMs: number, interval: boolean): unknown {
    const handle = interval
      ? this.#timers.setInterval(callback, delayMs)
      : this.#timers.setTimeout(callback, delayMs);
    // 后台定时器不阻止进程自然退出；与组合根既有 idleTick 行为一致。
    (handle as { unref?: () => void } | null | undefined)?.unref?.();
    return handle;
  }
}
