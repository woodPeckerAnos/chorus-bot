import type { TurnExpectation } from "./schema.js";
import { mergeTurnExpectations } from "./timeline.js";
import type { TraceEvent } from "./trace.js";

/**
 * 把一次 INPUT_STARTED 映射回它的黄金期望。聚合 Turn 的 sourceMessageIds 可能包含多条
 * 原始消息，因此必须合并；单条输入保持恒等映射。
 */
export function mergedExpectationForInput(
  input: TraceEvent,
  expectations: ReadonlyMap<string, TurnExpectation>,
): TurnExpectation | undefined {
  const sourceIds = input.payload?.["sourceMessageIds"];
  const candidates: TurnExpectation[] = [];
  if (Array.isArray(sourceIds)) {
    for (const id of sourceIds) {
      if (typeof id !== "string") continue;
      const expectation = expectations.get(id);
      if (expectation !== undefined) candidates.push(expectation);
    }
  }
  if (candidates.length === 0 && input.messageId !== undefined) {
    const single = expectations.get(input.messageId);
    if (single !== undefined) candidates.push(single);
  }
  return candidates.length === 0 ? undefined : mergeTurnExpectations(candidates);
}

/** 按 userText 找到产生该文本的 INPUT_STARTED；同文本多次出现时取最早的一次。 */
export function findInputByUserText(
  timeline: readonly TraceEvent[],
  userText: string,
): TraceEvent | undefined {
  return timeline.find(
    (event) => event.type === "INPUT_STARTED" && event.payload?.["userText"] === userText,
  );
}
