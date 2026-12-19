/** 宿主通常把该回调适配成 kernel 的消息入口；本包不导入或认识 kernel。 */
export type TriggerCallback = (
  sessionId: string,
  source: string,
  payload: Readonly<Record<string, unknown>>,
) => void | Promise<void>;

export interface TriggerSpec {
  readonly sessionId: string;
  readonly source: string;
  readonly payload?: Readonly<Record<string, unknown>>;
  /** 一次性 trigger 的延迟，默认 0；周期 trigger 默认先等一个 interval。 */
  readonly delayMs?: number;
  /** 设置后按固定间隔重复触发；不设置则只触发一次。 */
  readonly intervalMs?: number;
}

export interface TriggerSnapshot {
  readonly id: string;
  readonly sessionId: string;
  readonly source: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly dueAt: number;
  readonly intervalMs: number | null;
  readonly runCount: number;
}

export interface TriggerRegistration {
  readonly id: string;
  /** 只注销当前 trigger；可重复调用，不影响其他注册。 */
  readonly dispose: () => void;
}

export interface TriggerSchedulerOptions {
  /** 自动定时器的 tick 粒度，默认 1000ms。 */
  readonly tickIntervalMs?: number;
  /** 默认构造后立即启动；测试可关闭并只调用 tick(now)。 */
  readonly autoStart?: boolean;
  readonly now?: () => number;
  /** 单个回调失败在这里上报，后续 trigger 仍会继续派发。 */
  readonly onError?: (error: unknown, trigger?: TriggerSnapshot) => void;
}

interface MutableTrigger {
  readonly id: string;
  readonly sessionId: string;
  readonly source: string;
  readonly payload: Readonly<Record<string, unknown>>;
  dueAt: number;
  readonly intervalMs: number | null;
  runCount: number;
}

function toSnapshot(trigger: MutableTrigger): TriggerSnapshot {
  return Object.freeze({ ...trigger });
}

function finiteNumber(value: number | undefined, fallback: number, allowZero: boolean): number {
  const candidate = value ?? fallback;
  if (!Number.isFinite(candidate) || (allowZero ? candidate < 0 : candidate <= 0)) {
    throw new RangeError(`Expected a ${allowZero ? "non-negative" : "positive"} finite number.`);
  }
  return candidate;
}

/**
 * 通用触发调度器，只依赖标准 JavaScript 定时器。
 * 同一时刻只运行一个 drain，避免异步 kernel 回调较慢时多个 tick 重入。
 */
export class TriggerScheduler {
  readonly #callback: TriggerCallback;
  readonly #tickIntervalMs: number;
  readonly #now: () => number;
  readonly #onError: TriggerSchedulerOptions["onError"];
  readonly #triggers = new Map<string, MutableTrigger>();
  #nextId = 1;
  #timer: ReturnType<typeof setInterval> | undefined;
  #activeTick: Promise<void> | undefined;
  #disposed = false;

  public constructor(callback: TriggerCallback, options: TriggerSchedulerOptions = {}) {
    this.#callback = callback;
    this.#tickIntervalMs = finiteNumber(options.tickIntervalMs, 1_000, false);
    this.#now = options.now ?? Date.now;
    this.#onError = options.onError;
    if (options.autoStart ?? true) this.start();
  }

  public register(spec: TriggerSpec): TriggerRegistration {
    this.#assertActive();
    if (spec.sessionId.trim().length === 0) throw new TypeError("sessionId must not be blank.");
    if (spec.source.trim().length === 0) throw new TypeError("source must not be blank.");

    const intervalMs =
      spec.intervalMs === undefined ? null : finiteNumber(spec.intervalMs, 1, false);
    const defaultDelay = intervalMs ?? 0;
    const delayMs = finiteNumber(spec.delayMs, defaultDelay, true);
    const id = `trigger-${this.#nextId}`;
    this.#nextId += 1;

    const trigger: MutableTrigger = {
      id,
      sessionId: spec.sessionId,
      source: spec.source,
      // 浅冻结避免注册后调用方替换顶层字段；嵌套对象仍由调用方按只读约定使用。
      payload: Object.freeze({ ...spec.payload }),
      dueAt: this.#now() + delayMs,
      intervalMs,
      runCount: 0,
    };
    this.#triggers.set(id, trigger);
    return Object.freeze({
      id,
      dispose: () => {
        this.unregister(id);
      },
    });
  }

