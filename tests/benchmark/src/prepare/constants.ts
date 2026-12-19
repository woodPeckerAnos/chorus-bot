import type { BenchmarkCategory, WorkerProfile } from "../schema.js";

export const DEFAULT_CATEGORY_QUOTAS: Readonly<Record<BenchmarkCategory, number>> = {
  burst: 10,
  intent: 12,
  preempt: 8,
  memory: 7,
  idle: 5,
  noise: 8,
};

export const ALLOWED_REQUIRED_CAPABILITIES = new Set([
  "realtime_search",
  "creative_image_gen",
  "doc_convert",
]);
export const MIN_TARGET_MESSAGES = 5;
export const MAX_TARGET_MESSAGES = 15;
export const MAX_MESSAGES = 30;
export const HEURISTIC_NOTE = "heuristic: automatic candidate label; requires human review";
export const HOLD_PROBE_COUNT = 4;
export const HOLD_PROBE_WORKER_DELAY_MS = 2_500;
export const HOLD_PROBE_TAIL_IDLE_MS = 3_500;

export const WORKER_BUDGET_MS: Readonly<Record<WorkerProfile, number>> = {
  FAST: 400,
  MEDIUM: 3_000,
  LONG: 9_500,
  TIMEOUT: 5_500,
};

/** 真实数据无法覆盖“动作在途时改口”的取消竞态，因此 preempt 保留少量合成名额。 */
export type RealCapKey = BenchmarkCategory | "intentNeed" | "intentFalsePositive";

export const DEFAULT_REAL_CAPS: Readonly<Partial<Record<RealCapKey, number>>> = {
  preempt: 6,
  idle: 4,
  noise: 7,
  // 真实隐式需求窗口的回放成本是普通窗口的 2~4 倍，限制数量并用合成模板补足。
  intentNeed: 4,
  intentFalsePositive: 6,
};

/** 紧凑窗口预算：优先在该时长内选满，只有候选不足时才逐级放宽。 */
export const CATEGORY_REPLAY_BUDGET_MS: Readonly<Record<BenchmarkCategory, number>> = {
  burst: 60_000,
  intent: 110_000,
  preempt: 110_000,
  memory: 110_000,
  idle: 150_000,
  noise: 110_000,
};
export const MAX_REPLAY_BUDGET_MS = 300_000;
/** 真需求窗口本身就很长；相邻窗口又高度重叠，放宽预算才能凑够不重叠的几段。 */
export const NEED_MAX_REPLAY_BUDGET_MS = 400_000;
