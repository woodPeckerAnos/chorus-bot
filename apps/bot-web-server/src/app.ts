/**
 * Web 调试台组合根（`createWebBot`）。
 *
 * 控制面已完全重构为 Freehand 事件化常驻控制面 + 独立 Talker + V2.2b 变体 A 热缓存记忆侧车：
 * 1. `FreehandExecutiveLoop` + `EventInbox` + `EventizedBashRunner`：彻底替代旧 Step 0 + TurnCoordinator；
 * 2. `BackgroundJobRegistry`：600ms 快慢双轨分流、单一清晰看门狗超时预算与 MCP 60s 迟到响应墓碑表；
 * 3. `DecoupledSpeechQueue` + `GatewayDecoratedTalker`：大脑与嘴巴物理分离，温和排队不腰斩正文，
 *    首字前静默回收占位气泡，彻底消除 `No speech delivered` 残骸；
 * 4. `EpochFlipController` + `CacheSafeForkConsolidator`（变体 A）：原子工具调用组翻页与热缓存整理；
 * 5. `EmotionSidecar` 改为覆写式当前情绪槽位写入 `MindState.emotionalState.emotion`，不再刷屏 Memories。
 */
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  DefaultCapabilityRegistry,
  LocalTsExecutor,
  McpClientPool,
  type CapabilityRegistryOptions,
  type McpClientPoolOptions,
  type SubmitActionInput,
  type WorkerPool,
} from "@chorus-bot/capabilities";
import { EffectScope, type DomainEvent, type MindState } from "@chorus-bot/contracts";
import {
  BackgroundJobRegistry,
  EpochFlipController,
  FreehandExecutiveLoop,
  type BackgroundJobSnapshot,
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
import { DecoupledSpeechQueue } from "@chorus-bot/speech";
import {
  LocalArtifactStore,
  openChorusDatabase,
  SqliteEventLog,
  SqliteMindStateStore,
  SqliteSessionRegistry,
  type EventLogStore,
  type MindStateStore,
} from "@chorus-bot/store";
import {
  logCapabilityHealth,
  type EmbeddingStatus,
  type RuntimeHealthSummary,
  type WebBot,
  type WebBotOptions,
  type WebLlm,
} from "./app-types.js";
import { describeError, formatErrorForConsole } from "./errors.js";
import { EventBus } from "./event-bus.js";
import { createGatewayLiveBridge, createWebGatewayRuntime } from "./gateway-runtime.js";
import { GatewayDecoratedTalker } from "./gateway-talker.js";
import { WebIngress } from "./ingress.js";
import { ReloadableModelRouter } from "./reloadable-router.js";
import { TelemetryRecorder } from "./telemetry.js";
import { WebChannelGateway } from "./web-channel.js";

export type { WebBot, WebBotOptions, WebLlm } from "./app-types.js";

type WithParentScope<T> = T & { readonly parentScope?: EffectScope };

const DEFAULT_SESSION_ID = "web-dev";
const PREFETCH_BUDGET_MS = 80;
const DEFAULT_IDLE_TICK_MS = 1_000;
const ACTIVE_SESSION_WINDOW_MS = 10 * 60 * 1_000;

/**
 * 解析独立 Talker 的构造期兜底推理流开关（仅用于未传单次 `think: "off" | "on"` 的兼容调用）：
 * 优先级：显式构造选项 > 环境变量 `CHORUS_DISABLE_REASONING` > 默认关闭（`true`，对应 `--think off`）。
 * 注：主循环经 `chorus speak --think off|on` 下发的单次开关优先级高于此默认值，且严禁影响 ExecutiveLoop。
 */
function resolveTalkerDisableReasoning(
  explicit: boolean | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  if (explicit !== undefined) return explicit;
  const raw = env["CHORUS_DISABLE_REASONING"]?.trim().toLowerCase();
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "on") return true;
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off") return false;
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function createWebBot(options: WebBotOptions): Promise<WebBot> {
  await mkdir(options.dataDirectory, { recursive: true });
  const config = options.configDirectory;
  const reportError =
    options.onError ?? ((error: unknown) => console.error(formatErrorForConsole(error)));

  const rootScope = new EffectScope("app:bot-web", {
    defaultStepTimeoutMs: 3_000,
    onCleanupError: (entry) => {
      reportError(
        new Error(`[scope:${entry.scopeName}/${entry.label}] 释放失败（${entry.reason}）`, {
          cause: entry.error,
        }),
      );
    },
  });

  try {
    const modelsPath = resolve(config, "models.yaml");
    const llm: WebLlm =
      options.llm ??
      (await ReloadableModelRouter.load(modelsPath, {
        watch: options.watchModels ?? true,
        onReloaded: (profiles) => {
          console.log(`[llm] ${modelsPath} 已变更，路由热重载生效：`);
          for (const profile of profiles) {
            console.log(
              `  ${profile.profile} → ${profile.provider}/${profile.model} @ ${profile.baseUrl}（key: ${profile.apiKeyEnv}）`,
            );
          }
        },
        onReloadError: (error) => {
          reportError(
            new Error(`LLM 路由热重载失败，继续使用旧路由\n${formatErrorForConsole(error)}`),
          );
        },
      }));
    const releaseLlmEarly = rootScope.onDispose("llm", () => llm.dispose());

    // 业务子域：fork 顺序的逆序即 LIFO 停机顺序（sessions → speech → plugins → capabilities）。
    const capabilitiesScope = rootScope.fork("capabilities");
    const pluginsScope = rootScope.fork("plugins");
    const speechScope = rootScope.fork("speech");
    const sessionsScope = rootScope.fork("sessions");

    const database = openChorusDatabase(resolve(options.dataDirectory, "chorus.db"));
    const memory = new MemorySidecar({
      database: database.raw,
      llmClient: llm,
      consolidationStrategy: "talker_cache_safe_fork",
      onExtractionError: reportError,
      extractionSignal: pluginsScope.signal,
    });
    const forkConsolidator = new CacheSafeForkConsolidator({
      llmClient: llm,
      canvasManager: memory.canvasManager,
      coldStore: memory.coldStore,
      signal: pluginsScope.signal,
      onExtractionError: reportError,
    });
    const emotionSidecar = new EmotionSidecar();
    const epochController = new EpochFlipController(
      options.epochConfig === undefined ? undefined : { config: options.epochConfig },
    );

    // 底层持久化最先登记（停机时最后关闭）。
    rootScope.onDispose("sqlite-main", () => database.close());
    rootScope.onDispose("sidecar-memory-db", () => memory.dispose());
    releaseLlmEarly();
    rootScope.onDispose("llm", () => llm.dispose());

    const capabilitiesPath = options.capabilitiesPath ?? resolve(config, "capabilities.yaml");
    const registryOptions: WithParentScope<CapabilityRegistryOptions> = {
      ...(options.env === undefined ? {} : { env: options.env }),
      parentScope: capabilitiesScope,
    };
    const registry = new DefaultCapabilityRegistry(registryOptions);
    const persona = await readFile(resolve(config, "persona.md"), "utf8");

    const mcpPoolOptions: WithParentScope<McpClientPoolOptions> = {
      diagnostics: (capId, message) => console.error(`[mcp:${capId}] ${message}`),
      onConnectionLost: (capId, reason) => {
        registry.markDegraded(capId, reason);
        console.error(`[mcp:${capId}] 连接中断，能力已降级：${reason}`);
      },
      parentScope: capabilitiesScope,
    };
    const mcpPool = new McpClientPool(mcpPoolOptions);

    await registry.loadManifestFromYaml(capabilitiesPath);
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
    if (options.probeCapabilities !== false) {
      logCapabilityHealth(await registry.probeAll());
    }

    const bus = new EventBus();
    const telemetry = new TelemetryRecorder();
    const sessions = new SqliteSessionRegistry(database);
    sessions.ensure(process.env["CHORUS_SESSION_ID"] ?? DEFAULT_SESSION_ID);

    const publishTurnError = (input: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly stage: "ingress" | "executive" | "speech";
      readonly error: unknown;
      readonly utteranceId?: string;
    }): void => {
      reportError(input.error);
      const { message, detail } = describeError(input.error);
      bus.publish(input.sessionId, {
        type: "turn.error",
        sessionId: input.sessionId,
        turnId: input.turnId,
        stage: input.stage,
        message,
        ...(detail === undefined ? {} : { detail }),
        ...(input.utteranceId === undefined ? {} : { utteranceId: input.utteranceId }),
      });
    };

    const innerEventLog = new SqliteEventLog(database);
    const eventLog: EventLogStore = {
      append: async (event: DomainEvent) => {
        const seqId = await innerEventLog.append(event);
        bus.publish(event.sessionId, {
          type: "event.appended",
          sessionId: event.sessionId,
          event,
        });
        return seqId;
      },
      listRecentTurns: (sessionId, limit) => innerEventLog.listRecentTurns(sessionId, limit),
      replay: (sessionId, fromSeqId) => innerEventLog.replay(sessionId, fromSeqId),
      quarantineTurn: (params) => innerEventLog.quarantineTurn(params),
    };

    const gatewayRuntime = await createWebGatewayRuntime({
      database,
      eventLog,
      rootScope,
      dataDirectory: options.dataDirectory,
      telemetry,
      ...(options.extensionSpecs === undefined ? {} : { extensionSpecs: options.extensionSpecs }),
      ...(options.builtinCardsDirectory === undefined
        ? {}
        : { builtinCardsDirectory: options.builtinCardsDirectory }),
      onError: reportError,
    });

    const innerMindStates = new SqliteMindStateStore(database);
    const mindStates: MindStateStore = {
      get: (sessionId) => innerMindStates.get(sessionId),
      update: async (sessionId, updater, expectedVersion) => {
        const next = await innerMindStates.update(sessionId, updater, expectedVersion);
        bus.publish(sessionId, { type: "mindstate", sessionId, mindState: next });
        return next;
      },
    };

    const artifacts = new LocalArtifactStore({
      directory: resolve(options.dataDirectory, "artifacts"),
      database,
    });
    await mkdir(resolve(options.dataDirectory, "artifacts"), { recursive: true });

    const publishJobs = (
      sessionId: string,
      snapshotList: readonly BackgroundJobSnapshot[],
    ): void => {
      bus.publish(sessionId, {
        type: "jobs",
        sessionId,
        jobs: snapshotList,
      });
      bus.publish(sessionId, {
        type: "workers",
        sessionId,
        workers: snapshotList
          .filter((job) => job.status === "running")
          .map((job) => ({ actionId: job.jobId, capId: job.capability })),
      });
    };

    // 声明延迟绑定引用：jobs 完成后直接唤醒 executive。
    let executive!: FreehandExecutiveLoop;
    const jobs = new BackgroundJobRegistry({
      registry,
      artifactStore: artifacts,
      parentScope: capabilitiesScope,
      dataDirectory: options.dataDirectory,
      onEvent: (sessionId, event) => {
        sessions.touch(sessionId);
        // 同步写入 WORKER_UPDATE 领域事件供 EventLog 审计面板观测。
        if (
          event.type === "JOB_FINISHED" ||
          event.type === "JOB_FAILED" ||
          event.type === "JOB_TIMEOUT"
        ) {
          void eventLog
            .append({
              type: "WORKER_UPDATE",
              eventId: `job:${event.jobId}:${event.type}`,
              sessionId,
              timestamp: new Date().toISOString(),
              actionId: event.jobId,
              capId: event.capability,
              status: event.type === "JOB_FINISHED" ? "DONE" : "FAILED",
              summary:
                event.type === "JOB_FINISHED"
                  ? event.output.slice(0, 200)
                  : event.type === "JOB_FAILED"
                    ? event.error.slice(0, 200)
                    : `Timed out after ${event.timeoutMs}ms`,
              ...(event.type === "JOB_TIMEOUT" ? { errorCode: "TIMEOUT" } : {}),
            })
            .catch(reportError);
        }
        executive.enqueueEvent(sessionId, event);
      },
      onJobsChanged: publishJobs,
    });

    // 向后兼容 WorkerPool 视图：全部映射到 BackgroundJobRegistry。
    const workers: WorkerPool = {
      submit: (input: SubmitActionInput) => {
        sessions.ensure(input.sessionId);
        void jobs
          .startCapabilityJob({
            sessionId: input.sessionId,
            capability: input.capId,
            toolName: input.toolName,
            args: input.args,
          })
          .catch(reportError);
      },
      cancel: async (actionId: string, reason: string) => {
        await jobs.cancelJob(actionId, reason);
      },
      isCancelled: (actionId: string) => jobs.getJob(actionId)?.status === "cancelled",
      listActiveActions: (sessionId: string) =>
        jobs.listActiveJobs(sessionId).map((job) => ({
          actionId: job.jobId,
          capId: job.capability,
        })),
    };

    const webChannel = new WebChannelGateway({
      bus,
      telemetry,
      prefetchBudgetMs: PREFETCH_BUDGET_MS,
      ...(options.idlePushThresholdMs === undefined
        ? {}
        : { idlePushThresholdMs: options.idlePushThresholdMs }),
    });
    const disableReasoning = resolveTalkerDisableReasoning(
      options.disableReasoning,
      options.env ?? process.env,
    );
    const talker = new GatewayDecoratedTalker({
      client: llm,
      basePersona: persona,
      gateway: gatewayRuntime.gateway,
      capabilities: gatewayRuntime.capabilities,
      getCompiledContext: gatewayRuntime.getCompiledContext,
      getActiveCardId: () => gatewayRuntime.cardManager.activeCardId,
      getActiveCardFilename: () => gatewayRuntime.cardManager.activeCardFilename,
      telemetry,
      disableReasoning,
    });

    const inFlightSidecarCommits = new Set<Promise<void>>();
    pluginsScope.onDispose("drain-sidecar-commits", async () => {
      while (inFlightSidecarCommits.size > 0) {
        await Promise.all([...inFlightSidecarCommits]);
      }
    });

    // 先声明桥接对象，随后在 executive 实例化后完整就位。
    let liveBridge!: ReturnType<typeof createGatewayLiveBridge>;
    // 每个 session+step 独立的 Executive 前置思考 chunk 序号；步进收口即删除，避免长期积累。
    const executiveThoughtChunkIndexes = new Map<string, number>();

    const speechQueue = new DecoupledSpeechQueue({
      gateway: webChannel,
      talker,
      recentTurns: (sessionId) => liveBridge.compileRecentTurns(sessionId),
      onBotSpoke: (delivery) => liveBridge.commitBotSpoke(delivery),
      onDiscardPlaceholder: ({ sessionId, utteranceId, stepId }) => {
        // WebChannelGateway.discardUtterance 已发布单次 utterance.discard 并完成清理；
        // 此处做幂等兜底清理，避免重复发布 SSE 帧同时保证所有回收路径思考缓存均清零。
        webChannel.clearUtteranceThought(sessionId, utteranceId, stepId);
      },
      onTurnFailure: async (failure) => {
        const outcome = await gatewayRuntime.gateway.recordTurnFailure({
          sessionId: failure.sessionId,
          turnId: failure.turnId,
          code: failure.code,
          retryable: failure.retryable,
          userHint: failure.userHint,
        });
        bus.publish(failure.sessionId, {
          type: "failure.notice",
          sessionId: failure.sessionId,
          failure: {
            code: failure.code,
            turnId: failure.turnId,
            retryable: failure.retryable,
            userHint: failure.userHint,
            ...(outcome.quarantinedNodeIds.length === 0
              ? {}
              : { quarantinedNodeIds: [...outcome.quarantinedNodeIds] }),
          },
        });
      },
      onError: (error, context) => {
        if (context?.turnId === undefined) {
          reportError(error);
          return;
        }
        publishTurnError({
          sessionId: context.sessionId,
          turnId: context.turnId,
          stage: "speech",
          error,
          ...(context.utteranceId === undefined ? {} : { utteranceId: context.utteranceId }),
        });
      },
      parentScope: speechScope,
    });

    executive = new FreehandExecutiveLoop({
      llmClient: llm,
      parentScope: sessionsScope,
      epochController,
      jobBridge: jobs,
      config: {
        profile: "slow_planner",
        disableReasoning: options.executiveDisableReasoning ?? false,
        dataDirectory: options.dataDirectory,
      },
      listAvailableCapabilities: () =>
        registry.listRouterCards().map((card) => {
          let tools: readonly string[] = [];
          try {
            tools = registry.getSpec(card.capId).transport.allowedTools;
          } catch {
            tools = [];
          }
          return {
            capId: card.capId,
            domain: card.domain,
            summary: card.summaryForRouter,
            tools,
          };
        }),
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
              annotations: node.annotations.map((ann) => ({
                note: ann.note,
                createdAt: ann.createdAt,
              })),
            })),
          };
        },
        readChapter: async ({ sessionId, chapterIndex }) => {
          const chapters = memory.canvasManager.listChapters(sessionId);
          return chapters.find((ch) => ch.chapterIndex === chapterIndex) ?? null;
        },
        getEpochHeaderContext: async (sessionId) => {
          const projection = memory.getSessionProjection(sessionId);
          const archivedChapters = memory.canvasManager.listChapters(sessionId);
          return {
            priorityDirectives: projection.priorityDirectives,
            ...(projection.workingCanvas === undefined
              ? {}
              : { workingCanvas: projection.workingCanvas }),
            archivedChapters,
          };
        },
      },
      talkerBridge: {
        speak: async (directive, signal) => {
          const mindState = await mindStates.get(directive.sessionId);
          // 同步最新画布、Priority 规则与覆写式情绪槽位（绝不写入 recalledMemories 刷屏）。
          const projection = memory.getSessionProjection(directive.sessionId);
          const currentEmotion = emotionSidecar.getState(directive.sessionId);
          const enrichedMindState: MindState = {
            ...mindState,
            priorityDirectives: projection.priorityDirectives,
            ...(projection.workingCanvas === undefined
              ? {}
              : { workingCanvas: projection.workingCanvas }),
            pragmaticTelemetry: projection.pragmaticTelemetry,
            emotionalState: {
              ...mindState.emotionalState,
              emotion: currentEmotion,
            },
          };
          const result = await speechQueue.speak({
            sessionId: directive.sessionId,
            turnId: directive.turnId,
            directive: {
              intent: directive.intent,
              facts: directive.facts,
              ...(directive.tone === undefined ? {} : { tone: directive.tone }),
              ...(directive.replyTo === undefined ? {} : { replyTo: directive.replyTo }),
              think: directive.think,
            },
            think: directive.think,
            ...(directive.stepId === undefined ? {} : { stepId: directive.stepId }),
            mindState: enrichedMindState,
            ...(directive.artifactUrls === undefined
              ? {}
              : { artifactUrls: directive.artifactUrls }),
            ...(signal === undefined ? {} : { signal }),
          });
          return result;
        },
      },
      interactionBridge: {
        requestInteraction: async (spec) => {
          const ttlMs = spec.ttlMs ?? 120_000;
          const { record } = gatewayRuntime.interactions.requestInteraction({
            sessionId: spec.sessionId,
            turnId: spec.turnId,
            kind: spec.kind,
            title: spec.title,
            prompt: spec.prompt,
            ...(spec.options === undefined ? {} : { options: spec.options }),
            ...(spec.schema === undefined ? {} : { schema: spec.schema }),
            expiresAt: Date.now() + ttlMs,
            onResolved: (resolvedRecord, response) => {
              executive.enqueueEvent(resolvedRecord.sessionId, {
                type: "INTERACTION_RESOLVED",
                interactionId: resolvedRecord.interactionId,
                turnId: resolvedRecord.turnId,
                status: "resolved",
                response,
              });
            },
          });
          bus.publish(spec.sessionId, {
            type: "interaction.requested",
            sessionId: spec.sessionId,
            turnId: spec.turnId,
            interaction: record,
          });
          return { interactionId: record.interactionId };
        },
      },
      onEpochConsolidate: async (input) => {
        const task = (async (): Promise<boolean> => {
          const result = await forkConsolidator.consolidate({
            sessionId: input.sessionId,
            stablePrefix: input.stablePrefix,
            triggerSeq: input.triggerSeq,
            triggerReason: input.triggerReason,
            ...(input.signal === undefined ? {} : { signal: input.signal }),
          });
          if (result.ok) {
            const projection = memory.getSessionProjection(input.sessionId);
            await mindStates.update(input.sessionId, (current) => ({
              ...current,
              priorityDirectives: projection.priorityDirectives,
              ...(projection.workingCanvas === undefined
                ? {}
                : { workingCanvas: projection.workingCanvas }),
              pragmaticTelemetry: projection.pragmaticTelemetry,
            }));
          }
          return result.ok;
        })();
        const tracked = task.then(
          () => undefined,
          () => undefined,
        );
        inFlightSidecarCommits.add(tracked);
        void tracked.finally(() => inFlightSidecarCommits.delete(tracked));
        return await task;
      },
      onTurnCommitted: ({ sessionId, userText, spokenText }) => {
        // 仅以覆写式单槽位更新情绪状态并同步记忆画布投影；绝不往 recalledMemories 追加 `情绪=calm` 快照。
        const commit = (async () => {
          const emotionPatch = await emotionSidecar.onTurnCommitted({
            sessionId,
            userText,
            actualBotSpokenText: spokenText,
          });
          const emotionSlot = isRecord(emotionPatch["emotionalState"])
            ? emotionPatch["emotionalState"]["emotion"]
            : emotionSidecar.getState(sessionId);
          const projection = memory.getSessionProjection(sessionId);
          await mindStates.update(sessionId, (current) => ({
            ...current,
            priorityDirectives: projection.priorityDirectives,
            ...(projection.workingCanvas === undefined
              ? {}
              : { workingCanvas: projection.workingCanvas }),
            pragmaticTelemetry: projection.pragmaticTelemetry,
            emotionalState: {
              ...current.emotionalState,
              emotion: emotionSlot,
            },
          }));
        })();
        const tracked = commit.then(
          () => undefined,
          () => undefined,
        );
        inFlightSidecarCommits.add(tracked);
        void tracked.finally(() => inFlightSidecarCommits.delete(tracked));
        return commit;
      },
      onThoughtDelta: ({ sessionId, turnId, stepId, attemptId, deltaText }) => {
        if (stepId === undefined || deltaText.length === 0) return;
        const effectiveTurnId = turnId ?? stepId;
        const key = `${sessionId}\u0000${stepId}\u0000${attemptId ?? "legacy"}`;
        const chunkIndex = executiveThoughtChunkIndexes.get(key) ?? 0;
        executiveThoughtChunkIndexes.set(key, chunkIndex + 1);
        // 主循环思考先按 stepId 暂存；若该步随后 chorus speak，则 beginUtterance 原子绑定到气泡。
        webChannel.pushPendingThoughtChunk({
          sessionId,
          turnId: effectiveTurnId,
          stepId,
          ...(attemptId === undefined ? {} : { attemptId }),
          deltaText,
          chunkIndex,
        });
      },
      onStepCompleted: ({ sessionId, stepId }) => {
        const attemptKeyPrefix = `${sessionId}\u0000${stepId}\u0000`;
        for (const key of executiveThoughtChunkIndexes.keys()) {
          if (key.startsWith(attemptKeyPrefix)) executiveThoughtChunkIndexes.delete(key);
        }
        // 若该步没有发起 speak，pending 仍存在，此时同步发布 discard 清理前端临时占位；
        // 若已绑定 utteranceId，pending 已被消费，这里是无副作用 no-op。
        webChannel.discardPendingThought(sessionId, stepId);
      },
      onProgress: (progress) => {
        bus.publish(progress.sessionId, {
          type: "executive.progress",
          sessionId: progress.sessionId,
          progress,
        });
      },
      onStateChange: (state) => {
        bus.publish(state.sessionId, {
          type: "executive.state",
          sessionId: state.sessionId,
          state,
        });
      },
      onError: (error, context) => {
        if (context.turnId === undefined) {
          reportError(error);
          return;
        }
        publishTurnError({
          sessionId: context.sessionId,
          turnId: context.turnId,
          stage: "executive",
          error,
        });
      },
    });

    liveBridge = createGatewayLiveBridge({
      runtime: gatewayRuntime,
      eventLog,
      executive,
      onUserFollowUp: async (sessionId) => {
        await speechQueue.notifyUserFollowUp(sessionId);
      },
      telemetry,
      touchSession: (sessionId) => sessions.touch(sessionId),
    });

    const ingress = new WebIngress({
      ...(options.defaultCoalesceMs === undefined
        ? {}
        : { defaultCoalesceMs: options.defaultCoalesceMs }),
      scope: sessionsScope,
      dispatch: (input) =>
        liveBridge.submitGatewayTurn({
          sessionId: input.sessionId,
          turnId: input.turnId,
          userText: input.userText,
          ...(input.envelope === undefined ? {} : { envelope: input.envelope }),
        }),
      onDispatchError: (error, context) => {
        publishTurnError({ ...context, stage: "ingress", error });
      },
    });

    // 活跃会话冷场心跳：若有待推送的 IDLE_PUSH Spark 且冷场超过阈值，投递 SCHEDULED_TICK 唤醒主循环。
    const pushedIdleSparks = new Set<string>();
    const idleThresholdMs = options.idlePushThresholdMs ?? 15_000;
    const inFlightTicks = new Set<Promise<void>>();
    const runIdleTickOnce = async (): Promise<void> => {
      if (rootScope.signal.aborted) return;
      const now = Date.now();
      for (const session of sessions.list()) {
        if (rootScope.signal.aborted) return;
        const idleMs = now - session.lastActivity;
        if (idleMs > ACTIVE_SESSION_WINDOW_MS && bus.subscriberCount(session.sessionId) === 0) {
          continue;
        }
        if (idleMs < idleThresholdMs) continue;
        const state: MindState = await mindStates.get(session.sessionId);
        if (rootScope.signal.aborted) return;
        const pendingIdleSpark = state.pendingSparks.find(
          (spark) => spark.urgency === "IDLE_PUSH" && !pushedIdleSparks.has(spark.sparkId),
        );
        if (pendingIdleSpark !== undefined) {
          pushedIdleSparks.add(pendingIdleSpark.sparkId);
          executive.enqueueEvent(session.sessionId, {
            type: "SCHEDULED_TICK",
            triggerId: `idle:${pendingIdleSpark.sparkId}`,
            source: pendingIdleSpark.capId,
            payload: {
              sparkId: pendingIdleSpark.sparkId,
              summary: pendingIdleSpark.summary,
              ...(pendingIdleSpark.artifactUrl === undefined
                ? {}
                : { artifactUrl: pendingIdleSpark.artifactUrl }),
            },
          });
        }
      }
    };
    const runIdleTick = async (): Promise<void> => {
      const running = runIdleTickOnce();
      inFlightTicks.add(running);
      try {
        await running;
      } finally {
        inFlightTicks.delete(running);
      }
    };
    const idleIntervalMs = options.idleTickIntervalMs ?? DEFAULT_IDLE_TICK_MS;
    if (idleIntervalMs > 0) {
      rootScope.setInterval(
        "idle-tick",
        () => void runIdleTick().catch(reportError),
        idleIntervalMs,
      );
    }
    rootScope.onDispose("drain-idle-ticks", async () => {
      while (inFlightTicks.size > 0) await Promise.all([...inFlightTicks]);
    });

    const runtimeHealth = (): RuntimeHealthSummary => {
      const embeddingStatus: EmbeddingStatus =
        llm.isEmbeddingConfigured?.() === true ? "configured" : "literal_fallback";
      const degradedReasons: string[] = [];
      if (embeddingStatus === "literal_fallback") {
        degradedReasons.push("embedding:literal_fallback");
      }
      const capStatus = registry.status();
      for (const item of capStatus.items) {
        if (item.enabled && item.state === "DEGRADED") {
          degradedReasons.push(`capability:${item.capId}:DEGRADED`);
        }
      }
      for (const ext of gatewayRuntime.extensions.snapshots()) {
        if (ext.state === "OPEN" || ext.state === "ROLLBACK") {
          degradedReasons.push(`extension:${ext.extensionId}:${ext.state}`);
        }
      }
      if (llm.status().reloadError !== null) {
        degradedReasons.push("llm:reload_error");
      }
      return {
        embeddingStatus,
        runtimeState: degradedReasons.length === 0 ? "HEALTHY" : "DEGRADED_RUNTIME",
        degradedReasons,
      };
    };

    const close = async (): Promise<void> => {
      const report = await rootScope.dispose("shutdown");
      if (report.errors.length > 0) {
        reportError(
          new Error(`[scope:${report.scopeName}] 停机释放有 ${report.errors.length} 项失败或超时`),
        );
      }
    };

    return {
      executive,
      jobs,
      speechQueue,
      epochController,
      getSessionThoughts: (sessionId) => webChannel.getSessionThoughts(sessionId),
      getPendingThoughts: (sessionId) => webChannel.getPendingThoughts(sessionId),
      getDiscardedUtterances: (sessionId) => webChannel.getDiscardedUtterances(sessionId),
      bus,
      sessions,
      llm,
      registry,
      workers,
      mindStates,
      eventLog,
      artifacts,
      ingress,
      rootScope,
      sessionsScope,
      gateway: gatewayRuntime.gateway,
      egressStream: gatewayRuntime.egressStream,
      interactions: gatewayRuntime.interactions,
      extensions: gatewayRuntime.extensions,
      extensionsDebugSnapshot: gatewayRuntime.debugSnapshot,
      submitGatewayTurn: liveBridge.submitGatewayTurn,
      bargeIn: (sessionId, actualSpokenText) => speechQueue.bargeIn(sessionId, actualSpokenText),
      listCharacterCards: gatewayRuntime.listCharacterCards,
      activateCharacterCard: gatewayRuntime.activateCharacterCard,
      capabilitiesStatus: () => registry.status(),
      runtimeHealth,
      reloadCapabilities: async () => {
        const outcome = await registry.reloadFromYaml(capabilitiesPath);
        return outcome.ok
          ? { ok: true, changed: outcome.changed }
          : { ok: false, error: outcome.error };
      },
      runIdleTick,
      close,
    };
  } catch (error) {
    await rootScope.dispose("bootstrap failed");
    throw error;
  }
}
