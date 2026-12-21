import { artifactUrlsForEvent } from "../lib/artifacts";
import type {
  ActiveActionRef,
  CapabilitiesStatusSummary,
  CapabilityInfo,
  ChatMessage,
  DomainEvent,
  ExtensionsDebugSnapshot,
  FailureNotice,
  MindState,
  PendingInteractionRecord,
  ServerEvent,
  SessionInfo,
  StanceFrame,
  TurnError,
  TurnTelemetry,
} from "../types";

/** 与服务端默认一致的聚合窗：相邻消息在窗内合并为一个逻辑 Turn。 */
const DEFAULT_COALESCE_MS = 900;

export interface State {
  readonly sessions: readonly SessionInfo[];
  readonly activeSessionId: string | null;
  readonly sseConnected: boolean;
  readonly llmConfigured: boolean | null;
  readonly messages: readonly ChatMessage[];
  /** 热态思维链分轨缓冲（turnId -> 文本与流式态）；不落盘、默认折叠。 */
  readonly thoughtsByTurn: Readonly<
    Record<string, { readonly text: string; readonly streaming: boolean }>
  >;
  /** 挂起中的强交互队列（confirm / select / form），供主舞台顶层/吸顶卡片渲染。 */
  readonly pendingInteractions: readonly PendingInteractionRecord[];
  /** 结构化失败通知（FailureTaxonomy）记录与最近一条待展示提示。 */
  readonly failureNotices: readonly FailureNotice[];
  readonly latestFailure: FailureNotice | null;
  /** /api/debug/extensions 快照（外层子进程熔断态、RSS、失败率与 consumer_cursors）。 */
  readonly extensionsDebug: ExtensionsDebugSnapshot | null;
  /** “换个说法重试”回填草稿提示；Composer 消费后清除。 */
  readonly draftPrefill: string | null;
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

export const initialState: State = {
  sessions: [],
  activeSessionId: null,
  sseConnected: false,
  llmConfigured: null,
  messages: [],
  thoughtsByTurn: {},
  pendingInteractions: [],
  failureNotices: [],
  latestFailure: null,
  extensionsDebug: null,
  draftPrefill: null,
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

export type Action =
  | { type: "health"; llmConfigured: boolean; capabilitySummary: CapabilitiesStatusSummary | null }
  | { type: "sessions"; sessions: readonly SessionInfo[] }
  | { type: "session.added"; session: SessionInfo }
  | {
      type: "activated";
      sessionId: string;
      mindState: MindState;
      events: readonly DomainEvent[];
      workers: readonly ActiveActionRef[];
      pendingInteractions?: readonly PendingInteractionRecord[];
    }
  | { type: "sse"; connected: boolean }
  | {
      type: "resynced";
      sessionId: string;
      mindState: MindState;
      events: readonly DomainEvent[];
      workers: readonly ActiveActionRef[];
      pendingInteractions?: readonly PendingInteractionRecord[];
    }
  | { type: "server-event"; event: ServerEvent }
  | { type: "interaction.dismissed"; interactionId: string }
  | { type: "extensions.debug"; snapshot: ExtensionsDebugSnapshot }
  | { type: "failure.dismiss" }
  | { type: "draft.prefill"; text: string | null }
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
        eventId: event.eventId,
        role: "user",
        text: event.text,
        streaming: false,
        at: Date.parse(event.timestamp),
        turnId: event.turnId,
        ...(event.visibility === undefined ? {} : { visibility: event.visibility }),
        ...(event.quarantineReason === undefined
          ? {}
          : { quarantineReason: event.quarantineReason }),
      });
    } else if (event.type === "BOT_SPOKE") {
      // 事件自带的 artifactUrls 优先；旧历史事件才回退到 consumedSparkIds 推导。
      const artifactUrls = artifactUrlsForEvent(event, sparkArtifactUrls);
      messages.push({
        id: `b:${event.turnId}:${event.seqId ?? messages.length}`,
        eventId: event.eventId,
        role: "bot",
        text: event.actualSpokenText,
        streaming: false,
        at: Date.parse(event.timestamp),
        turnId: event.turnId,
        wasInterrupted: event.wasInterrupted,
        ...(event.visibility === undefined ? {} : { visibility: event.visibility }),
        ...(event.quarantineReason === undefined
          ? {}
          : { quarantineReason: event.quarantineReason }),
        ...(artifactUrls.length === 0
          ? {}
          : {
              artifactUrls,
              ...(artifactUrls[0] === undefined ? {} : { artifactUrl: artifactUrls[0] }),
            }),
      });
    }
  }
  return messages;
}

