/**
 * Web 调试台状态模块入口。
 *
 * 提供 StoreContext、StoreProvider 与 useStore，封装会话激活、REST/SSE 连接、消息发送、
 * barge-in 及 worker/capability 操作。状态类型、初始状态和事件归约位于 `./store/reducer.ts`。
 */
import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  type ReactNode,
} from "react";
import * as api from "./api/client";
import { connectSessionStream } from "./api/sse";
import { initialState, reducer, type State } from "./store/reducer";
import type { SendMessageOptions } from "./types";

export type { State } from "./store/reducer";

export interface Store {
  readonly state: State;
  readonly activate: (sessionId: string) => void;
  readonly createAndActivate: (sessionId?: string) => Promise<void>;
  readonly send: (text: string, options?: SendMessageOptions) => Promise<void>;
  readonly setCoalesceMs: (coalesceMs: number) => void;
  readonly bargeIn: () => Promise<void>;
  readonly abortWorker: (actionId: string) => Promise<void>;
  readonly reloadCapabilities: () => Promise<void>;
  readonly resolveInteraction: (interactionId: string, response: unknown) => Promise<void>;
  readonly refreshExtensionsDebug: () => Promise<void>;
  readonly refreshCharacterCards: () => Promise<void>;
  readonly activateCharacterCard: (cardId: string) => Promise<string>;
  readonly uploadCharacterCard: (file: File) => Promise<string>;
  readonly dismissFailure: () => void;
  readonly clearDraftPrefill: () => void;
  readonly rephraseLastMessage: () => void;
  readonly retryLastMessage: () => Promise<void>;
}

export const StoreContext = createContext<Store | null>(null);

// 仅开发构建存在：?fixture 以设计稿参考状态渲染界面，用于无 LLM Key 时的视觉校验。
// 生产构建中 import.meta.env.DEV 为 false，整个分支连同动态 import 都会被摇掉。
const FixtureProvider = import.meta.env.DEV ? lazy(() => import("./fixture")) : null;

export function StoreProvider({ children }: { children: ReactNode }) {
  if (FixtureProvider !== null && new URLSearchParams(window.location.search).has("fixture")) {
    return (
      <Suspense fallback={null}>
        <FixtureProvider>{children}</FixtureProvider>
      </Suspense>
    );
  }
  return <LiveStoreProvider>{children}</LiveStoreProvider>;
}

function LiveStoreProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, initialState);

  const fetchSnapshot = useCallback(async (sessionId: string) => {
    const [mindState, eventsResult, workersResult, interactionsResult, execResult] =
      await Promise.all([
        api.fetchState(sessionId),
        api.fetchEvents(sessionId),
        api.fetchWorkers(sessionId),
        api.fetchPendingInteractions(sessionId).catch(() => ({ interactions: [] })),
        api.fetchExecutiveSnapshot(sessionId).catch(() => ({ executive: null, jobs: [] })),
      ]);
    return {
      mindState,
      events: eventsResult.events,
      ...(eventsResult.thoughtsByUtterance === undefined
        ? {}
        : { thoughtsByUtterance: eventsResult.thoughtsByUtterance }),
      ...(eventsResult.pendingThoughtsByStep === undefined
        ? {}
        : { pendingThoughtsByStep: eventsResult.pendingThoughtsByStep }),
      ...(eventsResult.discardedUtterances === undefined
        ? {}
        : { discardedUtterances: eventsResult.discardedUtterances }),
      workers: workersResult.workers,
      jobs: execResult.jobs,
      executiveState: execResult.executive,
      pendingInteractions: interactionsResult.interactions,
    };
  }, []);

  const reportError = useCallback((error: unknown) => {
    dispatch({
      type: "send.error",
      message: error instanceof Error ? error.message : String(error),
    });
  }, []);

  const activate = useCallback(
    (sessionId: string) => {
      void fetchSnapshot(sessionId)
        .then((snapshot) => {
          dispatch({ type: "activated", sessionId, ...snapshot });
        })
        .catch(reportError);
    },
    [fetchSnapshot, reportError],
  );

  // 断线重连后以 REST 全量对齐：EventSource 不带 Last-Event-ID，断线期间的事件会漏掉。
  const resync = useCallback(
    (sessionId: string) => {
      void fetchSnapshot(sessionId)
        .then((snapshot) => {
          dispatch({ type: "resynced", sessionId, ...snapshot });
        })
        .catch(reportError);
    },
    [fetchSnapshot, reportError],
  );

  // 启动：健康检查 + 能力清单 + 会话列表，然后激活默认会话。
  useEffect(() => {
    void (async () => {
      const [health, capabilities, sessionsResult] = await Promise.all([
        api.fetchHealth(),
        api.fetchCapabilities(),
        api.fetchSessions(),
      ]);
      // 并行预拉当前激活角色卡元数据（静默失败，不阻断启动）。
      void api
        .fetchCharacterCards()
        .then((payload) => dispatch({ type: "cards.loaded", payload }))
        .catch(() => undefined);
      // capabilities 是本次新增的字段；后端未返回时按 null 处理，不让面板读到 undefined。
      dispatch({
        type: "health",
        llmConfigured: health.llmConfigured,
        capabilitySummary: health.capabilities ?? null,
      });
      dispatch({ type: "capabilities", capabilities: capabilities.capabilities });
      dispatch({ type: "sessions", sessions: sessionsResult.sessions });
      const preferred =
        sessionsResult.sessions.find((s) => s.sessionId === "web-dev") ??
        sessionsResult.sessions[0];
      if (preferred !== undefined) activate(preferred.sessionId);
    })().catch(reportError);
  }, [activate, reportError]);

  // SSE：跟随活跃会话重订阅。
  useEffect(() => {
    if (state.activeSessionId === null) return;
    const sessionId = state.activeSessionId;
    let opened = false;
    return connectSessionStream(sessionId, {
      onEvent: (event) => dispatch({ type: "server-event", event }),
      onConnectionChange: (connected) => {
        dispatch({ type: "sse", connected });
        // 首次连接前 activate 已拉取全量；此后的每次重新打开都视为重连，需要对齐。
        if (connected && opened) resync(sessionId);
        if (connected) opened = true;
      },
    });
  }, [state.activeSessionId, resync]);

  const createAndActivate = useCallback(
    async (sessionId?: string) => {
      const session = await api.createSession(sessionId);
      dispatch({ type: "session.added", session });
      activate(session.sessionId);
    },
    [activate],
  );

  const send = useCallback(
    async (text: string, options?: SendMessageOptions) => {
      const sessionId = state.activeSessionId;
      const trimmed = text.trim();
      const hasParts = options?.parts !== undefined && options.parts.length > 0;
      if (sessionId === null || (trimmed.length === 0 && !hasParts)) return;
      const displayText =
        trimmed.length > 0
          ? trimmed
          : (options?.parts
              ?.map((part) =>
                part.type === "text"
                  ? part.content
                  : part.type === "media"
                    ? (part.fastSummary ?? `[media:${part.kind} assetId=${part.assetId}]`)
                    : (part.title ?? `[thread_log · ${part.messages.length}条]`),
              )
              .join("\n") ?? "");
      dispatch({
        type: "send.start",
        text: displayText,
        ...(options?.envelopePreview === undefined
          ? {}
          : { inputEnvelope: options.envelopePreview }),
      });
      try {
        const effectiveCoalesce = options?.coalesceMsOverride ?? state.coalesceMs;
        await api.sendMessage(sessionId, trimmed, effectiveCoalesce, options);
        dispatch({ type: "send.settled" });
      } catch (error: unknown) {
        dispatch({
          type: "send.error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [state.activeSessionId, state.coalesceMs],
  );

  const setCoalesceMs = useCallback((coalesceMs: number) => {
    dispatch({ type: "coalesce", coalesceMs });
  }, []);

  const bargeIn = useCallback(async () => {
    const sessionId = state.activeSessionId;
    if (sessionId === null) return;
    // 回传当前流式气泡已渲染的文本，后端据此对账截断；没有流式气泡则不传。
    const streaming = state.messages.findLast(
      (message) => message.role === "bot" && message.streaming,
    );
    await api.bargeIn(sessionId, streaming?.text);
  }, [state.activeSessionId, state.messages]);

  const abortWorker = useCallback(async (actionId: string) => {
    await api.abortWorker(actionId);
  }, []);

  const resolveInteraction = useCallback(
    async (interactionId: string, response: unknown) => {
      const sessionId = state.activeSessionId;
      if (sessionId === null) return;
      await api.resolveInteraction(sessionId, interactionId, response);
      dispatch({ type: "interaction.dismissed", interactionId });
    },
    [state.activeSessionId],
  );

  const refreshExtensionsDebug = useCallback(async () => {
    const snapshot = await api.fetchExtensionsDebug();
    dispatch({ type: "extensions.debug", snapshot });
  }, []);

  const refreshCharacterCards = useCallback(async () => {
    const payload = await api.fetchCharacterCards();
    dispatch({ type: "cards.loaded", payload });
  }, []);

  const activateCharacterCard = useCallback(async (cardId: string): Promise<string> => {
    const result = await api.activateCharacterCard(cardId);
    dispatch({
      type: "cards.loaded",
      payload: {
        activeCardId: result.activeCardId,
        activeCard: result.activeCard ?? null,
        cards: result.cards,
      },
    });
    const card = result.activeCard;
    const detail =
      card !== undefined
        ? `${card.metadata.name}（${card.filename} · ${card.metadata.spec}）`
        : result.activeCardId;
    return result.hotSwapped ? `已热切换至角色卡：${detail}` : `已切换角色卡：${detail}`;
  }, []);

  const uploadCharacterCard = useCallback(async (file: File): Promise<string> => {
    const result = await api.uploadCharacterCardFile(file);
    dispatch({
      type: "cards.loaded",
      payload: {
        activeCardId: result.activeCardId,
        activeCard: result.activeCard ?? null,
        cards: result.cards,
      },
    });
    const card = result.activeCard;
    const detail =
      card !== undefined
        ? `${card.metadata.name}（${card.filename} · ${card.metadata.spec}）`
        : file.name;
    return result.hotSwapped ? `已导入并热生效角色卡：${detail}` : `已导入角色卡：${detail}`;
  }, []);

  const dismissFailure = useCallback(() => {
    dispatch({ type: "failure.dismiss" });
  }, []);

  const clearDraftPrefill = useCallback(() => {
    dispatch({ type: "draft.prefill", text: null });
  }, []);

  const rephraseLastMessage = useCallback(() => {
    const lastUser = state.messages.findLast((m) => m.role === "user");
    dispatch({ type: "failure.dismiss" });
    dispatch({ type: "draft.prefill", text: lastUser?.text ?? "" });
  }, [state.messages]);

  const retryLastMessage = useCallback(async () => {
    const lastUser = state.messages.findLast((m) => m.role === "user");
    if (lastUser === undefined) return;
    await send(lastUser.text);
  }, [send, state.messages]);

  const reloadCapabilities = useCallback(async () => {
    dispatch({ type: "capabilities.reload.start" });
    try {
      const result = await api.reloadCapabilities();
      // 422 时后端保留旧连接并回传旧清单；清单为空（契约外的响应）时不覆盖面板现有内容。
      if (result.ok || result.capabilities.length > 0) {
        dispatch({ type: "capabilities", capabilities: result.capabilities });
      }
      const detail =
        result.error === undefined
          ? null
          : result.hint === undefined
            ? result.error
            : `${result.error}（${result.hint}）`;
      dispatch({
        type: "capabilities.reload.settled",
        error: result.ok ? null : (detail ?? "重载失败"),
      });
    } catch (error: unknown) {
      dispatch({
        type: "capabilities.reload.settled",
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // 刷新 /api/health 的能力摘要（最近重载时间 / 重载错误）；失败时保留旧值，不影响本次结果。
    try {
      const health = await api.fetchHealth();
      dispatch({
        type: "health",
        llmConfigured: health.llmConfigured,
        capabilitySummary: health.capabilities ?? null,
      });
    } catch {
      // 摘要刷新是锦上添花，静默失败。
    }
  }, []);

  const store = useMemo<Store>(
    () => ({
      state,
      activate,
      createAndActivate,
      send,
      setCoalesceMs,
      bargeIn,
      abortWorker,
      reloadCapabilities,
      resolveInteraction,
      refreshExtensionsDebug,
      refreshCharacterCards,
      activateCharacterCard,
      uploadCharacterCard,
      dismissFailure,
      clearDraftPrefill,
      rephraseLastMessage,
      retryLastMessage,
    }),
    [
      state,
      activate,
      createAndActivate,
      send,
      setCoalesceMs,
      bargeIn,
      abortWorker,
      reloadCapabilities,
      resolveInteraction,
      refreshExtensionsDebug,
      refreshCharacterCards,
      activateCharacterCard,
      uploadCharacterCard,
      dismissFailure,
      clearDraftPrefill,
      rephraseLastMessage,
      retryLastMessage,
    ],
  );
  return <StoreContext.Provider value={store}>{children}</StoreContext.Provider>;
}

export function useStore(): Store {
  const store = useContext(StoreContext);
  if (store === null) throw new Error("useStore 必须在 StoreProvider 内使用");
  return store;
}
