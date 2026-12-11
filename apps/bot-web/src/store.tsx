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
import type {
  ActiveActionRef,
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
  sending: false,
  sendError: null,
  turnErrors: [],
  turnError: null,
};

const MAX_EVENTS = 300;
const MAX_TURN_ERRORS = 50;

type Action =
  | { type: "health"; llmConfigured: boolean }
  | { type: "sessions"; sessions: readonly SessionInfo[] }
  | { type: "session.added"; session: SessionInfo }
  | {
      type: "activated";
      sessionId: string;
      messages: readonly ChatMessage[];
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
  | { type: "capabilities"; capabilities: readonly CapabilityInfo[] };

/** 从 EventLog 历史重建已完成的消息列表（切换会话 / 刷新页面时用）。 */
function messagesFromEvents(events: readonly DomainEvent[]): ChatMessage[] {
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
      messages.push({
        id: `b:${event.turnId}:${event.seqId ?? messages.length}`,
        role: "bot",
        text: event.actualSpokenText,
        streaming: false,
        at: Date.parse(event.timestamp),
        turnId: event.turnId,
        wasInterrupted: event.wasInterrupted,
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
      return { ...state, mindState: event.mindState };
    case "workers":
      return { ...state, workers: event.workers };
    case "event.appended":
      return { ...state, events: [...state.events, event.event].slice(-MAX_EVENTS) };
    case "utterance.begin":
      return state;
  }
}

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "health":
      return { ...state, llmConfigured: action.llmConfigured };
    case "sessions":
      return { ...state, sessions: action.sessions };
    case "session.added":
      return state.sessions.some((s) => s.sessionId === action.session.sessionId)
        ? state
        : { ...state, sessions: [...state.sessions, action.session] };
    case "activated":
      return {
        ...state,
        activeSessionId: action.sessionId,
        messages: action.messages,
        mindState: action.mindState,
        events: action.events.slice(-MAX_EVENTS),
        workers: action.workers,
        latestStance: null,
        sendError: null,
        turnErrors: [],
        turnError: null,
      };
    case "sse":
      return { ...state, sseConnected: action.connected };
    case "resynced":
      if (action.sessionId !== state.activeSessionId) return state;
      return {
        ...state,
        messages: mergeMessages(messagesFromEvents(action.events), state.messages),
        mindState: action.mindState,
        events: action.events.slice(-MAX_EVENTS),
        workers: action.workers,
      };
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
    case "capabilities":
      return { ...state, capabilities: action.capabilities };
  }
}

export interface Store {
  readonly state: State;
  readonly activate: (sessionId: string) => void;
  readonly createAndActivate: (sessionId?: string) => Promise<void>;
  readonly send: (text: string) => Promise<void>;
  readonly bargeIn: () => Promise<void>;
  readonly abortWorker: (actionId: string) => Promise<void>;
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
          dispatch({
            type: "activated",
            sessionId,
            messages: messagesFromEvents(snapshot.events),
            mindState: snapshot.mindState,
            events: snapshot.events,
            workers: snapshot.workers,
          });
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
      dispatch({ type: "health", llmConfigured: health.llmConfigured });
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
      if (sessionId === null || text.trim().length === 0) return;
      dispatch({ type: "send.start", text: text.trim() });
      try {
        const { stance } = await api.sendMessage(sessionId, text.trim());
        dispatch({ type: "send.settled" });
        // SSE 会再推一次 stance；reducer 幂等，这里提前到位让顶栏立刻刷新。
        dispatch({ type: "server-event", event: { type: "stance", sessionId, stance } });
      } catch (error: unknown) {
        dispatch({
          type: "send.error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [state.activeSessionId],
  );

  const bargeIn = useCallback(async () => {
    if (state.activeSessionId !== null) await api.bargeIn(state.activeSessionId);
  }, [state.activeSessionId]);

  const abortWorker = useCallback(async (actionId: string) => {
    await api.abortWorker(actionId);
  }, []);

  const store = useMemo<Store>(
    () => ({ state, activate, createAndActivate, send, bargeIn, abortWorker }),
    [state, activate, createAndActivate, send, bargeIn, abortWorker],
  );
  return <StoreContext.Provider value={store}>{children}</StoreContext.Provider>;
}

export function useStore(): Store {
  const store = useContext(StoreContext);
  if (store === null) throw new Error("useStore 必须在 StoreProvider 内使用");
  return store;
}
