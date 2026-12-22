/**
 * CLI 组合根（`createCliBot`）：使用 Freehand 事件化主循环 + 后台双轨任务 + 独立 Talker 队列。
 */
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  DefaultCapabilityRegistry,
  LocalTsExecutor,
  McpClientPool,
} from "@chorus-bot/capabilities";
import { EffectScope, type MindState } from "@chorus-bot/contracts";
import {
  BackgroundJobRegistry,
  EpochFlipController,
  FreehandExecutiveLoop,
} from "@chorus-bot/kernel";
import { EmotionSidecar } from "@chorus-bot/plugin-emotion";
import {
  CacheSafeForkConsolidator,
  MEMORY_RECALL_CAP_ID,
  MEMORY_RECALL_HANDLER_KEY,
  MEMORY_RECALL_TOOLS,
  MemoryRecallExecutor,
  MemoryRecallProjector,
  MemorySidecar,
} from "@chorus-bot/plugin-memory";
import { DecoupledSpeechQueue, LlmTalker } from "@chorus-bot/speech";
import {
  LocalArtifactStore,
  openChorusDatabase,
  SqliteEventLog,
  SqliteMindStateStore,
} from "@chorus-bot/store";
import { createModelRouter } from "./model-router.js";
import { TextChannelGateway } from "./text-channel.js";

export interface CliBotOptions {
  readonly configDirectory: string;
  readonly dataDirectory: string;
  readonly write: (text: string) => void;
  readonly onError?: (error: unknown) => void;
}

