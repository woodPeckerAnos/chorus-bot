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
import { artifactUrlsForEvent } from "./lib/artifacts";
import type {
  ActiveActionRef,
  CapabilitiesStatusSummary,
  CapabilityInfo,
  ChatMessage,
  DomainEvent,
  MindState,
  ServerEvent,
  SessionInfo,
  StanceFrame,
  TurnError,
  TurnTelemetry,
} from "./types";

/** 与服务端默认一致的聚合窗：相邻消息在窗内合并为一个逻辑 Turn。 */
const DEFAULT_COALESCE_MS = 900;

export interface State {
  readonly sessions: readonly SessionInfo[];
  readonly activeSessionId: string | null;
  readonly sseConnected: boolean;
  readonly llmConfigured: boolean | null;
  readonly messages: readonly ChatMessage[];
  readonly stanceByTurn: Readonly<Record<string, StanceFrame>>;
  readonly latestStance: StanceFrame | null;
  readonly telemetryByTurn: Readonly<Record<string, TurnTelemetry>>;
  readonly mindState: MindState | null;
  readonly workers: readonly ActiveActionRef[];
  readonly events: readonly DomainEvent[];
  readonly capabilities: readonly CapabilityInfo[];
  /** /api/health 的能力健康摘要（最近重载时间 / 重载错误）；后端未返回时为 null。 */
  readonly capabilitySummary: CapabilitiesStatusSummary | null;
  readonly reloadingCapabilities: boolean;
  readonly capabilityReloadError: string | null;
  /** 发消息时使用的聚合窗（ms）：0 = 每条消息独立成 Turn；900 = 相邻消息合并。 */
  readonly coalesceMs: number;
  /** 本会话观察到的 Spark 产物地址（sparkId → artifactUrl），供消息气泡回查。 */
  readonly sparkArtifactUrls: Readonly<Record<string, string>>;
  readonly sending: boolean;
  readonly sendError: string | null;
  /** 按到达顺序保留的 turn.error，供气泡回查本轮失败原因。 */
  readonly turnErrors: readonly TurnError[];
  /** 最近一次 turn.error；输入框上方的横幅据此显示。 */
  readonly turnError: TurnError | null;
}

const initialState: State = {
  sessions: [],
  activeSessionId: null,
  sseConnected: false,
  llmConfigured: null,
  messages: [],
  stanceByTurn: {},
  latestStance: null,
  telemetryByTurn: {},
  mindState: null,
  workers: [],
  events: [],
  capabilities: [],
  capabilitySummary: null,
  reloadingCapabilities: false,
  capabilityReloadError: null,
  coalesceMs: DEFAULT_COALESCE_MS,
  sparkArtifactUrls: {},
  sending: false,
  sendError: null,
  turnErrors: [],
  turnError: null,
};

const MAX_EVENTS = 300;
const MAX_TURN_ERRORS = 50;

type Action =
  | { type: "health"; llmConfigured: boolean; capabilitySummary: CapabilitiesStatusSummary | null }
  | { type: "sessions"; sessions: readonly SessionInfo[] }
  | { type: "session.added"; session: SessionInfo }
  | {
      type: "activated";
      sessionId: string;
      mindState: MindState;
      events: readonly DomainEvent[];
      workers: readonly ActiveActionRef[];
    }
  | { type: "sse"; connected: boolean }
  | {
      type: "resynced";
      sessionId: string;
      mindState: MindState;
      events: readonly DomainEvent[];
      workers: readonly ActiveActionRef[];
    }
  | { type: "server-event"; event: ServerEvent }
  | { type: "send.start"; text: string }
  | { type: "send.settled" }
  | { type: "send.error"; message: string }
  | { type: "coalesce"; coalesceMs: number }
  | { type: "capabilities"; capabilities: readonly CapabilityInfo[] }
  | { type: "capabilities.reload.start" }
  | { type: "capabilities.reload.settled"; error: string | null };

/**
 * 累积观察到的 Spark 产物地址：Spark 被消费后会从 pendingSparks 消失，这里留底，
 * 让消息气泡仍能按 consumedSparkIds 回查到产物。
 */
function collectSparkArtifacts(
  mindState: MindState,
  into: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  let next: Record<string, string> | null = null;
  for (const spark of mindState.pendingSparks) {
    if (spark.artifactUrl === undefined) continue;
    if ((next ?? into)[spark.sparkId] === spark.artifactUrl) continue;
    next ??= { ...into };
    next[spark.sparkId] = spark.artifactUrl;
  }
  return next ?? into;
}

/** 把 BOT_SPOKE 消费掉的 Spark 产物挂到该 Turn 最后一条 Bot 气泡上。 */
function attachArtifacts(
  messages: readonly ChatMessage[],
  turnId: string,
  artifactUrls: readonly string[],
): readonly ChatMessage[] {
  const index = messages.findLastIndex(
    (message) => message.role === "bot" && message.turnId === turnId,
  );
  const current = index === -1 ? undefined : messages[index];
  if (current === undefined || current.artifactUrls?.join("\n") === artifactUrls.join("\n")) {
    return messages;
  }
  const next = [...messages];
  next[index] = {
    ...current,
    artifactUrls,
    ...(artifactUrls[0] === undefined ? {} : { artifactUrl: artifactUrls[0] }),
  };
  return next;
}

