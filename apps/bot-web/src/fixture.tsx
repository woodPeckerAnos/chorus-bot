import { useEffect, type ReactNode } from "react";
import { StoreContext, type State, type Store } from "./store";
import type {
  CapabilityInfo,
  ChatMessage,
  DomainEvent,
  MindState,
  SessionInfo,
  StanceFrame,
  TurnTelemetry,
} from "./types";

/*
 * 设计稿参考状态（dev-only）：内容与设计图 "Gold Rally & Art" 场景一一对应。
 * 仅在开发构建中通过 /?fixture 加载，用于无 LLM Key 时校验视觉还原度；
 * 所有交互均为 no-op，生产构建不会包含本模块。
 */

const SESSION_ID = "Gold Rally & Art";
const TURN_ID = "turn_204";

/** 以本地时区构造 ISO 时间，保证预览中气泡时间戳显示为 10:24:15 AM。 */
function at(hour: number, minute: number, second: number, ms = 0): string {
  return new Date(2026, 11, 11, hour, minute, second, ms).toISOString();
}

const userText =
  "Gold is soaring today, what's driving it? Also draw a funny image of a golden rocket taking off 🚀";
const botText =
  "Gold is pushing multi-month highs today, largely driven by geopolitical hedging and soft inflation data boosting rate-cut expectations.\n" +
  "While I pull the latest market analysis, I've got a creative worker sketching out that golden rocket idea—think of a gilded Apollo-style rocket strapped to a solid-gold booster with tiny cartoon wings!\n\n" +
  "Let me inspect the live sentiment data...";

const stance: StanceFrame = {
  turnId: TURN_ID,
  stateVersion: 87,
  posture: "BRIDGE",
  holdTimeoutMs: 0,
  interruptCurrentSpeech: false,
  inflightActions: [
    {
      actionId: "act_search_1",
      capId: "realtime_search",
      intent: "gold drivers",
      etaTier: "MEDIUM",
    },
    {
      actionId: "act_image_1",
      capId: "creative_image_gen",
      intent: "golden rocket",
      etaTier: "LONG",
    },
  ],
  missingCapabilities: [],
  forbidClaimingIncapacity: true,
  forbidGuessingFacts: true,
};

const telemetry: TurnTelemetry = {
  sessionId: SESSION_ID,
  turnId: TURN_ID,
  step0Ms: 195,
  prefetchMs: 62,
  prefetchBudgetMs: 80,
  prefetchTimedOut: false,
  holdWaitMs: 0,
  ttftMs: 380,
  talkerDispatchMs: 218,
  step0Attempts: 1,
  step0FallbackUsed: false,
};

const mindState: MindState = {
  sessionId: SESSION_ID,
  stateVersion: 87,
  updatedAt: at(10, 24, 16),
  emotionalState: {},
  recalledMemories: [
    "🪙 User holds gold position (recalled)",
    "✨ Prefers whimsical illustrative style",
  ],
  verifiedFacts: [],
  pendingSparks: [
    {
      sparkId: "spark_rocket_1",
      capId: "creative_image_gen",
      summary: "Golden rocket sketch (Creative MCP, 78%)",
      urgency: "OPPORTUNISTIC",
      createdAt: at(10, 24, 16),
    },
  ],
  passthroughSlots: {},
};

const events: DomainEvent[] = [
  {
    type: "USER_SPOKE",
    seqId: 201,
    eventId: "evt_201",
    sessionId: SESSION_ID,
    timestamp: at(10, 24, 15),
    turnId: TURN_ID,
    text: userText,
    modality: "text",
  },
  {
    type: "STANCE_ISSUED",
    seqId: 202,
    eventId: "evt_202",
    sessionId: SESSION_ID,
    timestamp: at(10, 24, 15),
    turnId: TURN_ID,
    posture: "BRIDGE",
    interruptCurrentSpeech: false,
    spawnedActionIds: ["act_search_1", "act_image_1"],
    cancelledActionIds: [],
  },
  {
    type: "WORKER_UPDATE",
    seqId: 203,
    eventId: "evt_203",
    sessionId: SESSION_ID,
    timestamp: at(10, 24, 16, 100),
    actionId: "act_search_1",
    capId: "realtime_search",
    status: "DONE",
    summary: "Gold at multi-month high on geopolitical hedging",
  },
  {
    type: "WORKER_UPDATE",
    seqId: 204,
    eventId: "evt_204",
    sessionId: SESSION_ID,
    timestamp: at(10, 24, 16),
    actionId: "act_image_1",
    capId: "creative_image_gen",
    status: "STEP_CLUE",
    summary: "Sketching booster stage",
  },
];

