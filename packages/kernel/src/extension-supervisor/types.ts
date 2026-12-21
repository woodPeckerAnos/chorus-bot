import type {
  EffectScope,
  ExtensionFaultSnapshot,
  ExtensionHookName,
  ExtensionLimits,
} from "@chorus-bot/contracts";

export const DEFAULT_HOOK_TIMEOUTS_MS: Readonly<Record<ExtensionHookName, number>> = {
  "hook.preprocess_input": 3_000,
  "hook.decorate_prompt": 300,
  "hook.render_egress": 500,
};

export const DEFAULT_CANARY_WINDOW_MS = 5 * 60 * 1_000;
export const DEFAULT_DRAIN_TIMEOUT_MS = 2_000;
export const DEFAULT_HELLO_TIMEOUT_MS = 3_000;
export const DEFAULT_PING_TIMEOUT_MS = 1_000;
export const DEFAULT_STDERR_RING_LINES = 200;

export interface ExtensionProcessSpec {
  readonly extensionId: string;
  readonly buildRef: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** 可选覆盖 manifest.limits（例如测试注入更低的 RSS 阈值）。 */
  readonly limits?: ExtensionLimits;
}

export interface CircuitBreakerConfig {
  /** 触发熔断的连续失败次数阈值；默认 3。 */
  readonly consecutiveFailureThreshold?: number;
  /** 触发主动强杀重建防死循环的连续超时阈值；默认 3。 */
  readonly consecutiveTimeoutThreshold?: number;
  /** 滑动统计窗口长度（毫秒）；默认 60_000ms。 */
  readonly slidingWindowMs?: number;
  /** 滑动窗口最小样本数；默认 5。 */
  readonly minWindowSamples?: number;
  /** 滑动窗口失败率阈值；默认 0.4（40%）。 */
  readonly failureRateThreshold?: number;
  /** OPEN 初始退避时长（毫秒）；默认 15_000ms。 */
  readonly baseOpenDurationMs?: number;
  /** OPEN 最大退避上限（毫秒）；默认 120_000ms。 */
  readonly maxOpenDurationMs?: number;
}

export interface ExtensionSupervisorOptions {
  readonly parentScope?: EffectScope;
  /** 故障诊断快照落盘目录；传入时自动以 JSON 写入 `<dir>/<snapshotId>.json`。 */
  readonly faultSnapshotDir?: string;
  /** 各 Hook 硬超时覆盖（毫秒）。 */
  readonly hookTimeoutsMs?: Partial<Record<ExtensionHookName, number>>;
  /** 金丝雀自动回滚观测窗（毫秒）；默认 5 分钟。 */
  readonly canaryWindowMs?: number;
  /** 热切换旧实例 sys.drain 上限（毫秒）；默认 2000ms。 */
  readonly drainTimeoutMs?: number;
  /** 启动握手 sys.hello 超时（毫秒）；默认 3000ms。 */
  readonly helloTimeoutMs?: number;
  /** 后台 sys.ping 周期（毫秒）；默认 0（按需开启，避免空闲测试多出无谓定时器）。 */
  readonly pingIntervalMs?: number;
  readonly breaker?: CircuitBreakerConfig;
  readonly now?: () => number;
  readonly onFaultSnapshot?: (snapshot: ExtensionFaultSnapshot) => void | Promise<void>;
  readonly onDiagnosticError?: (error: unknown) => void;
}

export interface ExtensionInvocationOutcome<T> {
  readonly result: T;
  readonly fallbackUsed: boolean;
  readonly durationMs: number;
  readonly extensionId?: string;
  readonly buildRef?: string;
  readonly error?: string;
}

export interface HotSwapResult {
  readonly ok: boolean;
  readonly extensionId: string;
  readonly buildRef: string;
  readonly previousBuildRef?: string;
  readonly error?: string;
}
