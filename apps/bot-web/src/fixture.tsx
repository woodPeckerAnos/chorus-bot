import { useEffect, useState, type ReactNode } from "react";
import { StoreContext, type State, type Store } from "./store";
import type {
  BackgroundJobSnapshot,
  CapabilityInfo,
  CharacterCardListResponse,
  ChatMessage,
  DomainEvent,
  ExecutiveLoopStateSnapshot,
  ExtensionsDebugSnapshot,
  FailureNotice,
  MindState,
  PendingInteractionRecord,
  SessionInfo,
  TurnTelemetry,
} from "./types";

/*
 * 设计稿参考状态（dev-only）：内容与设计图 "Gold Rally & Art" 场景一一对应。
 * 仅在开发构建中通过 /?fixture 加载，用于无 LLM Key 时校验视觉还原度；
 * 所有交互均为 no-op，生产构建不会包含本模块。
 */

const SESSION_ID = "Gold Rally & Art";
const TURN_ID = "turn_204";
const UTTERANCE_ID = "web-text:fixture:204:1";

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

const executiveState: ExecutiveLoopStateSnapshot = {
  sessionId: SESSION_ID,
  status: "SLEEP",
  phase: "sleeping",
  phaseLabel: "休眠中",
  epochIndex: 1,
  totalSteps: 6,
  stepsInCurrentWake: 0,
  maxStepsPerWake: 8,
  lastContextTokens: 3_420,
  totalInputTokens: 12_800,
  totalCachedTokens: 11_480,
  totalOutputTokens: 640,
  cacheHitRate: 0.8969,
  activeJobsCount: 1,
  inboxDepth: 0,
  updatedAt: at(10, 24, 16),
};

