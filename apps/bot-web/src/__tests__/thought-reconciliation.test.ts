import { describe, expect, it } from "vitest";
import { initialState, reducer, type State } from "../store/reducer";
import type { DomainEvent, MindState } from "../types";

function mindState(): MindState {
  return {
    sessionId: "s1",
    stateVersion: 1,
    updatedAt: "2026-12-23T00:00:00.000Z",
    emotionalState: {},
    recalledMemories: [],
    verifiedFacts: [],
    pendingSparks: [],
    passthroughSlots: {},
  };
}

function botSpoke(utteranceId: string, text = "正文"): DomainEvent {
  return {
    type: "BOT_SPOKE",
    seqId: 1,
    eventId: `event:${utteranceId}`,
    sessionId: "s1",
    timestamp: "2026-12-23T00:00:01.000Z",
    turnId: "turn-1",
    utteranceId,
    actualSpokenText: text,
    wasInterrupted: false,
    consumedSparkIds: [],
  };
}

function activeState(): State {
  return { ...initialState, activeSessionId: "s1" };
}

describe("思考条重连对账：终态、tombstone、step 交接与稳定 React key", () => {
  it("远端 streaming=false 终态覆盖本地 Thinking；已完成 off 气泡的本地陈旧思考被清理", () => {
    let state = reducer(activeState(), {
      type: "server-event",
      event: {
        type: "thought.delta",
        sessionId: "s1",
        turnId: "turn-1",
        utteranceId: "u-terminal",
        deltaText: "思考内容",
        chunkIndex: 0,
      },
    });
    state = reducer(state, {
      type: "resynced",
      sessionId: "s1",
      mindState: mindState(),
      events: [botSpoke("u-terminal")],
      thoughtsByUtterance: {
        "u-terminal": {
          utteranceId: "u-terminal",
          turnId: "turn-1",
          text: "思考内容",
          streaming: false,
        },
      },
      workers: [],
    });
    expect(state.messages[0]?.streaming).toBe(false);
    expect(state.thoughtsByUtterance["u-terminal"]?.streaming).toBe(false);

    // 服务端明确返回空思考映射且 BOT_SPOKE 已完成：本地漏收 finish/discard 的陈旧条目必须删除。
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "thought.delta",
        sessionId: "s1",
        turnId: "turn-1",
        utteranceId: "u-off",
        deltaText: "不应残留",
        chunkIndex: 0,
      },
    });
    state = reducer(state, {
      type: "resynced",
      sessionId: "s1",
      mindState: mindState(),
      events: [botSpoke("u-terminal"), botSpoke("u-off")],
      thoughtsByUtterance: {
        "u-terminal": {
          utteranceId: "u-terminal",
          turnId: "turn-1",
          text: "思考内容",
          streaming: false,
        },
      },
      workers: [],
    });
    expect(state.thoughtsByUtterance["u-off"]).toBeUndefined();
  });

  it("漏收 utterance.discard 时由回放 tombstone 清除空气泡与思考", () => {
    let state = reducer(activeState(), {
      type: "server-event",
      event: {
        type: "utterance.begin",
        sessionId: "s1",
        turnId: "turn-1",
        utteranceId: "u-discard",
        stepId: "step-discard",
      },
    });
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "thought.delta",
        sessionId: "s1",
        turnId: "turn-1",
        utteranceId: "u-discard",
        stepId: "step-discard",
        deltaText: "废弃思考",
        chunkIndex: 0,
      },
    });
    state = reducer(state, {
      type: "resynced",
      sessionId: "s1",
      mindState: mindState(),
      events: [],
      thoughtsByUtterance: {},
      pendingThoughtsByStep: {},
      discardedUtterances: [{ utteranceId: "u-discard", turnId: "turn-1", stepId: "step-discard" }],
      workers: [],
    });
    expect(state.messages).toHaveLength(0);
    expect(state.thoughtsByUtterance["u-discard"]).toBeUndefined();
    expect(state.pendingThoughtsByStep["step-discard"]).toBeUndefined();
  });

  it("漏收 begin 后由快照与 speech.chunk 幂等交接，不复制气泡、不重复思考且保留 step key", () => {
    let state = reducer(activeState(), {
      type: "server-event",
      event: {
        type: "thought.delta",
        sessionId: "s1",
        turnId: "turn-1",
        stepId: "step-1",
        deltaText: "前置思考",
        chunkIndex: 0,
      },
    });
    expect(state.messages[0]?.id).toBe("step:step-1");

    // 服务端已 begin 并归档 utterance 思考，但浏览器漏收 begin；快照直接完成绑定与前缀去重。
    state = reducer(state, {
      type: "resynced",
      sessionId: "s1",
      mindState: mindState(),
      events: [],
      thoughtsByUtterance: {
        "u-1": {
          utteranceId: "u-1",
          turnId: "turn-1",
          stepId: "step-1",
          text: "前置思考",
          streaming: true,
        },
      },
      pendingThoughtsByStep: {},
      workers: [],
    });
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]).toMatchObject({
      id: "step:step-1",
      utteranceId: "u-1",
      stepId: "step-1",
    });
    expect(state.thoughtsByUtterance["u-1"]?.text).toBe("前置思考");
    expect(state.pendingThoughtsByStep["step-1"]).toBeUndefined();

    state = reducer(state, {
      type: "server-event",
      event: {
        type: "speech.chunk",
        sessionId: "s1",
        turnId: "turn-1",
        utteranceId: "u-1",
        stepId: "step-1",
        deltaText: "正文",
        isFinal: true,
      },
    });
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "utterance.finish",
        sessionId: "s1",
        result: {
          utteranceId: "u-1",
          turnId: "turn-1",
          stepId: "step-1",
          actualSpokenText: "正文",
          wasInterrupted: false,
        },
      },
    });
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]).toMatchObject({
      id: "step:step-1",
      utteranceId: "u-1",
      text: "正文",
      streaming: false,
    });
    expect(state.thoughtsByUtterance["u-1"]).toMatchObject({
      text: "前置思考",
      streaming: false,
    });

    // 已落盘 BOT_SPOKE 的再次 resync 也必须保留同一个 step:* React key。
    state = reducer(state, {
      type: "resynced",
      sessionId: "s1",
      mindState: mindState(),
      events: [botSpoke("u-1")],
      thoughtsByUtterance: {
        "u-1": {
          utteranceId: "u-1",
          turnId: "turn-1",
          stepId: "step-1",
          text: "前置思考",
          streaming: false,
        },
      },
      workers: [],
    });
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]?.id).toBe("step:step-1");
    expect(state.messages[0]?.utteranceId).toBe("u-1");
  });

  it("硬刷新发生在 begin 前时，从 pendingThoughtsByStep 快照恢复临时气泡", () => {
    const state = reducer(initialState, {
      type: "activated",
      sessionId: "s1",
      mindState: mindState(),
      events: [],
      thoughtsByUtterance: {},
      pendingThoughtsByStep: {
        "step-before-begin": {
          turnId: "turn-1",
          stepId: "step-before-begin",
          text: "尚未绑定气泡的思考",
          streaming: true,
        },
      },
      workers: [],
    });
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]).toMatchObject({
      id: "step:step-before-begin",
      stepId: "step-before-begin",
      streaming: true,
    });
    expect(state.messages[0]?.utteranceId).toBeUndefined();
    expect(state.pendingThoughtsByStep["step-before-begin"]?.text).toBe("尚未绑定气泡的思考");
  });

  it("同 step 第一条 utterance 被 discard 时，tombstone 不误删第二条正常气泡与思考", () => {
    const state = reducer(
      {
        ...activeState(),
        messages: [
          {
            id: "live:u-discarded",
            role: "bot",
            text: "",
            streaming: true,
            turnId: "turn-1",
            utteranceId: "u-discarded",
            stepId: "step-shared",
          },
          {
            id: "step:step-shared",
            role: "bot",
            text: "第二条正常正文",
            streaming: false,
            turnId: "turn-1",
            utteranceId: "u-success",
            stepId: "step-shared",
          },
        ],
        thoughtsByUtterance: {
          "u-discarded": {
            utteranceId: "u-discarded",
            turnId: "turn-1",
            stepId: "step-shared",
            text: "第一条废弃思考",
            streaming: true,
          },
          "u-success": {
            utteranceId: "u-success",
            turnId: "turn-1",
            stepId: "step-shared",
            text: "第二条独立思考",
            streaming: false,
          },
        },
      },
      {
        type: "resynced",
        sessionId: "s1",
        mindState: mindState(),
        events: [botSpoke("u-success", "第二条正常正文")],
        thoughtsByUtterance: {
          "u-success": {
            utteranceId: "u-success",
            turnId: "turn-1",
            stepId: "step-shared",
            text: "第二条独立思考",
            streaming: false,
          },
        },
        discardedUtterances: [
          { utteranceId: "u-discarded", turnId: "turn-1", stepId: "step-shared" },
        ],
        workers: [],
      },
    );
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]).toMatchObject({
      id: "step:step-shared",
      utteranceId: "u-success",
      text: "第二条正常正文",
    });
    expect(state.thoughtsByUtterance["u-discarded"]).toBeUndefined();
    expect(state.thoughtsByUtterance["u-success"]?.text).toBe("第二条独立思考");
  });

  it("step 临时 tombstone 只清理未绑定占位，不删除已绑定 utterance 的正常气泡", () => {
    const state = reducer(
      {
        ...activeState(),
        messages: [
          {
            id: "step:step-temp",
            role: "bot",
            text: "已绑定正文",
            streaming: false,
            turnId: "turn-1",
            utteranceId: "u-bound",
            stepId: "step-temp",
          },
        ],
        pendingThoughtsByStep: {
          "step-temp": { text: "待清理", streaming: true, stepId: "step-temp" },
        },
        thoughtsByUtterance: {
          "u-bound": {
            utteranceId: "u-bound",
            turnId: "turn-1",
            stepId: "step-temp",
            text: "绑定思考",
            streaming: false,
          },
        },
      },
      {
        type: "resynced",
        sessionId: "s1",
        mindState: mindState(),
        events: [botSpoke("u-bound", "已绑定正文")],
        thoughtsByUtterance: {
          "u-bound": {
            utteranceId: "u-bound",
            turnId: "turn-1",
            stepId: "step-temp",
            text: "绑定思考",
            streaming: false,
          },
        },
        discardedUtterances: [
          { utteranceId: "step:step-temp", turnId: "turn-1", stepId: "step-temp" },
        ],
        workers: [],
      },
    );
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]?.utteranceId).toBe("u-bound");
    expect(state.pendingThoughtsByStep["step-temp"]).toBeUndefined();
    expect(state.thoughtsByUtterance["u-bound"]?.text).toBe("绑定思考");
  });

  it("慢 REST 响应晚于 finish 时不回滚正文/终态，也不复活旧 step pending", () => {
    let state = reducer(activeState(), {
      type: "server-event",
      event: {
        type: "thought.delta",
        sessionId: "s1",
        turnId: "turn-1",
        utteranceId: "u-finished",
        stepId: "step-finished",
        deltaText: "最终思考",
        chunkIndex: 0,
      },
    });
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "speech.chunk",
        sessionId: "s1",
        turnId: "turn-1",
        utteranceId: "u-finished",
        stepId: "step-finished",
        deltaText: "已完成正文",
        isFinal: true,
      },
    });
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "utterance.finish",
        sessionId: "s1",
        result: {
          utteranceId: "u-finished",
          turnId: "turn-1",
          stepId: "step-finished",
          actualSpokenText: "已完成正文",
          wasInterrupted: false,
        },
      },
    });
    expect(state.messages[0]).toMatchObject({ text: "已完成正文", streaming: false });
    expect(state.thoughtsByUtterance["u-finished"]?.streaming).toBe(false);

    // 该响应在 finish 前生成：events=[]、thought/pending 仍是旧 streaming 状态。
    state = reducer(state, {
      type: "resynced",
      sessionId: "s1",
      mindState: mindState(),
      events: [],
      thoughtsByUtterance: {
        "u-finished": {
          utteranceId: "u-finished",
          turnId: "turn-1",
          stepId: "step-finished",
          text: "最终思考",
          streaming: true,
        },
      },
      pendingThoughtsByStep: {
        "step-finished": {
          turnId: "turn-1",
          stepId: "step-finished",
          text: "过期 pending",
          streaming: true,
        },
      },
      workers: [],
    });
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]).toMatchObject({ text: "已完成正文", streaming: false });
    expect(state.thoughtsByUtterance["u-finished"]?.streaming).toBe(false);
    expect(state.pendingThoughtsByStep["step-finished"]).toBeUndefined();
  });
});