  public unregister(id: string): boolean {
    return this.#triggers.delete(id);
  }

  public listTriggers(): readonly TriggerSnapshot[] {
    return Object.freeze(
      [...this.#triggers.values()]
        .sort((left, right) => left.dueAt - right.dueAt || left.id.localeCompare(right.id))
        .map(toSnapshot),
    );
  }

  /** 启动自动 tick 是幂等操作；unref 避免调度器阻止 Node 进程自然退出。 */
  public start(): void {
    this.#assertActive();
    if (this.#timer !== undefined) return;
    this.#timer = setInterval(() => {
      void this.tick().catch((error: unknown) => {
        this.#reportError(error);
      });
    }, this.#tickIntervalMs);
    (this.#timer as ReturnType<typeof setInterval> & { unref?: () => void }).unref?.();
  }

  /**
   * 派发所有到期 trigger。now 可注入以便离线回放和确定性测试。
   * 一次性任务先移除再调用回调，因此回调抛错也不会造成下一 tick 重发。
   */
  public tick(now = this.#now()): Promise<void> {
    if (this.#disposed) return Promise.resolve();
    if (!Number.isFinite(now)) return Promise.reject(new RangeError("tick time must be finite."));
    if (this.#activeTick !== undefined) return this.#activeTick;

    const running = this.#drainDue(now);
    this.#activeTick = running;
    // 用 then 的双分支清理，而不是 void promise.finally：后者会生成一个
    // 无人接收的 rejected Promise，在调用方已捕获原错误时仍可能触发告警。
    void running.then(
      () => this.#clearActiveTick(running),
      () => this.#clearActiveTick(running),
    );
    return running;
  }

  /** 停止未来 tick 并清除注册；已经开始的宿主回调无法被本调度器强制取消。 */
  public dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
    this.#triggers.clear();
  }

  async #drainDue(now: number): Promise<void> {
    const due = [...this.#triggers.values()]
      .filter((trigger) => trigger.dueAt <= now)
      .sort((left, right) => left.dueAt - right.dueAt || left.id.localeCompare(right.id));

    for (const trigger of due) {
      if (this.#disposed) break;
      // 回调等待期间，宿主可能注销了后面的任务；派发前再次确认仍有效。
      if (this.#triggers.get(trigger.id) !== trigger) continue;

      if (trigger.intervalMs === null) {
        this.#triggers.delete(trigger.id);
      } else {
        // 错过的多个周期合并成一次，避免长时间挂起后出现“补发风暴”。
        const missed = Math.max(0, Math.floor((now - trigger.dueAt) / trigger.intervalMs));
        trigger.dueAt += (missed + 1) * trigger.intervalMs;
      }
      trigger.runCount += 1;

      try {
        await this.#callback(trigger.sessionId, trigger.source, trigger.payload);
      } catch (error) {
        this.#reportError(error, toSnapshot(trigger));
      }
    }
  }

  #clearActiveTick(running: Promise<void>): void {
    if (this.#activeTick === running) this.#activeTick = undefined;
  }

  #reportError(error: unknown, trigger?: TriggerSnapshot): void {
    try {
      this.#onError?.(error, trigger);
    } catch {
      // 监控回调自身失败也不能让定时器产生未处理 rejection。
    }
  }

  #assertActive(): void {
    if (this.#disposed) throw new Error("TriggerScheduler has been disposed.");
  }
}