/** 从 EventLog 历史重建已完成的消息列表（切换会话 / 刷新页面时用）。 */
function messagesFromEvents(
  events: readonly DomainEvent[],
  sparkArtifactUrls: Readonly<Record<string, string>>,
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (const event of events) {
    if (event.type === "USER_SPOKE") {
      messages.push({
        id: `u:${event.turnId}:${event.seqId ?? messages.length}`,
        role: "user",
        text: event.text,
        streaming: false,
        at: Date.parse(event.timestamp),
        turnId: event.turnId,
      });
    } else if (event.type === "BOT_SPOKE") {
      // 事件自带的 artifactUrls 优先；旧历史事件才回退到 consumedSparkIds 推导。
      const artifactUrls = artifactUrlsForEvent(event, sparkArtifactUrls);
      messages.push({
        id: `b:${event.turnId}:${event.seqId ?? messages.length}`,
        role: "bot",
        text: event.actualSpokenText,
        streaming: false,
        at: Date.parse(event.timestamp),
        turnId: event.turnId,
        wasInterrupted: event.wasInterrupted,
        ...(artifactUrls.length === 0
          ? {}
          : { artifactUrls, ...(artifactUrls[0] === undefined ? {} : { artifactUrl: artifactUrls[0] }) }),
      });
    }
  }
  return messages;
}

/** 重连对齐：EventLog 重建的消息为准，尚未落库的乐观用户消息保留。 */
function mergeMessages(
  fromEvents: readonly ChatMessage[],
  current: readonly ChatMessage[],
): ChatMessage[] {
  const optimistic = current.filter(
    (message) =>
      message.id.startsWith("pending:") &&
      !fromEvents.some((event) => event.role === "user" && event.text === message.text),
  );
  return [...fromEvents, ...optimistic];
}

function upsertStreamingBot(
  messages: readonly ChatMessage[],
  utteranceId: string,
  turnId: string,
  deltaText: string,
): ChatMessage[] {
  const index = messages.findIndex((m) => m.utteranceId === utteranceId);
  if (index === -1) {
    return [
      ...messages,
      {
        id: `live:${utteranceId}`,
        role: "bot",
        text: deltaText,
        streaming: true,
        at: Date.now(),
        turnId,
        utteranceId,
      },
    ];
  }
  const next = [...messages];
  const current = next[index]!;
  next[index] = { ...current, text: current.text + deltaText };
  return next;
}

function settleBot(
  messages: readonly ChatMessage[],
  utteranceId: string,
  turnId: string,
  actualSpokenText: string,
  wasInterrupted: boolean,
): ChatMessage[] {
  const index = messages.findIndex((m) => m.utteranceId === utteranceId);
  if (index === -1) {
    return [
      ...messages,
      {
        id: `live:${utteranceId}`,
        role: "bot",
        text: actualSpokenText,
        streaming: false,
        at: Date.now(),
        turnId,
        utteranceId,
        wasInterrupted,
      },
    ];
  }
  const next = [...messages];
  const existing = next[index]!;
  next[index] = {
    ...existing,
    text: actualSpokenText,
    streaming: false,
    wasInterrupted,
  };
  return next;
}

