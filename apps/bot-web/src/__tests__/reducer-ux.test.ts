import { describe, expect, it } from "vitest";
import { initialState, reducer } from "../store/reducer";

describe("bot-web UX reducer（思维链分轨、强交互挂起、风控隔离与外挂观测）", () => {
  it("聚合 thought.delta 并在 utterance.finish 后收敛 streaming 状态", () => {
    let state = reducer(initialState, {
      type: "server-event",
      event: {
        type: "thought.delta",
        sessionId: "s1",
        turnId: "t1",
        utteranceId: "u1",
        deltaText: "先分析日志",
        chunkIndex: 0,
      },
    });
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "thought.delta",
        sessionId: "s1",
        turnId: "t1",
        utteranceId: "u1",
        deltaText: "，再定位根因。",
        chunkIndex: 1,
      },
    });
    expect(state.thoughtsByTurn.t1).toEqual({
      text: "先分析日志，再定位根因。",
      streaming: true,
    });

    state = reducer(state, {
      type: "server-event",
      event: {
        type: "utterance.finish",
        sessionId: "s1",
        result: {
          utteranceId: "u1",
          turnId: "t1",
          actualSpokenText: "已定位到配置路径错误。",
          wasInterrupted: false,
        },
      },
    });
    expect(state.thoughtsByTurn.t1?.streaming).toBe(false);
  });

  it("处理 interaction.requested / resolved 挂起与收起，以及 failure.notice 标记隔离消息", () => {
    let state = reducer(initialState, {
      type: "activated",
      sessionId: "s1",
      mindState: {
        sessionId: "s1",
        stateVersion: 1,
        updatedAt: "2026-12-21T00:00:00.000Z",
        emotionalState: {},
        recalledMemories: [],
        verifiedFacts: [],
        pendingSparks: [],
        passthroughSlots: {},
      },
      events: [
        {
          type: "USER_SPOKE",
          eventId: "evt-u1",
          sessionId: "s1",
          timestamp: "2026-12-21T00:00:00.000Z",
          turnId: "t1",
          text: "触发风控的消息",
          modality: "text",
        },
      ],
      workers: [],
    });

    state = reducer(state, {
      type: "server-event",
      event: {
        type: "failure.notice",
        sessionId: "s1",
        failure: {
          code: "INPUT_BLOCKED",
          turnId: "t1",
          retryable: false,
          userHint: "请换个说法重试。",
          quarantinedNodeIds: ["evt-u1"],
        },
      },
    });
    expect(state.latestFailure?.code).toBe("INPUT_BLOCKED");
    expect(state.messages[0]?.visibility).toBe("quarantined");
    expect(state.messages[0]?.quarantineReason).toBe("INPUT_BLOCKED");

    state = reducer(state, {
      type: "server-event",
      event: {
        type: "interaction.requested",
        sessionId: "s1",
        turnId: "t2",
        interaction: {
          interactionId: "ix-1",
          sessionId: "s1",
          turnId: "t2",
          status: "pending",
          payload: {
            interactionId: "ix-1",
            kind: "confirm",
            title: "确认执行",
            prompt: "是否继续？",
            expiresAt: Date.now() + 30_000,
          },
          expiresAt: Date.now() + 30_000,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      },
    });
    expect(state.pendingInteractions).toHaveLength(1);

    state = reducer(state, {
      type: "server-event",
      event: {
        type: "interaction.resolved",
        sessionId: "s1",
        turnId: "t2",
        interactionId: "ix-1",
        status: "resolved",
        response: { confirmed: true },
      },
    });
    expect(state.pendingInteractions).toHaveLength(0);
  });
});
