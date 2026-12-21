import type { CircuitBreakerState } from "@chorus-bot/contracts";
import type { CircuitBreakerConfig } from "./types.js";

interface WindowSample {
  readonly atMs: number;
  readonly ok: boolean;
}

export type BreakerCallAllowance = "ALLOW" | "PROBE" | "BYPASS";

export interface BreakerFailureOutcome {
  readonly state: CircuitBreakerState;
  readonly trippedToOpen: boolean;
  readonly shouldKillAndRespawn: boolean;
  readonly failureCount: number;
  readonly totalCalls: number;
  readonly failureRate: number;
  readonly consecutiveFailures: number;
  readonly consecutiveTimeouts: number;
  readonly openUntil?: number;
}

/**
 * 外层扩展四态熔断机：`CLOSED` | `OPEN` | `HALF_OPEN` | `ROLLBACK`。
 *
 * 熔断与恢复规则：
 * 1. `CLOSED`：正常放行。满足以下任一条件立刻跳至 `OPEN`：
 *    - 连续失败次数 >= 3；
 *    - 60s 滑动窗内样本数 >= 5 且失败率 >= 40%；
 *    - `forceOpen === true`（例如子进程超 RSS 上限被强杀）。
 * 2. `OPEN`：在 `openUntil` 之前 0ms 直接返回 `BYPASS`，由调用方执行 Ring 0 Bare Fallback；
 *    退避时长按 15s -> 30s -> 60s -> 上限 120s 指数增长。
 * 3. `HALF_OPEN`：冷却到期后仅放行 1 个探测请求（`PROBE`）；成功回 `CLOSED` 并清零退避阶数，
 *    失败则立即回到 `OPEN` 并加倍退避时间。
 * 4. `ROLLBACK`：金丝雀期触发自动回滚时的显式过渡态，回滚至 `lastKnownGood` 成功后重置为 `CLOSED`。
 */
export class ExtensionCircuitBreaker {
  readonly #consecutiveFailureThreshold: number;
  readonly #consecutiveTimeoutThreshold: number;
  readonly #slidingWindowMs: number;
  readonly #minWindowSamples: number;
  readonly #failureRateThreshold: number;
  readonly #baseOpenDurationMs: number;
  readonly #maxOpenDurationMs: number;

  #state: CircuitBreakerState = "CLOSED";
  #consecutiveFailures = 0;
  #consecutiveTimeouts = 0;
  #backoffExponent = 0;
  #openUntil: number | undefined;
  #probeInFlight = false;
  #samples: WindowSample[] = [];
  #lastError: string | undefined;

