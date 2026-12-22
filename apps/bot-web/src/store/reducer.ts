import { artifactUrlsForEvent } from "../lib/artifacts";
import {
  applyQuarantineToMessages,
  attachArtifacts,
  collectSparkArtifacts,
  mergeMessages,
  messagesFromEvents,
  reconcileAppendedUserSpoke,
} from "./messages";
import type {
  ActiveActionRef,
  BackgroundJobSnapshot,
  CapabilitiesStatusSummary,
  CapabilityInfo,
  CharacterCardListResponse,
  ChatMessage,
  DiscardedUtterance,
  DomainEvent,
  ExecutiveLoopProgressEvent,
  ExecutiveLoopStateSnapshot,
  ExtensionsDebugSnapshot,
  FailureNotice,
  InputEnvelope,
  MindState,
  PendingInteractionRecord,
  ServerEvent,
  SessionInfo,
  ThoughtEntry,
  TurnError,
  TurnTelemetry,
} from "../types";
import { reduceThoughtServerEvent } from "./thought-events";
import { reconcileThoughtSnapshot } from "./thoughts";

/** 与服务端默认一致的聚合窗：相邻消息在窗内合并为一个逻辑 Turn。 */
const DEFAULT_COALESCE_MS = 900;

export interface State {
  readonly sessions: readonly SessionInfo[];
  readonly activeSessionId: string | null;
  readonly sseConnected: boolean;
  readonly llmConfigured: boolean | null;
  readonly messages: readonly ChatMessage[];
  /**
   * 按单条气泡 `utteranceId` 独立索引的思维链映射（彻底消除同 turnId 多气泡合并复显）。
   * 仅当气泡实际收到非空思考流或历史回放携带非空思考记录时存在条目；`--think off` 气泡无条目。
   */
  readonly thoughtsByUtterance: Readonly<Record<string, ThoughtEntry>>;
  /**
   * 思考流早于 `utterance.begin` 启动时的临时关联缓冲（按 `stepId` 索引）。
   * 收到携带同一 `stepId` 的 `utterance.begin` 时原子迁移至 `thoughtsByUtterance[utteranceId]`。
   */
  readonly pendingThoughtsByStep: Readonly<Record<string, ThoughtEntry>>;
  /** 挂起中的强交互队列（confirm / select / form），供主舞台顶层/吸顶卡片渲染。 */
  readonly pendingInteractions: readonly PendingInteractionRecord[];
  /** 结构化失败通知（FailureTaxonomy）记录与最近一条待展示提示。 */
  readonly failureNotices: readonly FailureNotice[];
  readonly latestFailure: FailureNotice | null;
  /** /api/debug/extensions 快照（外层子进程熔断态、RSS、失败率与 consumer_cursors）。 */
  readonly extensionsDebug: ExtensionsDebugSnapshot | null;
  /** 可用 SillyTavern / YAML 角色卡清单与当前激活卡（/api/extensions/cards）。 */
  readonly characterCards: CharacterCardListResponse | null;
  /** “换个说法重试”回填草稿提示；Composer 消费后清除。 */
  readonly draftPrefill: string | null;
  /** 常驻控制面实时状态快照（ACTIVE/SLEEP、Epoch、步数、缓存命中率）。 */
  readonly executiveState: ExecutiveLoopStateSnapshot | null;
  /** 常驻控制面最近一条实时阶段进度（供进行中气泡顶部 500ms 内实时 Loading 展示）。 */
  readonly executiveProgress: ExecutiveLoopProgressEvent | null;
  /** 实时后台任务列表（支持手动 Abort 与状态/耗时追踪）。 */
  readonly jobs: readonly BackgroundJobSnapshot[];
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
  thoughtsByUtterance: {},
  pendingThoughtsByStep: {},
  pendingInteractions: [],
  failureNotices: [],
  latestFailure: null,
  extensionsDebug: null,
  characterCards: null,
  draftPrefill: null,
  executiveState: null,
  executiveProgress: null,
  jobs: [],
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
      thoughtsByUtterance?: Readonly<Record<string, ThoughtEntry>>;
      pendingThoughtsByStep?: Readonly<Record<string, ThoughtEntry>>;
      discardedUtterances?: readonly DiscardedUtterance[];
      workers: readonly ActiveActionRef[];
      jobs?: readonly BackgroundJobSnapshot[];
      executiveState?: ExecutiveLoopStateSnapshot | null;
      pendingInteractions?: readonly PendingInteractionRecord[];
    }
  | { type: "sse"; connected: boolean }
  | {
      type: "resynced";
      sessionId: string;
      mindState: MindState;
      events: readonly DomainEvent[];
      thoughtsByUtterance?: Readonly<Record<string, ThoughtEntry>>;
      pendingThoughtsByStep?: Readonly<Record<string, ThoughtEntry>>;
      discardedUtterances?: readonly DiscardedUtterance[];
      workers: readonly ActiveActionRef[];
      jobs?: readonly BackgroundJobSnapshot[];
      executiveState?: ExecutiveLoopStateSnapshot | null;
      pendingInteractions?: readonly PendingInteractionRecord[];
    }
  | { type: "server-event"; event: ServerEvent }
  | { type: "interaction.dismissed"; interactionId: string }
  | { type: "extensions.debug"; snapshot: ExtensionsDebugSnapshot }
  | { type: "cards.loaded"; payload: CharacterCardListResponse }
  | { type: "failure.dismiss" }
  | { type: "draft.prefill"; text: string | null }
  | { type: "send.start"; text: string; inputEnvelope?: InputEnvelope }
  | { type: "send.settled" }
  | { type: "send.error"; message: string }
  | { type: "coalesce"; coalesceMs: number }
  | { type: "capabilities"; capabilities: readonly CapabilityInfo[] }
  | { type: "capabilities.reload.start" }
  | { type: "capabilities.reload.settled"; error: string | null };