/** apps 是唯一组合根：双向回调在此连接，核心包仍保持编译期依赖边界。 */
export async function createCliBot(options: CliBotOptions) {
  await mkdir(options.dataDirectory, { recursive: true });
  const rootScope = new EffectScope("app:bot-cli");
  const capabilitiesScope = rootScope.fork("capabilities");
  const pluginsScope = rootScope.fork("plugins");
  const speechScope = rootScope.fork("speech");
  const sessionsScope = rootScope.fork("sessions");
  const config = options.configDirectory;
  const reportError = options.onError ?? ((error: unknown) => console.error(error));
  const llm = await createModelRouter(resolve(config, "models.yaml"));
  const registry = new DefaultCapabilityRegistry({ parentScope: capabilitiesScope });
  await registry.loadManifestFromYaml(resolve(config, "capabilities.yaml"));
  const database = openChorusDatabase(resolve(options.dataDirectory, "chorus.db"));
  rootScope.onDispose("sqlite-main", () => database.close());

  const memory = new MemorySidecar({
    database: database.raw,
    llmClient: llm,
    consolidationStrategy: "talker_cache_safe_fork",
    onExtractionError: reportError,
    extractionSignal: pluginsScope.signal,
  });
  rootScope.onDispose("sidecar-memory", () => memory.dispose());
  const forkConsolidator = new CacheSafeForkConsolidator({
    llmClient: llm,
    canvasManager: memory.canvasManager,
    coldStore: memory.coldStore,
    signal: pluginsScope.signal,
    onExtractionError: reportError,
  });
  const emotionSidecar = new EmotionSidecar();
  const epochController = new EpochFlipController();

  const mcpPool = new McpClientPool({ parentScope: capabilitiesScope });
  registry.registerExecutor("mcp_stdio", mcpPool);
  registry.registerExecutor("mcp_streamable_http", mcpPool);
  registry.registerExecutor("mcp_sse", mcpPool);
  const localExecutor = new LocalTsExecutor();
  const memoryRecallExecutor = new MemoryRecallExecutor({
    coldStore: memory.coldStore,
    onRecalled: (sessionId, payload) => memory.recordExplicitRecall(sessionId, payload),
  });
  localExecutor.register(
    MEMORY_RECALL_HANDLER_KEY,
    (input) => memoryRecallExecutor.runLocalHandler(input),
    MEMORY_RECALL_TOOLS,
  );
  registry.registerExecutor("local_ts", localExecutor);
  registry.registerProjector(MEMORY_RECALL_CAP_ID, new MemoryRecallProjector());

  const eventLog = new SqliteEventLog(database);
  const mindStates = new SqliteMindStateStore(database);
  const artifacts = new LocalArtifactStore({
    directory: resolve(options.dataDirectory, "artifacts"),
    database,
  });
  const gateway = new TextChannelGateway(options.write);
  const talker = new LlmTalker({
    client: llm,
    cacheableSystemPrefix: await readFile(resolve(config, "persona.md"), "utf8"),
  });

  let executive!: FreehandExecutiveLoop;
  const jobs = new BackgroundJobRegistry({
    registry,
    artifactStore: artifacts,
    parentScope: capabilitiesScope,
    dataDirectory: options.dataDirectory,
    onEvent: (sessionId, event) => executive.enqueueEvent(sessionId, event),
  });

  const speechQueue = new DecoupledSpeechQueue({
    gateway,
    talker,
    recentTurns: (sessionId) => eventLog.listRecentTurns(sessionId, 12),
    onBotSpoke: async (delivery) => {
      if (delivery.actualSpokenText.trim().length === 0) return;
      await eventLog.append({
        type: "BOT_SPOKE",
        eventId: `bot:${delivery.turnId}:${Date.now()}`,
        sessionId: delivery.sessionId,
        timestamp: new Date().toISOString(),
        turnId: delivery.turnId,
        ...(delivery.utteranceId === undefined ? {} : { utteranceId: delivery.utteranceId }),
        actualSpokenText: delivery.actualSpokenText,
        wasInterrupted: delivery.wasInterrupted,
        consumedSparkIds: delivery.consumedSparkIds,
        speechKind: delivery.speechKind ?? "utter",
      });
    },
    onError: reportError,
    parentScope: speechScope,
  });

  executive = new FreehandExecutiveLoop({
    llmClient: llm,
    parentScope: sessionsScope,
    epochController,
    jobBridge: jobs,
    config: { dataDirectory: options.dataDirectory },
    memoryBridge: {
      search: async ({ sessionId, query, topK, signal }) => {
        const payload = await memory.coldStore.recall({
          sessionId,
          query,
          ...(topK === undefined ? {} : { topK }),
          ...(signal === undefined ? {} : { signal }),
        });
        memory.recordExplicitRecall(sessionId, payload);
        return {
          mode: payload.mode,
          nodes: payload.nodes.map((node) => ({
            nodeId: node.nodeId,
            content: node.content,
            evidenceQuote: node.evidenceQuote,
            ...(node.eventTime === undefined ? {} : { eventTime: node.eventTime }),
            createdAt: node.createdAt,
          })),
        };
      },
      readChapter: async ({ sessionId, chapterIndex }) =>
        memory.canvasManager.listChapters(sessionId).find((c) => c.chapterIndex === chapterIndex) ??
        null,
      getEpochHeaderContext: async (sessionId) => ({
        ...memory.getSessionProjection(sessionId),
        archivedChapters: memory.canvasManager.listChapters(sessionId),
      }),
    },
    talkerBridge: {
      speak: async (directive, signal) => {
        const current = await mindStates.get(directive.sessionId);
        const enriched: MindState = {
          ...current,
          emotionalState: {
            ...current.emotionalState,
            emotion: emotionSidecar.getState(directive.sessionId),
          },
        };
        return await speechQueue.speak({
          sessionId: directive.sessionId,
          turnId: directive.turnId,
          directive,
          think: directive.think,
          ...(directive.stepId === undefined ? {} : { stepId: directive.stepId }),
          mindState: enriched,
          ...(signal === undefined ? {} : { signal }),
        });
      },
    },
    onEpochConsolidate: async (input) => {
      const res = await forkConsolidator.consolidate({
        sessionId: input.sessionId,
        stablePrefix: input.stablePrefix,
        triggerSeq: input.triggerSeq,
        triggerReason: input.triggerReason,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      return res.ok;
    },
    onTurnCommitted: async ({ sessionId, userText, spokenText }) => {
      await emotionSidecar.onTurnCommitted({
        sessionId,
        userText,
        actualBotSpokenText: spokenText,
      });
      await mindStates.update(sessionId, (current) => ({
        ...current,
        emotionalState: {
          ...current.emotionalState,
          emotion: emotionSidecar.getState(sessionId),
        },
      }));
    },
    onError: (error) => reportError(error),
  });

  const submitUserMessage = async (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly userText: string;
    readonly modality: "text" | "voice";
  }) => {
    await eventLog.append({
      type: "USER_SPOKE",
      eventId: `user:${input.turnId}`,
      sessionId: input.sessionId,
      timestamp: new Date().toISOString(),
      turnId: input.turnId,
      text: input.userText,
      modality: input.modality,
    });
    await speechQueue.notifyUserFollowUp(input.sessionId);
    executive.enqueueEvent(input.sessionId, {
      type: "USER_SPOKE",
      turnId: input.turnId,
      text: input.userText,
    });
    return { turnId: input.turnId, status: executive.getSessionState(input.sessionId).status };
  };

  return {
    executive,
    jobs,
    speechQueue,
    gateway,
    mindStates,
    eventLog,
    submitUserMessage,
    dispose: async () => {
      await rootScope.dispose("shutdown");
    },
  };
}
