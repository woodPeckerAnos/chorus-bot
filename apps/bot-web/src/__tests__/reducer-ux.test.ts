import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  buildOutboundMessageFromDraft,
  EMPTY_CONTEXT_FEED_DRAFT,
  extractEnvelopeBadges,
  isLocationOnlyDraft,
  parseRawThreadLogLines,
  resolveUserBubbleDisplayText,
} from "../lib/context-feed";
import { MessageList } from "../components/MessageList";
import { StoreContext, type State, type Store } from "../store";
import { initialState, reducer } from "../store/reducer";
import { findSilentSettledNotice } from "../store/messages";
import { describeExtensionStatus } from "../components/ExtensionsPanel";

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
    expect(state.thoughtsByUtterance.u1).toEqual({
      text: "先分析日志，再定位根因。",
      streaming: true,
      utteranceId: "u1",
      turnId: "t1",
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
    expect(state.thoughtsByUtterance.u1?.streaming).toBe(false);
  });

  it("收到 utterance.begin 与 thought.delta 时立即挂载 Bot 占位气泡，首帧 speech.chunk 平滑复用不重复", () => {
    let state = reducer(initialState, {
      type: "server-event",
      event: {
        type: "utterance.begin",
        sessionId: "s1",
        turnId: "t-think",
        utteranceId: "u-think",
      },
    });
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]).toMatchObject({
      role: "bot",
      turnId: "t-think",
      utteranceId: "u-think",
      text: "",
      streaming: true,
    });
    // utterance.begin 未收到真实 thought.delta 前不创建空思考条目，避免 --think off 闪现空思考条。
    expect(state.thoughtsByUtterance["u-think"]).toBeUndefined();

    state = reducer(state, {
      type: "server-event",
      event: {
        type: "thought.delta",
        sessionId: "s1",
        turnId: "t-think",
        utteranceId: "u-think",
        deltaText: "推理链条",
        chunkIndex: 0,
      },
    });
    expect(state.messages).toHaveLength(1);
    expect(state.thoughtsByUtterance["u-think"]).toEqual({
      text: "推理链条",
      streaming: true,
      utteranceId: "u-think",
      turnId: "t-think",
    });

    state = reducer(state, {
      type: "server-event",
      event: {
        type: "speech.chunk",
        sessionId: "s1",
        turnId: "t-think",
        utteranceId: "u-think",
        deltaText: "最终回答",
        isFinal: false,
      },
    });
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]?.text).toBe("最终回答");

    state = reducer(state, {
      type: "server-event",
      event: {
        type: "utterance.finish",
        sessionId: "s1",
        result: {
          utteranceId: "u-think",
          turnId: "t-think",
          actualSpokenText: "最终回答",
          wasInterrupted: false,
        },
      },
    });
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]?.streaming).toBe(false);
    expect(state.thoughtsByUtterance["u-think"]).toEqual({
      text: "推理链条",
      streaming: false,
      utteranceId: "u-think",
      turnId: "t-think",
    });

    // 无任何思考输出的普通轮次（--think off），自始至终不创建思考条目、不渲染空折叠条。
    let plain = reducer(initialState, {
      type: "server-event",
      event: {
        type: "utterance.begin",
        sessionId: "s1",
        turnId: "t-plain",
        utteranceId: "u-plain",
      },
    });
    plain = reducer(plain, {
      type: "server-event",
      event: {
        type: "utterance.finish",
        sessionId: "s1",
        result: {
          utteranceId: "u-plain",
          turnId: "t-plain",
          actualSpokenText: "直接回复",
          wasInterrupted: false,
        },
      },
    });
    expect(plain.thoughtsByUtterance["u-plain"]).toBeUndefined();
    expect(renderMessageListHtml(plain)).not.toContain('data-testid="thought-disclosure"');
  });

  it("极端情况下收到 utterCount=0 的 TURN_SETTLED 时派生轻量系统状态条，SUPERSEDED 不误报", () => {
    const baseUser = {
      id: "u:t-silent:1",
      eventId: "evt-u-s",
      role: "user" as const,
      text: "测试消息",
      streaming: false,
      turnId: "t-silent",
    };
    const notice = findSilentSettledNotice(
      [
        {
          type: "TURN_SETTLED",
          eventId: "evt-settle-1",
          sessionId: "s1",
          timestamp: "2026-12-22T00:00:01.000Z",
          turnId: "t-silent",
          reason: "COMPLETED",
          mindVersion: 0,
          lastSpokenMindVersion: 0,
          reentryCount: 2,
          recallHopCount: 1,
          utterCount: 0,
        },
      ],
      [baseUser],
      [],
      [],
    );
    expect(notice?.turnId).toBe("t-silent");
    expect(notice?.reason).toBe("COMPLETED");

    // 被更新用户输入抢占（SUPERSEDED）或已有 Bot 气泡时，不显示静默结束条。
    const superseded = findSilentSettledNotice(
      [
        {
          type: "TURN_SETTLED",
          eventId: "evt-settle-2",
          sessionId: "s1",
          timestamp: "2026-12-22T00:00:01.000Z",
          turnId: "t-silent",
          reason: "SUPERSEDED",
          mindVersion: 0,
          lastSpokenMindVersion: 0,
          reentryCount: 1,
          recallHopCount: 0,
          utterCount: 0,
        },
      ],
      [baseUser],
      [],
      [],
    );
    expect(superseded).toBeNull();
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

  it("解析多行转发聊天记录、组装纯媒体与多模态情景信封，并在消息气泡上正确提取情景徽章", () => {
    const parsed = parseRawThreadLogLines(
      "[10:01] Alice: 先发个截图\n补充第二行\nBob：收到，晚上新宿吃拉面",
    );
    expect(parsed).toEqual([
      { sender: "Alice", ts: "10:01", text: "先发个截图\n补充第二行" },
      { sender: "Bob", ts: expect.any(String), text: "收到，晚上新宿吃拉面" },
    ]);

    // 纯媒体（无正文）允许组装发送，满足纯媒体防抖测试。
    const pureMedia = buildOutboundMessageFromDraft({
      sessionId: "s-web",
      text: "",
      draft: {
        ...EMPTY_CONTEXT_FEED_DRAFT,
        mediaItems: [{ type: "media", kind: "image", assetId: "img-99" }],
      },
    });
    expect(pureMedia.hasPayload).toBe(true);
    expect(pureMedia.parts).toEqual([{ type: "media", kind: "image", assetId: "img-99" }]);

    // 完整多模态 + thread_log + ambient.location 组装并提取气泡徽章。
    const rich = buildOutboundMessageFromDraft({
      sessionId: "s-web",
      text: "帮我总结",
      draft: {
        threadTitle: "约饭群",
        threadMessages: parsed,
        mediaItems: [{ type: "media", kind: "audio", assetId: "aud-1", fastSummary: "30秒语音" }],
        locationEnabled: true,
        locationLabel: "Tokyo Shinjuku",
        locationPrecision: "poi",
      },
    });
    expect(rich.hasPayload).toBe(true);
    expect(rich.envelopePreview).toBeDefined();
    const badges = extractEnvelopeBadges(rich.envelopePreview);
    expect(badges.map((b) => b.kind)).toEqual(["media", "thread_log", "location"]);
    expect(badges[0]?.label).toContain("aud-1");
    expect(badges[1]?.label).toContain("约饭群");
    expect(badges[2]?.label).toContain("Tokyo Shinjuku (poi)");

    // reducer 乐观写入与 SSE USER_SPOKE 落盘均保留 inputEnvelope。
    let state = reducer(initialState, {
      type: "send.start",
      text: rich.displayText,
      ...(rich.envelopePreview === undefined ? {} : { inputEnvelope: rich.envelopePreview }),
    });
    expect(state.messages[0]?.inputEnvelope?.ambient?.location?.label).toBe("Tokyo Shinjuku");

    state = reducer(state, {
      type: "server-event",
      event: {
        type: "event.appended",
        sessionId: "s-web",
        event: {
          type: "USER_SPOKE",
          eventId: "evt-u99",
          sessionId: "s-web",
          timestamp: "2026-12-22T00:00:00.000Z",
          turnId: "turn-99",
          text: rich.displayText,
          modality: "text",
          ...(rich.envelopePreview === undefined ? {} : { inputEnvelope: rich.envelopePreview }),
        },
      },
    });
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]?.eventId).toBe("evt-u99");
    expect(state.messages[0]?.inputEnvelope?.parts).toHaveLength(3);
  });

  it("将扩展熔断态与进程存活态准确映射为双语状态徽章（kill -9 后不亮绿灯）", () => {
    expect(describeExtensionStatus({ state: "CLOSED", alive: true })).toMatchObject({
      label: "运行中 (CLOSED)",
      tone: "healthy",
    });
    expect(describeExtensionStatus({ state: "CLOSED", alive: false })).toMatchObject({
      label: "已退出 · 待重建",
      tone: "exited",
    });
    expect(describeExtensionStatus({ state: "OPEN", alive: true })).toMatchObject({
      label: "已熔断 (OPEN)",
      tone: "open",
    });
    expect(describeExtensionStatus({ state: "HALF_OPEN", alive: true })).toMatchObject({
      label: "探活中 (HALF_OPEN)",
      tone: "half_open",
    });
    expect(describeExtensionStatus({ state: "ROLLBACK", alive: true })).toMatchObject({
      label: "回滚中 (ROLLBACK)",
      tone: "rollback",
    });
  });

  it("识别仅勾选位置草稿，并在用户气泡已渲染 thread_log 徽章时避免正文重复拼接标题", () => {
    expect(
      isLocationOnlyDraft("   ", {
        ...EMPTY_CONTEXT_FEED_DRAFT,
        locationEnabled: true,
        locationLabel: "杭州西湖断桥",
        locationPrecision: "poi",
      }),
    ).toBe(true);
    expect(
      isLocationOnlyDraft("附近哪里适合散步", {
        ...EMPTY_CONTEXT_FEED_DRAFT,
        locationEnabled: true,
        locationLabel: "杭州西湖断桥",
        locationPrecision: "poi",
      }),
    ).toBe(false);

    // 当后端 USER_SPOKE 把 thread_log 标题拼入 text 时，用户气泡正文仅展示显式文本，不重复标题。
    const deduped = resolveUserBubbleDisplayText({
      text: "帮我总结这段群聊\n需求评审群 </readonly_thread_log>",
      inputEnvelope: {
        turnId: "t-dedup",
        sessionId: "s-web",
        idempotencyKey: "idem-dedup",
        parts: [
          { type: "text", content: "帮我总结这段群聊" },
          {
            type: "thread_log",
            title: "需求评审群 </readonly_thread_log>",
            messages: [{ sender: "PM", ts: "10:00", text: "确认发布窗口" }],
          },
        ],
      },
    });
    expect(deduped).toEqual({ text: "帮我总结这段群聊" });

    // 仅转发 thread_log 无正文时，给出轻提示而不重复原始标题。
    const threadOnly = resolveUserBubbleDisplayText({
      text: "需求评审群",
      inputEnvelope: {
        turnId: "t-only",
        sessionId: "s-web",
        idempotencyKey: "idem-only",
        parts: [
          {
            type: "thread_log",
            title: "需求评审群",
            messages: [{ sender: "PM", ts: "10:00", text: "确认发布窗口" }],
          },
        ],
      },
    });
    expect(threadOnly.text).toBe("");
    expect(threadOnly.mutedFallback).toContain("聊天记录");
  });

  it("实时追踪 executive.progress / jobs，并在 utterance.discard 与空打断时静默移除空占位气泡（零 No speech delivered）", () => {
    let state = reducer(initialState, {
      type: "server-event",
      event: {
        type: "executive.progress",
        sessionId: "s1",
        progress: {
          sessionId: "s1",
          turnId: "t1",
          status: "ACTIVE",
          phase: "dispatching_job",
          label: "已派发后台任务 #job_01 (realtime_search)",
          step: 1,
          maxStepsPerWake: 8,
          epochIndex: 0,
          activeJobsCount: 1,
          jobId: "job_01",
          capability: "realtime_search",
          timestamp: "2026-12-22T00:00:00.000Z",
        },
      },
    });
    expect(state.executiveProgress?.label).toContain("#job_01");

    // 挂载未出字占位气泡后收到 utterance.discard -> 必须彻底移除，不残留空壳
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "utterance.begin",
        sessionId: "s1",
        turnId: "t1",
        utteranceId: "u-empty",
      },
    });
    expect(state.messages).toHaveLength(1);
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "utterance.discard",
        sessionId: "s1",
        turnId: "t1",
        utteranceId: "u-empty",
        reason: "superseded_before_first_speech_char",
      },
    });
    expect(state.messages).toHaveLength(0);

    // 即使收到空文本的 utterance.abort 也应静默移除占位气泡
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "utterance.begin",
        sessionId: "s1",
        turnId: "t2",
        utteranceId: "u-abort-empty",
      },
    });
    state = reducer(state, {
      type: "server-event",
      event: {
        type: "utterance.abort",
        sessionId: "s1",
        reason: "interrupted",
        result: {
          utteranceId: "u-abort-empty",
          turnId: "t2",
          actualSpokenText: "",
          wasInterrupted: true,
        },
      },
    });
    expect(state.messages).toHaveLength(0);
  });
});
