import { AsyncLocalStorage } from "node:async_hooks";
import type { CostLedger } from "../cost-ledger.js";
import type { CostStage, StageCostSummary } from "../types.js";

export interface HttpCapturedUsage {
  readonly promptTokens: number;
  readonly cachedPromptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly model?: string;
}

export interface StageAccumulator {
  calls: number;
  promptTokens: number;
  cachedPromptTokens: number;
  completionTokens: number;
  totalTokens: number;
  exactUsageCalls: number;
  estimatedUsageCalls: number;
  latenciesMs: number[];
}

export interface ActiveStageContext {
  readonly stage: CostStage;
  httpUsage?: HttpCapturedUsage;
}

export interface ScopedStageTotals {
  readonly calls: number;
  readonly promptTokens: number;
  readonly cachedPromptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
}

export interface MutableScopedTotals {
  calls: number;
  promptTokens: number;
  cachedPromptTokens: number;
  completionTokens: number;
  totalTokens: number;
  exactUsageCalls: number;
  estimatedUsageCalls: number;
  latenciesMs: number[];
}

/**
 * 嵌套作用域栈节点：允许外层（如单段对话单 Run）与内层（如并发执行的单道 QA）同时精确隔离记账，
 * 互不干扰，彻底杜绝并发 worker 共享全局累加器做前后差值导致的 ~N 倍虚高。
 */
export interface ActiveScopeFrame {
  readonly ledger: CostLedger;
  readonly stages: Map<CostStage, MutableScopedTotals>;
  readonly parent?: ActiveScopeFrame;
}

export interface ScopedUsageSnapshot {
  get(stage: CostStage): ScopedStageTotals;
  summarize(): readonly StageCostSummary[];
}

export const stageStorage = new AsyncLocalStorage<ActiveStageContext>();
export const scopeStorage = new AsyncLocalStorage<ActiveScopeFrame>();