function reduceServerEvent(state: State, event: ServerEvent): State {
  const thoughtState = reduceThoughtServerEvent(state, event);
  if (thoughtState !== null) return thoughtState;
  switch (event.type) {
    case "executive.progress":
      return {
        ...state,
        executiveProgress: event.progress.status === "SLEEP" ? null : event.progress,
      };
    case "executive.state":
      return {
        ...state,
        executiveState: event.state,
        ...(event.state.status === "SLEEP" ? { executiveProgress: null } : {}),
      };
    case "jobs":
      return {
        ...state,
        jobs: event.jobs,
      };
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
      if (appended.type === "USER_SPOKE") {
        messages = reconcileAppendedUserSpoke(messages, appended);
      } else if (appended.type === "BOT_SPOKE") {
        const artifactUrls = artifactUrlsForEvent(appended, state.sparkArtifactUrls);
        if (artifactUrls.length > 0) {
          messages = attachArtifacts(messages, appended.turnId, artifactUrls, appended.utteranceId);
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
      const reconciled = reconcileThoughtSnapshot({
        messages: state.messages,
        local: state,
        ...(event.thoughtsByUtterance === undefined
          ? {}
          : { remoteThoughts: event.thoughtsByUtterance }),
        ...(event.pendingThoughtsByStep === undefined
          ? {}
          : { remotePending: event.pendingThoughtsByStep }),
        discarded: event.discardedUtterances ?? [],
        completedUtteranceIds: new Set(),
      });
      return {
        ...state,
        messages: reconciled.messages,
        thoughtsByUtterance: reconciled.maps.thoughtsByUtterance,
        pendingThoughtsByStep: reconciled.maps.pendingThoughtsByStep,
        mindState: event.mindState,
        workers: event.workers,
        ...(event.jobs === undefined ? {} : { jobs: event.jobs }),
        ...(event.executiveState === undefined ? {} : { executiveState: event.executiveState }),
        ...(event.pendingInteractions === undefined
          ? {}
          : { pendingInteractions: event.pendingInteractions }),
        sparkArtifactUrls: collectSparkArtifacts(event.mindState, state.sparkArtifactUrls),
      };
    }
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
      const reconciled = reconcileThoughtSnapshot({
        messages: messagesFromEvents(action.events, sparkArtifactUrls),
        local: { thoughtsByUtterance: {}, pendingThoughtsByStep: {} },
        ...(action.thoughtsByUtterance === undefined
          ? {}
          : { remoteThoughts: action.thoughtsByUtterance }),
        ...(action.pendingThoughtsByStep === undefined
          ? {}
          : { remotePending: action.pendingThoughtsByStep }),
        discarded: action.discardedUtterances ?? [],
        completedUtteranceIds: new Set(),
      });
      return {
        ...state,
        activeSessionId: action.sessionId,
        messages: reconciled.messages,
        thoughtsByUtterance: reconciled.maps.thoughtsByUtterance,
        pendingThoughtsByStep: reconciled.maps.pendingThoughtsByStep,
        pendingInteractions: action.pendingInteractions ?? [],
        failureNotices: notices.slice(-MAX_TURN_ERRORS),
        latestFailure: null,
        mindState: action.mindState,
        events: action.events.slice(-MAX_EVENTS),
        workers: action.workers,
        jobs: action.jobs ?? [],
        executiveState: action.executiveState ?? null,
        executiveProgress: null,
        sparkArtifactUrls,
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
      const completedUtteranceIds = new Set(
        action.events.flatMap((event) =>
          event.type === "BOT_SPOKE" && event.utteranceId !== undefined ? [event.utteranceId] : [],
        ),
      );
      const reconciled = reconcileThoughtSnapshot({
        messages: mergeMessages(
          messagesFromEvents(action.events, sparkArtifactUrls),
          state.messages,
        ),
        local: state,
        ...(action.thoughtsByUtterance === undefined
          ? {}
          : { remoteThoughts: action.thoughtsByUtterance }),
        ...(action.pendingThoughtsByStep === undefined
          ? {}
          : { remotePending: action.pendingThoughtsByStep }),
        discarded: action.discardedUtterances ?? [],
        completedUtteranceIds,
      });
      return {
        ...state,
        messages: reconciled.messages,
        thoughtsByUtterance: reconciled.maps.thoughtsByUtterance,
        pendingThoughtsByStep: reconciled.maps.pendingThoughtsByStep,
        ...(action.pendingInteractions === undefined
          ? {}
          : { pendingInteractions: action.pendingInteractions }),
        ...(action.jobs === undefined ? {} : { jobs: action.jobs }),
        ...(action.executiveState === undefined ? {} : { executiveState: action.executiveState }),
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
    case "cards.loaded":
      return { ...state, characterCards: action.payload };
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
            ...(action.inputEnvelope === undefined ? {} : { inputEnvelope: action.inputEnvelope }),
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