  public constructor(config: CircuitBreakerConfig = {}) {
    this.#consecutiveFailureThreshold = Math.max(1, config.consecutiveFailureThreshold ?? 3);
    this.#consecutiveTimeoutThreshold = Math.max(1, config.consecutiveTimeoutThreshold ?? 3);
    this.#slidingWindowMs = Math.max(1_000, config.slidingWindowMs ?? 60_000);
    this.#minWindowSamples = Math.max(1, config.minWindowSamples ?? 5);
    this.#failureRateThreshold = config.failureRateThreshold ?? 0.4;
    this.#baseOpenDurationMs = Math.max(50, config.baseOpenDurationMs ?? 15_000);
    this.#maxOpenDurationMs = Math.max(
      this.#baseOpenDurationMs,
      config.maxOpenDurationMs ?? 120_000,
    );
  }

  public get state(): CircuitBreakerState {
    return this.#state;
  }

  public get openUntil(): number | undefined {
    return this.#openUntil;
  }

  public get lastError(): string | undefined {
    return this.#lastError;
  }

  public get consecutiveFailures(): number {
    return this.#consecutiveFailures;
  }

  public get consecutiveTimeouts(): number {
    return this.#consecutiveTimeouts;
  }

  /** 判断当前请求应放行、探测还是 0ms 旁路兜底。 */
  public allowCall(nowMs: number): BreakerCallAllowance {
    if (this.#state === "CLOSED") {
      return "ALLOW";
    }
    if (this.#state === "ROLLBACK") {
      return "BYPASS";
    }
    if (this.#state === "HALF_OPEN") {
      // 半开态只允许单飞探测，防止并发雪崩打穿刚恢复的子进程。
      if (this.#probeInFlight) return "BYPASS";
      this.#probeInFlight = true;
      return "PROBE";
    }
    // state === "OPEN"
    if (this.#openUntil !== undefined && nowMs < this.#openUntil) {
      return "BYPASS";
    }
    this.#state = "HALF_OPEN";
    this.#probeInFlight = true;
    return "PROBE";
  }

  public recordSuccess(nowMs: number): void {
    this.#prune(nowMs);
    this.#samples.push({ atMs: nowMs, ok: true });
    this.#consecutiveFailures = 0;
    this.#consecutiveTimeouts = 0;
    this.#probeInFlight = false;
    if (this.#state === "HALF_OPEN") {
      this.#state = "CLOSED";
      this.#backoffExponent = 0;
      this.#openUntil = undefined;
      this.#lastError = undefined;
    }
  }

  public recordFailure(
    nowMs: number,
    reason: string,
    options: { readonly isTimeout?: boolean; readonly forceOpen?: boolean } = {},
  ): BreakerFailureOutcome {
    this.#prune(nowMs);
    this.#samples.push({ atMs: nowMs, ok: false });
    this.#lastError = reason;
    this.#consecutiveFailures += 1;
    if (options.isTimeout === true) {
      this.#consecutiveTimeouts += 1;
    } else {
      this.#consecutiveTimeouts = 0;
    }
    this.#probeInFlight = false;

    const stats = this.windowStats(nowMs);
    const shouldKillAndRespawn = this.#consecutiveTimeouts >= this.#consecutiveTimeoutThreshold;
    const hitRateThreshold =
      stats.totalCalls >= this.#minWindowSamples && stats.failureRate >= this.#failureRateThreshold;
    const hitConsecutiveThreshold = this.#consecutiveFailures >= this.#consecutiveFailureThreshold;

    let trippedToOpen = false;
    if (
      options.forceOpen === true ||
      this.#state === "HALF_OPEN" ||
      hitConsecutiveThreshold ||
      hitRateThreshold
    ) {
      const wasOpen = this.#state === "OPEN";
      const backoffMs = Math.min(
        this.#maxOpenDurationMs,
        this.#baseOpenDurationMs * 2 ** this.#backoffExponent,
      );
      this.#state = "OPEN";
      this.#openUntil = nowMs + backoffMs;
      this.#backoffExponent = Math.min(10, this.#backoffExponent + 1);
      trippedToOpen = !wasOpen;
    }

    return {
      state: this.#state,
      trippedToOpen,
      shouldKillAndRespawn,
      failureCount: stats.failureCount,
      totalCalls: stats.totalCalls,
      failureRate: stats.failureRate,
      consecutiveFailures: this.#consecutiveFailures,
      consecutiveTimeouts: this.#consecutiveTimeouts,
      ...(this.#openUntil === undefined ? {} : { openUntil: this.#openUntil }),
    };
  }

  public enterRollback(reason: string): void {
    this.#state = "ROLLBACK";
    this.#probeInFlight = false;
    this.#lastError = reason;
  }

  /** 热切换或回滚完成后重置熔断器统计，确保新/恢复实例拥有干净窗口。 */
  public resetToClosed(): void {
    this.#state = "CLOSED";
    this.#consecutiveFailures = 0;
    this.#consecutiveTimeouts = 0;
    this.#backoffExponent = 0;
    this.#openUntil = undefined;
    this.#probeInFlight = false;
    this.#samples = [];
    this.#lastError = undefined;
  }

  public windowStats(nowMs: number): {
    readonly failureCount: number;
    readonly totalCalls: number;
    readonly failureRate: number;
  } {
    this.#prune(nowMs);
    const totalCalls = this.#samples.length;
    if (totalCalls === 0) {
      return { failureCount: 0, totalCalls: 0, failureRate: 0 };
    }
    let failureCount = 0;
    for (const sample of this.#samples) {
      if (!sample.ok) failureCount += 1;
    }
    return {
      failureCount,
      totalCalls,
      failureRate: failureCount / totalCalls,
    };
  }

  #prune(nowMs: number): void {
    const cutoff = nowMs - this.#slidingWindowMs;
    while (this.#samples.length > 0 && (this.#samples[0]?.atMs ?? 0) < cutoff) {
      this.#samples.shift();
    }
  }
}