const messages: ChatMessage[] = [
  {
    id: "u1",
    role: "user",
    text: userText,
    streaming: false,
    at: Date.parse(at(10, 24, 15)),
    turnId: TURN_ID,
  },
  {
    id: "b1",
    role: "bot",
    text: botText,
    streaming: false,
    at: Date.parse(at(10, 24, 15, 300)),
    turnId: TURN_ID,
  },
];

const sessions: SessionInfo[] = [
  {
    sessionId: SESSION_ID,
    createdAt: at(10, 0, 0),
    lastActivity: Date.parse(at(10, 24, 15)),
    updatedAt: at(10, 24, 15),
  },
  {
    sessionId: "Memory Recall",
    createdAt: at(9, 30, 0),
    lastActivity: Date.parse(at(9, 50, 0)),
    updatedAt: at(9, 50, 0),
  },
  {
    sessionId: "Barge-in Test",
    createdAt: at(9, 0, 0),
    lastActivity: Date.parse(at(9, 20, 0)),
    updatedAt: at(9, 20, 0),
  },
];

const capabilities: CapabilityInfo[] = [
  {
    capId: "realtime_search",
    domain: "信息检索",
    summaryForRouter: "查询实时新闻、金价行情、天气及最新外部客观事实",
    latencyTier: "MEDIUM",
    defaultPosture: "BRIDGE",
    transportType: "mcp_streamable_http",
    cancellable: true,
    timeoutMs: 10_000,
    state: "HEALTHY",
    enabled: true,
    requiredEnvVars: ["CHORUS_SEARCH_API_KEY"],
    missingEnvVars: [],
    exposedTools: ["search_news", "search_quotes"],
    latencyMs: 182,
    lastCheckedAt: at(10, 24, 16),
  },
  {
    capId: "image_studio",
    domain: "图像创作",
    summaryForRouter: "根据对话氛围绘制插画、封面图或二次改图",
    latencyTier: "LONG",
    defaultPosture: "BRIDGE",
    transportType: "mcp_stdio",
    cancellable: true,
    timeoutMs: 45_000,
    state: "HEALTHY",
    enabled: true,
    requiredEnvVars: [],
    missingEnvVars: [],
    exposedTools: ["draw_image"],
    latencyMs: 640,
    lastCheckedAt: at(10, 24, 16),
  },
];

const state: State = {
  sessions,
  activeSessionId: SESSION_ID,
  sseConnected: true,
  llmConfigured: true,
  messages,
  stanceByTurn: { [TURN_ID]: stance },
  latestStance: stance,
  telemetryByTurn: { [TURN_ID]: telemetry },
  mindState,
  workers: [{ actionId: "act_image_1", capId: "creative_image_gen" }],
  events,
  capabilities,
  capabilitySummary: { total: 2, healthy: 2, degraded: 0, disabled: 0, items: capabilities },
  reloadingCapabilities: false,
  capabilityReloadError: null,
  coalesceMs: 900,
  sparkArtifactUrls: {},
  sending: false,
  sendError: null,
  turnErrors: [],
  turnError: null,
};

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
};

export default function FixtureStoreProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    document.title = "chorus-bot · Fixture preview (design reference state)";
  }, []);
  return <StoreContext.Provider value={store}>{children}</StoreContext.Provider>;
}
