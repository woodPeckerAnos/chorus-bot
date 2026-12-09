import { getCurrentTurnTrace } from "@chorus-bot/contracts";
import { performance } from "node:perf_hooks";

/** 在没有活动 Turn ALS 上下文时，所有诊断打点均为 no-op。 */
export function markLlmFirstRawSse(): void {
  const trace = getCurrentTurnTrace();
  if (trace !== undefined && trace.tLlmFirstRawSse === undefined) {
    trace.tLlmFirstRawSse = performance.now();
  }
}

export function markLlmFirstContent(): void {
  const trace = getCurrentTurnTrace();
  if (trace !== undefined && trace.tLlmFirstContent === undefined) {
    trace.tLlmFirstContent = performance.now();
  }
}

export function recordDroppedReasoning(reasoning: string): void {
  if (reasoning.length === 0) {
    return;
  }
  const trace = getCurrentTurnTrace();
  if (trace !== undefined) {
    trace.droppedReasoningChars = (trace.droppedReasoningChars ?? 0) + reasoning.length;
  }
}