/** 按 FailureNotice 的 quarantinedNodeIds / turnId 实时标记气泡隔离状态。 */
function applyQuarantineToMessages(
  messages: readonly ChatMessage[],
  failure: FailureNotice,
): readonly ChatMessage[] {
  const nodeIds = new Set(failure.quarantinedNodeIds ?? []);
  if (nodeIds.size === 0 && failure.code !== "INPUT_BLOCKED" && failure.code !== "OUTPUT_BLOCKED") {
    return messages;
  }
  return messages.map((msg) => {
    const matchedById = msg.eventId !== undefined && nodeIds.has(msg.eventId);
    const matchedByTurn =
      msg.turnId === failure.turnId &&
      ((failure.code === "INPUT_BLOCKED" && msg.role === "user") ||
        (failure.code === "OUTPUT_BLOCKED" && msg.role === "bot"));
    if (!matchedById && !matchedByTurn) return msg;
    return { ...msg, visibility: "quarantined", quarantineReason: failure.code };
  });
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
    case "thought.delta": {
      const prev = state.thoughtsByTurn[event.turnId];
      return {
        ...state,
        thoughtsByTurn: {
          ...state.thoughtsByTurn,
          [event.turnId]: {
            text: (prev?.text ?? "") + event.deltaText,
            streaming: true,
          },
        },
      };
    }
    case "interaction.requested": {
      const exists = state.pendingInteractions.some(
        (item) => item.interactionId === event.interaction.interactionId,
      );
      return {
        ...state,
        pendingInteractions: exists
          ? state.pendingInteractions
          : [...state.pendingInteractions, event.interaction],
      };
    }
    case "interaction.resolved":
      return {
        ...state,
        pendingInteractions: state.pendingInteractions.filter(
          (item) => item.interactionId !== event.interactionId,
        ),
      };
    case "failure.notice":
      return {
        ...state,
        messages: applyQuarantineToMessages(state.messages, event.failure),
        failureNotices: [...state.failureNotices, event.failure].slice(-MAX_TURN_ERRORS),
        latestFailure: event.failure,
      };
    case "utterance.finish":
    case "utterance.abort": {
      const existingThought = state.thoughtsByTurn[event.result.turnId];
      return {
        ...state,
        messages: settleBot(
          state.messages,
          event.result.utteranceId,
          event.result.turnId,
          event.result.actualSpokenText,
          event.result.wasInterrupted,
        ),
        ...(existingThought === undefined
          ? {}
          : {
              thoughtsByTurn: {
                ...state.thoughtsByTurn,
                [event.result.turnId]: { ...existingThought, streaming: false },
              },
            }),
      };
    }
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
      let failureNotices = state.failureNotices;
      let latestFailure = state.latestFailure;
      const appended = event.event;
      if (appended.type === "BOT_SPOKE") {
        const artifactUrls = artifactUrlsForEvent(appended, state.sparkArtifactUrls);
        if (artifactUrls.length > 0) {
          messages = attachArtifacts(messages, appended.turnId, artifactUrls);
        }
      } else if (appended.type === "FAILURE_NOTICE") {
        const notice: FailureNotice = {
          code: appended.code,
          turnId: appended.turnId,
          retryable: appended.retryable,
          userHint: appended.userHint,
          ...(appended.quarantinedNodeIds === undefined
            ? {}
            : { quarantinedNodeIds: appended.quarantinedNodeIds }),
        };
        messages = applyQuarantineToMessages(messages, notice);
        failureNotices = [...failureNotices, notice].slice(-MAX_TURN_ERRORS);
        latestFailure = notice;
      }
      return {
        ...state,
        messages,
        failureNotices,
        latestFailure,
        events: [...state.events, appended].slice(-MAX_EVENTS),
      };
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
        ...(event.pendingInteractions === undefined
          ? {}
          : { pendingInteractions: event.pendingInteractions }),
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

export function reducer(state: State, action: Action): State {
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
      const notices: FailureNotice[] = action.events
        .filter(
          (e): e is Extract<DomainEvent, { type: "FAILURE_NOTICE" }> => e.type === "FAILURE_NOTICE",
        )
        .map((e) => ({
          code: e.code,
          turnId: e.turnId,
          retryable: e.retryable,
          userHint: e.userHint,
          ...(e.quarantinedNodeIds === undefined
            ? {}
            : { quarantinedNodeIds: e.quarantinedNodeIds }),
        }));
      return {
        ...state,
        activeSessionId: action.sessionId,
        messages: messagesFromEvents(action.events, sparkArtifactUrls),
        thoughtsByTurn: {},
        pendingInteractions: action.pendingInteractions ?? [],
        failureNotices: notices.slice(-MAX_TURN_ERRORS),
        latestFailure: null,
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
        ...(action.pendingInteractions === undefined
          ? {}
          : { pendingInteractions: action.pendingInteractions }),
        mindState: action.mindState,
        events: action.events.slice(-MAX_EVENTS),
        workers: action.workers,
        sparkArtifactUrls,
      };
    }
    case "server-event":
      return reduceServerEvent(state, action.event);
    case "interaction.dismissed":
      return {
        ...state,
        pendingInteractions: state.pendingInteractions.filter(
          (item) => item.interactionId !== action.interactionId,
        ),
      };
    case "extensions.debug":
      return { ...state, extensionsDebug: action.snapshot };
    case "failure.dismiss":
      return { ...state, latestFailure: null, turnError: null };
    case "draft.prefill":
      return { ...state, draftPrefill: action.text };
    case "send.start":
      return {
        ...state,
        sending: true,
        sendError: null,
        turnError: null,
        latestFailure: null,
        draftPrefill: null,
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
