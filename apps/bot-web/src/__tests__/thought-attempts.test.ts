import { describe, expect, it } from "vitest";
import { initialState, reducer } from "../store/reducer";

describe("Executive 同 step 模型重试的 attempt 隔离", () => {
  it("显式 reset 或漏收 reset 时都只保留最新 attempt，绝不 OLD+NEW 拼接", () => {
    let state = reducer(initialState, {
      type: "server-event",
      event: {
        type: "thought.delta",
        sessionId: "s1",
        turnId: "turn-retry",
        stepId: "step-1",
        attemptId: "step-1:attempt-1",
        deltaText: "OLD",
        chunkIndex: 0,
      },
    });
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "thought.delta",
        sessionId: "s1",
        turnId: "turn-retry",
        stepId: "step-1",
        attemptId: "step-1:attempt-2",
        reset: true,
        deltaText: "",
        chunkIndex: 0,
      },
    });
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "thought.delta",
        sessionId: "s1",
        turnId: "turn-retry",
        stepId: "step-1",
        attemptId: "step-1:attempt-2",
        deltaText: "NEW",
        chunkIndex: 1,
      },
    });
    expect(state.pendingThoughtsByStep["step-1"]).toMatchObject({
      text: "NEW",
      attemptId: "step-1:attempt-2",
    });

    // 第二个 step 刻意跳过 reset 帧：attemptId 变化本身也必须触发替换语义。
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "thought.delta",
        sessionId: "s1",
        turnId: "turn-retry",
        stepId: "step-2",
        attemptId: "step-2:attempt-1",
        deltaText: "STALE",
        chunkIndex: 0,
      },
    });
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "thought.delta",
        sessionId: "s1",
        turnId: "turn-retry",
        stepId: "step-2",
        attemptId: "step-2:attempt-2",
        deltaText: "FRESH",
        chunkIndex: 0,
      },
    });
    expect(state.pendingThoughtsByStep["step-2"]?.text).toBe("FRESH");

    state = reducer(state, {
      type: "server-event",
      event: {
        type: "utterance.begin",
        sessionId: "s1",
        turnId: "turn-retry",
        utteranceId: "u-final",
        stepId: "step-1",
      },
    });
    expect(state.thoughtsByUtterance["u-final"]).toMatchObject({
      text: "NEW",
      attemptId: "step-1:attempt-2",
    });
    expect(state.thoughtsByUtterance["u-final"]?.text).not.toContain("OLD");
  });
});