const fixtureJobs: BackgroundJobSnapshot[] = [
  {
    jobId: "job_01",
    sessionId: SESSION_ID,
    capability: "creative_image_gen",
    commandSummary: 'creative_image_gen:generate_image {"prompt":"golden rocket"}',
    status: "running",
    startedAt: at(10, 24, 15),
    elapsedMs: 2_400,
    timeoutMs: 60_000,
  },
];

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
    id: "u0-quarantined",
    eventId: "evt_200",
    role: "user",
    text: "[Audit specimen] Earlier message blocked by upstream safety policy",
    streaming: false,
    at: Date.parse(at(10, 22, 10)),
    turnId: "turn_203",
    visibility: "quarantined",
    quarantineReason: "INPUT_BLOCKED",
  },
  {
    id: "u1",
    role: "user",
    text: userText,
    streaming: false,
    at: Date.parse(at(10, 24, 15)),
    turnId: TURN_ID,
    inputEnvelope: {
      turnId: TURN_ID,
      sessionId: SESSION_ID,
      idempotencyKey: "fixture-idem-204",
      parts: [
        { type: "text", content: userText },
        {
          type: "media",
          kind: "image",
          assetId: "chart-gold-1d",
          fastSummary: "Spot gold 1D breakout chart",
        },
        {
          type: "thread_log",
          title: "Trading Desk",
          messages: [
            { sender: "Alex", ts: "10:20", text: "Gold just broke resistance on soft CPI." },
            { sender: "Mina", ts: "10:21", text: "Need a quick summary + rocket meme." },
          ],
        },
      ],
      ambient: {
        clientSurface: "bot-web",
        location: { label: "Tokyo Shinjuku", precision: "poi" },
      },
    },
  },
  {
    id: "b1",
    role: "bot",
    text: botText,
    streaming: false,
    at: Date.parse(at(10, 24, 15, 300)),
    turnId: TURN_ID,
    utteranceId: UTTERANCE_ID,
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

const fixturePendingInteractions: PendingInteractionRecord[] = [
  {
    interactionId: "ix_publish_gold_brief",
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    status: "pending",
    payload: {
      interactionId: "ix_publish_gold_brief",
      kind: "confirm",
      title: "Publish Market Brief",
      prompt:
        "Send the synthesized gold market summary and golden rocket sketch to the digest feed?",
      expiresAt: Date.now() + 180_000,
    },
    expiresAt: Date.now() + 180_000,
    createdAt: Date.now() - 5_000,
    updatedAt: Date.now() - 5_000,
  },
];

const fixtureFailureNotice: FailureNotice = {
  code: "INPUT_BLOCKED",
  turnId: "turn_203",
  retryable: false,
  userHint: "上一条输入触发了上游安全策略，已自动隔离不再进入模型上下文。你可以换个说法重试。",
  quarantinedNodeIds: ["evt_200"],
};

const fixtureExtensionsDebug: ExtensionsDebugSnapshot = {
  extensions: [
    {
      extensionId: "ingress-ux",
      buildRef: "ingress-ux@1.0.0",
      lastKnownGoodRef: "ingress-ux@1.0.0",
      bannedBuildRefs: [],
      state: "CLOSED",
      alive: true,
      pid: 41021,
      rssBytes: 42 * 1024 * 1024,
      pendingCount: 0,
      failureCount: 0,
      totalCalls: 18,
      lifetimeCalls: 42,
      lastLatencyMs: 6.4,
      crashCount: 0,
      restartCount: 0,
      failureRate: 0,
      consecutiveFailures: 0,
      consecutiveTimeouts: 0,
      inCanary: false,
      hooks: ["hook.preprocess_input"],
    },
    {
      extensionId: "style-pipeline",
      buildRef: "style-pipeline@2.0.0",
      lastKnownGoodRef: "style-pipeline@2.0.0",
      bannedBuildRefs: [],
      state: "CLOSED",
      alive: true,
      pid: 41022,
      rssBytes: 38 * 1024 * 1024,
      pendingCount: 0,
      failureCount: 1,
      totalCalls: 18,
      lifetimeCalls: 39,
      lastLatencyMs: 4.8,
      crashCount: 1,
      restartCount: 1,
      failureRate: 0.055,
      consecutiveFailures: 0,
      consecutiveTimeouts: 0,
      inCanary: true,
      canaryStartedAt: Date.now() - 45_000,
      hooks: ["hook.decorate_prompt"],
    },
    {
      extensionId: "platform-render",
      buildRef: "platform-render@1.0.0",
      lastKnownGoodRef: "platform-render@1.0.0",
      bannedBuildRefs: ["platform-render@1.1.0-bad"],
      state: "OPEN",
      alive: true,
      pid: 41023,
      rssBytes: 46 * 1024 * 1024,
      pendingCount: 0,
      failureCount: 3,
      totalCalls: 5,
      lifetimeCalls: 27,
      lastLatencyMs: 11.2,
      crashCount: 0,
      restartCount: 0,
      failureRate: 0.6,
      consecutiveFailures: 3,
      consecutiveTimeouts: 0,
      inCanary: false,
      openUntil: Date.now() + 12_000,
      lastError: "hook.render_egress washed non-empty input into empty output",
      hooks: ["hook.render_egress"],
    },
  ],
  cursors: [
    {
      consumerId: "web-ui",
      lastAckedSeq: 204,
      latestSeq: 204,
      unackedCount: 0,
      lagging: false,
      updatedAt: Date.now() - 1_200,
    },
    {
      consumerId: "im-bridge-plain",
      lastAckedSeq: 148,
      latestSeq: 204,
      unackedCount: 56,
      lagging: true,
      updatedAt: Date.now() - 32_000,
    },
  ],
  faultSnapshots: [],
  lastStyleTelemetry: {
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    activeCardId: "builtin:default.v2.json",
    activeCardName: "Chorus",
    activeCardFilename: "default.v2.json",
    matchedLorebookEntries: ["static-anchor", "tokyo-ramen"],
    updatedAt: at(10, 24, 15),
  },
};

const fixtureCharacterCards: CharacterCardListResponse = {
  activeCardId: "builtin:default.v2.json",
  activeCard: {
    id: "builtin:default.v2.json",
    filename: "default.v2.json",
    source: "builtin",
    active: true,
    metadata: {
      name: "Chorus",
      spec: "chara_card_v2",
      specVersion: "2.0",
      sourceFormat: "json",
      description: "Chorus 内置 SillyTavern V2 标准样本卡",
      tags: ["chorus", "default"],
      creator: "chorus-bot",
      hasLorebook: true,
      lorebookEntryCount: 5,
      hasPostHistoryInstructions: true,
    },
  },
  cards: [
    {
      id: "builtin:default.v2.json",
      filename: "default.v2.json",
      source: "builtin",
      active: true,
      metadata: {
        name: "Chorus",
        spec: "chara_card_v2",
        specVersion: "2.0",
        sourceFormat: "json",
        description: "Chorus 内置 SillyTavern V2 标准样本卡",
        tags: ["chorus", "default"],
        creator: "chorus-bot",
        hasLorebook: true,
        lorebookEntryCount: 5,
        hasPostHistoryInstructions: true,
      },
    },
    {
      id: "builtin:default.yaml",
      filename: "default.yaml",
      source: "builtin",
      active: false,
      metadata: {
        name: "Chorus",
        spec: "legacy_yaml",
        specVersion: "1.0",
        sourceFormat: "yaml",
        description: "旧版 YAML 兼容角色卡",
        tags: ["legacy-yaml"],
        creator: "chorus-bot",
        hasLorebook: false,
        lorebookEntryCount: 0,
        hasPostHistoryInstructions: false,
      },
    },
  ],
};

const state: State = {
  sessions,
  activeSessionId: SESSION_ID,
  sseConnected: true,
  llmConfigured: true,
  messages,
  thoughtsByUtterance: {
    [UTTERANCE_ID]: {
      text: "1. Gold rally drivers need live verification via realtime_search.\n2. Dispatch creative_image_gen concurrently for the golden rocket sketch while bridging concisely.",
      streaming: false,
      utteranceId: UTTERANCE_ID,
      turnId: TURN_ID,
    },
  },
  pendingThoughtsByStep: {},
  pendingInteractions: fixturePendingInteractions,
  failureNotices: [fixtureFailureNotice],
  latestFailure: null,
  extensionsDebug: fixtureExtensionsDebug,
  characterCards: fixtureCharacterCards,
  draftPrefill: null,
  executiveState,
  executiveProgress: null,
  jobs: fixtureJobs,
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

export default function FixtureStoreProvider({ children }: { children: ReactNode }) {
  const [fixtureState, setFixtureState] = useState<State>(state);
  useEffect(() => {
    document.title = "chorus-bot · Fixture preview (design reference state)";
  }, []);
  const store: Store = {
    state: fixtureState,
    activate: noop,
    createAndActivate: noopAsync,
    send: noopAsync,
    setCoalesceMs: noop,
    bargeIn: noopAsync,
    abortWorker: noopAsync,
    reloadCapabilities: noopAsync,
    resolveInteraction: async (interactionId) => {
      setFixtureState((prev) => ({
        ...prev,
        pendingInteractions: prev.pendingInteractions.filter(
          (item) => item.interactionId !== interactionId,
        ),
      }));
    },
    refreshExtensionsDebug: noopAsync,
    refreshCharacterCards: noopAsync,
    activateCharacterCard: async (cardId) => {
      setFixtureState((prev) => {
        const existing = prev.characterCards;
        if (existing === null) return prev;
        const nextCards = existing.cards.map((c) => ({ ...c, active: c.id === cardId }));
        const nextActive = nextCards.find((c) => c.active) ?? null;
        return {
          ...prev,
          characterCards: {
            activeCardId: nextActive?.id ?? cardId,
            activeCard: nextActive,
            cards: nextCards,
          },
        };
      });
      return `Mock 模式已切换至 ${cardId}`;
    },
    uploadCharacterCard: async (file) => `Mock 模式已预览上传：${file.name}`,
    dismissFailure: () => setFixtureState((prev) => ({ ...prev, latestFailure: null })),
    clearDraftPrefill: () => setFixtureState((prev) => ({ ...prev, draftPrefill: null })),
    rephraseLastMessage: () =>
      setFixtureState((prev) => ({
        ...prev,
        latestFailure: null,
        draftPrefill: userText,
      })),
    retryLastMessage: noopAsync,
  };
  return <StoreContext.Provider value={store}>{children}</StoreContext.Provider>;
}