function reduceServerEvent(state: State, event: ServerEvent): State {
  switch (event.type) {
    case "speech.chunk":
      return {
        ...state,
        messages: upsertStreamingBot(
          state.messages,
          event.utteranceId,
          event.turnId,
          event.deltaText,
        ),
      };
    case "utterance.finish":
    case "utterance.abort":
      return {
        ...state,
        messages: settleBot(
          state.messages,
          event.result.utteranceId,
          event.result.turnId,
          event.result.actualSpokenText,
          event.result.wasInterrupted,
        ),
      };
    case "turn.telemetry":
      return {
        ...state,
        telemetryByTurn: {
          ...state.telemetryByTurn,
          [event.telemetry.turnId]: event.telemetry,
        },
      };
    case "turn.error":
      return {
        ...state,
        turnErrors: [...state.turnErrors, event].slice(-MAX_TURN_ERRORS),
        turnError: event,
      };
    case "stance":
      return {
        ...state,
        stanceByTurn: { ...state.stanceByTurn, [event.stance.turnId]: event.stance },
        latestStance: event.stance,
      };
    case "mindstate":
      return {
        ...state,
        mindState: event.mindState,
        sparkArtifactUrls: collectSparkArtifacts(event.mindState, state.sparkArtifactUrls),
      };
    case "workers":
      return { ...state, workers: event.workers };
    case "event.appended": {
      let messages = state.messages;
      const appended = event.event;
      if (appended.type === "BOT_SPOKE") {
        const artifactUrls = artifactUrlsForEvent(appended, state.sparkArtifactUrls);
        if (artifactUrls.length > 0) {
          messages = attachArtifacts(messages, appended.turnId, artifactUrls);
        }
      }
      return { ...state, messages, events: [...state.events, appended].slice(-MAX_EVENTS) };
    }
    case "snapshot": {
      if (event.sessionId !== state.activeSessionId) return state;
      // 版本栅栏：快照只做幂等对齐；落后于本地 MindState 的快照（重连时与在途事件乱序）直接丢弃。
      const local = state.mindState;
      if (local !== null && event.stateVersion < local.stateVersion) return state;
      return {
        ...state,
        mindState: event.mindState,
        workers: event.workers,
        sparkArtifactUrls: collectSparkArtifacts(event.mindState, state.sparkArtifactUrls),
      };
    }
    case "utterance.begin":
      return state;
    default:
      // 外部 JSON 事件在运行时可能出现未知或缺失的 type，兜底保留原状态避免 useReducer 置为 undefined。
      return state;
  }
}

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "health":
      return {
        ...state,
        llmConfigured: action.llmConfigured,
        capabilitySummary: action.capabilitySummary,
      };
    case "sessions":
      return { ...state, sessions: action.sessions };
    case "session.added":
      return state.sessions.some((s) => s.sessionId === action.session.sessionId)
        ? state
        : { ...state, sessions: [...state.sessions, action.session] };
    case "activated": {
      // 切换会话：Spark 登记表随之清空，只保留新会话 MindState 里可见的产物。
      const sparkArtifactUrls = collectSparkArtifacts(action.mindState, {});
      return {
        ...state,
        activeSessionId: action.sessionId,
        messages: messagesFromEvents(action.events, sparkArtifactUrls),
        mindState: action.mindState,
        events: action.events.slice(-MAX_EVENTS),
        workers: action.workers,
        sparkArtifactUrls,
        latestStance: null,
        sendError: null,
        turnErrors: [],
        turnError: null,
      };
    }
    case "sse":
      return { ...state, sseConnected: action.connected };
    case "resynced": {
      if (action.sessionId !== state.activeSessionId) return state;
      const sparkArtifactUrls = collectSparkArtifacts(action.mindState, state.sparkArtifactUrls);
      return {
        ...state,
        messages: mergeMessages(
          messagesFromEvents(action.events, sparkArtifactUrls),
          state.messages,
        ),
        mindState: action.mindState,
        events: action.events.slice(-MAX_EVENTS),
        workers: action.workers,
        sparkArtifactUrls,
      };
    }
    case "server-event":
      return reduceServerEvent(state, action.event);
    case "send.start":
      return {
        ...state,
        sending: true,
        sendError: null,
        turnError: null,
        messages: [
          ...state.messages,
          {
            id: `pending:${Date.now()}`,
            role: "user",
            text: action.text,
            streaming: false,
            at: Date.now(),
          },
        ],
      };
    case "send.settled":
      return { ...state, sending: false };
    case "send.error":
      return { ...state, sending: false, sendError: action.message };
    case "coalesce":
      return { ...state, coalesceMs: action.coalesceMs };
    case "capabilities":
      return { ...state, capabilities: action.capabilities };
    case "capabilities.reload.start":
      return { ...state, reloadingCapabilities: true, capabilityReloadError: null };
    case "capabilities.reload.settled":
      return { ...state, reloadingCapabilities: false, capabilityReloadError: action.error };
  }
}

export interface Store {
  readonly state: State;
  readonly activate: (sessionId: string) => void;
  readonly createAndActivate: (sessionId?: string) => Promise<void>;
  readonly send: (text: string) => Promise<void>;
  readonly setCoalesceMs: (coalesceMs: number) => void;
  readonly bargeIn: () => Promise<void>;
  readonly abortWorker: (actionId: string) => Promise<void>;
  readonly reloadCapabilities: () => Promise<void>;
}

export const StoreContext = createContext<Store | null>(null);

// 仅开发构建存在：?fixture 以设计稿参考状态渲染界面，用于无 LLM Key 时的视觉校验。
// 生产构建中 import.meta.env.DEV 为 false，整个分支连同动态 import 都会被摇掉。
const FixtureProvider = import.meta.env.DEV
  ? lazy(() => import("./fixture"))
  : null;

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
    const [mindState, eventsResult, workersResult] = await Promise.all([
      api.fetchState(sessionId),
      api.fetchEvents(sessionId),
      api.fetchWorkers(sessionId),
    ]);
    return { mindState, events: eventsResult.events, workers: workersResult.workers };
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
    async (text: string) => {
      const sessionId = state.activeSessionId;
      const trimmed = text.trim();
      if (sessionId === null || trimmed.length === 0) return;
      dispatch({ type: "send.start", text: trimmed });
      try {
        // 渲染一律由 SSE 驱动：202（已进入聚合窗）与 200（同步返回）都只用来结束发送态，
        // POST 响应里的 stance 不再参与渲染（stance 仍会经 SSE event: stance 到达）。
        await api.sendMessage(sessionId, trimmed, state.coalesceMs);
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
        error: result.ok ? null : detail ?? "重载失败",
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
    ],
  );
  return <StoreContext.Provider value={store}>{children}</StoreContext.Provider>;
}

export function useStore(): Store {
  const store = useContext(StoreContext);
  if (store === null) throw new Error("useStore 必须在 StoreProvider 内使用");
  return store;
}
