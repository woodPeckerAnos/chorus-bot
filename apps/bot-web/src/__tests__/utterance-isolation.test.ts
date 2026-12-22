import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MessageList } from "../components/MessageList";
import { StoreContext, type State, type Store } from "../store";
import { initialState, reducer } from "../store/reducer";

function renderMessageListHtml(state: State): string {
  const noop = (): void => undefined;
  const noopAsync = async (): Promise<void> => undefined;
  const store: Store = {
    state,
    activate: noop,
    createAndActivate: noopAsync,
    send: noopAsync,
    setCoalesceMs: noop,
    bargeIn: noopAsync,
    abortWorker: noopAsync,
    reloadCapabilities: noopAsync,
    resolveInteraction: noopAsync,
    refreshExtensionsDebug: noopAsync,
    refreshCharacterCards: noopAsync,
    activateCharacterCard: async () => "",
    uploadCharacterCard: async () => "",
    dismissFailure: noop,
    clearDraftPrefill: noop,
    rephraseLastMessage: noop,
    retryLastMessage: noopAsync,
  };
  return renderToStaticMarkup(
    createElement(StoreContext.Provider, { value: store }, createElement(MessageList)),
  );
}

describe("bot-web utteranceId 思考隔离、discard 清理与历史回放", () => {
  it("同一 turnId 多气泡按 utteranceId 严格隔离思考流、discard 清理与刷新回放", () => {
    // 1. 气泡 1（u-bridge）：--think off，先派发安抚气泡，无任何思考增量。
    let state = reducer(initialState, {
      type: "server-event",
      event: {
        type: "utterance.begin",
        sessionId: "s1",
        turnId: "turn-multi",
        utteranceId: "u-bridge",
        stepId: "step-1",
      },
    });
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "speech.chunk",
        sessionId: "s1",
        turnId: "turn-multi",
        utteranceId: "u-bridge",
        deltaText: "好的，我去帮你查一下。",
        isFinal: true,
      },
    });
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "utterance.finish",
        sessionId: "s1",
        result: {
          utteranceId: "u-bridge",
          turnId: "turn-multi",
          actualSpokenText: "好的，我去帮你查一下。",
          wasInterrupted: false,
        },
      },
    });
    expect(state.thoughtsByUtterance["u-bridge"]).toBeUndefined();

    // 2. 气泡 2（u-report，同 turnId）：思考流早于 utterance.begin 启动，先走临时 stepId="step-2"。
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "thought.delta",
        sessionId: "s1",
        turnId: "turn-multi",
        stepId: "step-2",
        deltaText: "先核对后台检索结果",
        chunkIndex: 0,
      },
    });
    expect(state.pendingThoughtsByStep["step-2"]?.text).toBe("先核对后台检索结果");
    const preBindMessageId = state.messages[1]?.id;
    expect(preBindMessageId).toBe("step:step-2");

    // 收到带同一 stepId 的 utterance.begin：原子交接至 u-report 且保留相同 message.id（零闪烁）。
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "utterance.begin",
        sessionId: "s1",
        turnId: "turn-multi",
        utteranceId: "u-report",
        stepId: "step-2",
      },
    });
    expect(state.pendingThoughtsByStep["step-2"]).toBeUndefined();
    expect(state.messages[1]?.id).toBe(preBindMessageId);
    expect(state.messages[1]?.utteranceId).toBe("u-report");
    expect(state.thoughtsByUtterance["u-report"]?.text).toBe("先核对后台检索结果");

    state = reducer(state, {
      type: "server-event",
      event: {
        type: "thought.delta",
        sessionId: "s1",
        turnId: "turn-multi",
        utteranceId: "u-report",
        stepId: "step-2",
        deltaText: "，再组织条理化汇报。",
        chunkIndex: 1,
      },
    });
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "speech.chunk",
        sessionId: "s1",
        turnId: "turn-multi",
        utteranceId: "u-report",
        deltaText: "查到了：今日现货金价 628.5 元/克。",
        isFinal: true,
      },
    });
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "utterance.finish",
        sessionId: "s1",
        result: {
          utteranceId: "u-report",
          turnId: "turn-multi",
          actualSpokenText: "查到了：今日现货金价 628.5 元/克。",
          wasInterrupted: false,
        },
      },
    });

    const reportThought = "先核对后台检索结果，再组织条理化汇报。";
    expect(state.thoughtsByUtterance["u-bridge"]).toBeUndefined();
    expect(state.thoughtsByUtterance["u-report"]).toEqual({
      text: reportThought,
      streaming: false,
      utteranceId: "u-report",
      turnId: "turn-multi",
      stepId: "step-2",
    });

    // 两条同 turnId 气泡中只有 u-report 渲染折叠条，u-bridge（--think off）不渲染。
    const twoBubbleHtml = renderMessageListHtml(state);
    expect(twoBubbleHtml.match(/data-testid="thought-disclosure"/gu)).toHaveLength(1);
    expect(twoBubbleHtml).toContain(`${reportThought.length} chars`);
    expect(twoBubbleHtml).toContain("好的，我去帮你查一下。");
    expect(twoBubbleHtml).toContain("查到了：今日现货金价 628.5 元/克。");

    // 3. 气泡 3（u-discard）：先收思考后被静默回收，清理自身且绝不伤及 u-report。
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "utterance.begin",
        sessionId: "s1",
        turnId: "turn-multi",
        utteranceId: "u-discard",
        stepId: "step-3",
      },
    });
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "thought.delta",
        sessionId: "s1",
        turnId: "turn-multi",
        utteranceId: "u-discard",
        stepId: "step-3",
        deltaText: "废弃思考不应串扰",
        chunkIndex: 0,
      },
    });
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "utterance.discard",
        sessionId: "s1",
        turnId: "turn-multi",
        utteranceId: "u-discard",
        stepId: "step-3",
        reason: "superseded_before_first_char",
      },
    });
    expect(state.messages).toHaveLength(2);
    expect(state.thoughtsByUtterance["u-discard"]).toBeUndefined();
    expect(state.thoughtsByUtterance["u-report"]?.text).toBe(reportThought);

    // 4. 气泡 4（u-second-thought）：独立思考流，字数与内容与 u-report 完全隔离。
    const secondThought = "补充说明风险提示。";
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "utterance.begin",
        sessionId: "s1",
        turnId: "turn-multi",
        utteranceId: "u-second-thought",
      },
    });
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "thought.delta",
        sessionId: "s1",
        turnId: "turn-multi",
        utteranceId: "u-second-thought",
        deltaText: secondThought,
        chunkIndex: 0,
      },
    });
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "utterance.finish",
        sessionId: "s1",
        result: {
          utteranceId: "u-second-thought",
          turnId: "turn-multi",
          actualSpokenText: "顺便提醒关注短期波动。",
          wasInterrupted: false,
        },
      },
    });
    expect(state.thoughtsByUtterance["u-second-thought"]?.text).toBe(secondThought);
    expect(state.thoughtsByUtterance["u-report"]?.text).toBe(reportThought);

    const threeBubbleHtml = renderMessageListHtml(state);
    expect(threeBubbleHtml.match(/data-testid="thought-disclosure"/gu)).toHaveLength(2);
    expect(threeBubbleHtml).toContain(`${reportThought.length} chars`);
    expect(threeBubbleHtml).toContain(`${secondThought.length} chars`);
    expect(threeBubbleHtml).not.toContain("废弃思考不应串扰");

    // 5. 模拟刷新页面后拉取历史事件与 thoughtsByUtterance：仍按 utteranceId 隔离，绝不重新合并。
    const replayed = reducer(initialState, {
      type: "activated",
      sessionId: "s1",
      mindState: {
        sessionId: "s1",
        stateVersion: 2,
        updatedAt: "2026-12-23T00:00:00.000Z",
        emotionalState: {},
        recalledMemories: [],
        verifiedFacts: [],
        pendingSparks: [],
        passthroughSlots: {},
      },
      events: [
        {
          type: "BOT_SPOKE",
          seqId: 1,
          eventId: "e-b1",
          sessionId: "s1",
          timestamp: "2026-12-23T00:00:01.000Z",
          turnId: "turn-multi",
          utteranceId: "u-bridge",
          actualSpokenText: "好的，我去帮你查一下。",
          wasInterrupted: false,
          consumedSparkIds: [],
        },
        {
          type: "BOT_SPOKE",
          seqId: 2,
          eventId: "e-b2",
          sessionId: "s1",
          timestamp: "2026-12-23T00:00:05.000Z",
          turnId: "turn-multi",
          utteranceId: "u-report",
          actualSpokenText: "查到了：今日现货金价 628.5 元/克。",
          wasInterrupted: false,
          consumedSparkIds: [],
        },
        {
          type: "BOT_SPOKE",
          seqId: 3,
          eventId: "e-b3",
          sessionId: "s1",
          timestamp: "2026-12-23T00:00:08.000Z",
          turnId: "turn-multi",
          utteranceId: "u-second-thought",
          actualSpokenText: "顺便提醒关注短期波动。",
          wasInterrupted: false,
          consumedSparkIds: [],
        },
      ],
      thoughtsByUtterance: {
        "u-report": {
          utteranceId: "u-report",
          turnId: "turn-multi",
          text: reportThought,
          streaming: false,
        },
        "u-second-thought": {
          utteranceId: "u-second-thought",
          turnId: "turn-multi",
          text: secondThought,
          streaming: false,
        },
      },
      workers: [],
    });

    const replayedHtml = renderMessageListHtml(replayed);
    expect(replayedHtml.match(/data-testid="thought-disclosure"/gu)).toHaveLength(2);
    expect(replayedHtml).toContain(`${reportThought.length} chars`);
    expect(replayedHtml).toContain(`${secondThought.length} chars`);
    expect(replayed.thoughtsByUtterance["u-bridge"]).toBeUndefined();
  });
});
