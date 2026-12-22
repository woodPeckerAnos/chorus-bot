import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  DefaultCapabilityRegistry,
  DefaultWorkerPool,
  LocalTsExecutor,
  McpClientPool,
  type CapabilityRegistryOptions,
  type DefaultWorkerPoolOptions,
  type McpClientPoolOptions,
  type SubmitActionInput,
  type WorkerPool,
} from "@chorus-bot/capabilities";
import {
  EffectScope,
  getCurrentTurnTrace,
  type ChannelCapabilities,
  type CognitiveSidecar,
  type DomainEvent,
  type InflightActionRef,
  type MindState,
  type Posture,
  type StanceFrame,
  type TurnDecisionObservation,
} from "@chorus-bot/contracts";
import {
  DefaultSilentKernel,
  DefaultSlowOrchestrator,
  DefaultTurnDecisionGate,
  type KernelEventSink,
} from "@chorus-bot/kernel";
import { EmotionSidecar } from "@chorus-bot/plugin-emotion";
import {
  MEMORY_RECALL_CAP_ID,
  MEMORY_RECALL_HANDLER_KEY,
  MEMORY_RECALL_TOOLS,
  MemoryRecallExecutor,
  MemoryRecallProjector,
  MemorySidecar,
} from "@chorus-bot/plugin-memory";
import { DefaultSpeechRunner, type DefaultSpeechGateOptions } from "@chorus-bot/speech";
import {
  LocalArtifactStore,
  openChorusDatabase,
  SqliteEventLog,
  SqliteMindStateStore,
  SqliteSessionRegistry,
  type EventLogStore,
  type MindStateStore,
} from "@chorus-bot/store";
import { logCapabilityHealth, type WebBot, type WebBotOptions, type WebLlm } from "./app-types.js";
import { EventBus } from "./event-bus.js";
import { describeError, formatErrorForConsole } from "./errors.js";
import { createGatewayLiveBridge, createWebGatewayRuntime } from "./gateway-runtime.js";
import { GatewayDecoratedTalker } from "./gateway-talker.js";
import { WebIngress } from "./ingress.js";
import { ReloadableModelRouter } from "./reloadable-router.js";
import { TelemetryRecorder } from "./telemetry.js";
import { WebChannelGateway } from "./web-channel.js";

export type { WebBot, WebBotOptions, WebLlm } from "./app-types.js";

/**
 * 协作者的可选 parentScope 契约（capabilities / speech 包）。
 *
 * 用交叉类型按结构声明，而不是直接写进对象字面量：对方 dist 尚未重建时
 * typecheck 也不被阻塞；对方的类型与此不一致时会在这里直接报错。
 */
type WithParentScope<T> = T & { readonly parentScope?: EffectScope };

const DEFAULT_SESSION_ID = "web-dev";
const PREFETCH_BUDGET_MS = 80;
const DEFAULT_IDLE_TICK_MS = 1_000;
/** 无 SSE 订阅且超过该窗口没有活动的会话不再参与冷场心跳。 */
const ACTIVE_SESSION_WINDOW_MS = 10 * 60 * 1_000;

/**
 * 解析 Talker 是否禁用上游推理流（思维链）：
 * 优先级：显式构造选项 > 环境变量 `CHORUS_DISABLE_REASONING` > 通道能力矩阵 `thinkingChannel`。
 * Web 端声明 `thinkingChannel: "collapsible"` 时默认返回 `false` 以打通实时思维链。
 */
function resolveTalkerDisableReasoning(
  thinkingChannel: ChannelCapabilities["thinkingChannel"],
  explicit: boolean | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  if (explicit !== undefined) return explicit;
  const raw = env["CHORUS_DISABLE_REASONING"]?.trim().toLowerCase();
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "on") {
    return true;
  }
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off") {
    return false;
  }
  return thinkingChannel !== "collapsible";
}

/**
 * 将事件驱动回合决策门（TurnDecisionGate）的实时决策投影为前端可观测的 StanceFrame：
 * - 正在发言且有后台任务/ACK 过渡 -> `BRIDGE`；
 * - 保持静默并等待记忆检索或工具 Worker -> `HOLD`；
 * - 直接回答且无在途工作 -> `DIRECT`（若同回合先前已进入 HOLD/BRIDGE，完结发言时保留该真实姿态）；
 * - 发言结束后无工作且保持静默（SPEECH_FINISHED 收尾）返回 `null`，避免覆盖已展示姿态。
 */
function projectDecisionToStanceFrame(
  observation: TurnDecisionObservation,
  stateVersion: number,
  previousPosture: Posture | undefined,
  resolveEtaTier: (capId: string) => InflightActionRef["etaTier"],
): StanceFrame | null {
  const { decision, meter, turnId } = observation;
  const hasNewWork = decision.work.length > 0;
  const hasActiveWork = hasNewWork || meter.activeWorkers.length > 0;

  if (decision.speech.kind === "SILENT" && !hasActiveWork) {
    return null;
  }

  let posture: Posture;
  if (decision.speech.kind === "ACK" || (decision.speech.kind === "UTTER" && hasActiveWork)) {
    posture = "BRIDGE";
  } else if (decision.speech.kind === "SILENT" && hasActiveWork) {
    posture = "HOLD";
  } else {
    posture = previousPosture ?? "DIRECT";
  }

  const inflightActions: InflightActionRef[] = [
    ...meter.activeWorkers.map((worker) => ({
      actionId: worker.workerId,
      capId: worker.kind === "memory_recall" ? "memory_recall" : worker.querySummary,
      intent: worker.querySummary,
      etaTier: resolveEtaTier(
        worker.kind === "memory_recall" ? "memory_recall" : worker.querySummary,
      ),
    })),
    ...decision.work.map((work, idx) =>
      work.kind === "MEMORY_RECALL"
        ? {
            actionId: `${turnId}:recall:${idx + 1}`,
            capId: "memory_recall",
            intent: work.queries.join(" | "),
            etaTier: resolveEtaTier("memory_recall"),
          }
        : {
            actionId: `${turnId}:spawn:${idx + 1}`,
            capId: work.capability,
            intent:
              typeof work.input["intent"] === "string"
                ? work.input["intent"]
                : JSON.stringify(work.input),
            etaTier: resolveEtaTier(work.capability),
          },
    ),
  ];

  return {
    turnId,
    stateVersion,
    posture,
    holdTimeoutMs: posture === "HOLD" ? 4_500 : 0,
    interruptCurrentSpeech: false,
    inflightActions,
    missingCapabilities: [],
    forbidClaimingIncapacity: posture === "BRIDGE" || decision.speech.kind === "ACK",
    forbidGuessingFacts: true,
    suggestedAngle: decision.rationale,
  };
}

/**
 * Web 调试台的组合根。
 *
 * 与 apps/bot-cli 的区别：所有内核协作者都被包了一层只读观测（EventBus 发布 /
 * 遥测打点），并且外部 MCP 走常驻连接池 + fail-soft 探活——缺密钥、超时或
 * 不可达只会把能力标为 DEGRADED，绝不阻断进程启动。
 *
 * 资源归属交给 EffectScope 树：底层持久化最先登记（停机时最后关闭），业务子域
 * 与后台循环随后派生/登记，停机顺序因此由 LIFO 决定，不再依赖手写的 close 序列。
 */
export async function createWebBot(options: WebBotOptions): Promise<WebBot> {
  await mkdir(options.dataDirectory, { recursive: true });
  const config = options.configDirectory;
  const reportError =
    options.onError ?? ((error: unknown) => console.error(formatErrorForConsole(error)));

  // 单步抛错/超时只记入 DisposeReport 并上报，绝不中断其余释放。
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
    // 启动时 fail-fast；运行期 models.yaml 变更后整体替换路由快照（见 ReloadableModelRouter）。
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
    // llm 早于数据库创建（配置 fail-fast），释放却必须排在两个数据库之后：
    // 先占位登记，保证下面任何一步抛错都不漏掉文件监听，随后按最终顺序重排。
    const releaseLlmEarly = rootScope.onDispose("llm", () => llm.dispose());

    // ② 业务子域：fork 顺序即停机逆序（sessions → speech → plugins → capabilities）。
    // fork 只做记账不触碰资源，可以提前：memory 需要 pluginsScope.signal 中止在途提取。
    const capabilitiesScope = rootScope.fork("capabilities");
    const pluginsScope = rootScope.fork("plugins");
    const speechScope = rootScope.fork("speech");
    const sessionsScope = rootScope.fork("sessions");

    const database = openChorusDatabase(resolve(options.dataDirectory, "chorus.db"));
    // V2 记忆 6 张表直接落在主库 chorus.db，避免跨库连接与孤立文件。
    const memory = new MemorySidecar({
      database: database.raw,
      llmClient: llm,
      onExtractionError: reportError,
      // 停机时中止在途整理与在线 Embedding 请求，drain-commits 绝不傻等网络。
      extractionSignal: pluginsScope.signal,
    });

    // ① 底层持久化资源最先登记：停机时最后关闭，子域与后台循环不会写进已关闭的库。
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

    // 侧车包装：只测 prefetch 实际耗时，记录进 TelemetryRecorder（按 trace 关联 turn）。
    const timedSidecar = (sidecar: CognitiveSidecar): CognitiveSidecar => ({
      sidecarId: sidecar.sidecarId,
      prefetch: async (input) => {
        const trace = getCurrentTurnTrace();
        const start = performance.now();
        try {
          return await sidecar.prefetch(input);
        } finally {
          if (trace !== undefined) {
            telemetry.recordPrefetch(trace, sidecar.sidecarId, performance.now() - start);
          }
        }
      },
      onTurnCommitted: (input) => sidecar.onTurnCommitted(input),
    });

    /**
     * 记忆侧车的 onTurnCommitted 在内核里是 fire-and-forget：它先写 memory.db，
     * 内核随后还会把补丁写回主库。停机必须等这些在途写入落定，否则会撞上已关闭
     * 的连接。追踪一个晚一拍 settle 的影子 Promise，让内核的下游写入也进入等待窗口。
     */
    const inFlightCommits = new Set<Promise<void>>();
    const memorySidecar: CognitiveSidecar & {
      getSessionProjection: MemorySidecar["getSessionProjection"];
    } = {
      ...timedSidecar(memory),
      getSessionProjection: (sessionId) => memory.getSessionProjection(sessionId),
      onTurnCommitted: (input) => {
        const commit = memory.onTurnCommitted(input);
        const settled = commit
          .then(
            () => undefined,
            () => undefined,
          )
          .then(
            () =>
              new Promise<void>((resolve) => {
                setImmediate(resolve);
              }),
          );
        inFlightCommits.add(settled);
        void settled.then(() => {
          inFlightCommits.delete(settled);
        });
        return commit;
      },
    };
    registry.registerSidecar(memorySidecar);
    registry.registerSidecar(timedSidecar(new EmotionSidecar()));
    // 侧车后台写入在 DB 关闭前落定；等待期间新登记的提交也要等到集合为空为止。
    pluginsScope.onDispose("drain-commits", async () => {
      while (inFlightCommits.size > 0) await Promise.all([...inFlightCommits]);
    });

    /**
     * 表达链路的失败既进终端也进 SSE：Step 0 静默降级与 Talker 抛错原本都只
     * 留在后端日志里，前端只能看到一个空气泡。这里把原因（含量上游响应体）
     * 推给对应会话，让调试台直接显示“本轮为什么没有回复”。
     */
    const publishTurnError = (input: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly stage: "ingress" | "step0" | "speech";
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

    const publishWorkers = (sessionId: string): void => {
      bus.publish(sessionId, {
        type: "workers",
        sessionId,
        workers: workers.listActiveActions(sessionId),
      });
    };

    // EventLog 包装：追加成功后向 SSE 扇出；WORKER_UPDATE 附带最新 Worker 列表
    // （WorkerPool 在回调 onUpdate 之前已清理 active，此处读到的是终态后的真实列表）。
    const innerEventLog = new SqliteEventLog(database);
    const eventLog: EventLogStore = {
      append: async (event: DomainEvent) => {
        const seqId = await innerEventLog.append(event);
        bus.publish(event.sessionId, {
          type: "event.appended",
          sessionId: event.sessionId,
          event,
        });
        if (event.type === "WORKER_UPDATE") publishWorkers(event.sessionId);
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

    // MindState 包装：任何权威更新（含侧车补丁、Spark 消费）都实时投影到前端。
    const innerMindStates = new SqliteMindStateStore(database);
    const latestStateVersionBySession = new Map<string, number>();
    const mindStates: MindStateStore = {
      get: async (sessionId) => {
        const current = await innerMindStates.get(sessionId);
        latestStateVersionBySession.set(sessionId, current.stateVersion);
        return current;
      },
      update: async (sessionId, updater, expectedVersion) => {
        const next = await innerMindStates.update(sessionId, updater, expectedVersion);
        latestStateVersionBySession.set(sessionId, next.stateVersion);
        bus.publish(sessionId, { type: "mindstate", sessionId, mindState: next });
        return next;
      },
    };

    const artifacts = new LocalArtifactStore({
      directory: resolve(options.dataDirectory, "artifacts"),
      database,
    });
    // 预创建产物目录，避免首次产出前目录不存在。
    await mkdir(resolve(options.dataDirectory, "artifacts"), { recursive: true });
    const workerPoolOptions: WithParentScope<DefaultWorkerPoolOptions> = {
      artifactStore: artifacts,
      parentScope: capabilitiesScope,
    };
    const innerWorkers = new DefaultWorkerPool(registry, workerPoolOptions);
    const workers: WorkerPool = {
      submit: (input: SubmitActionInput) => {
        sessions.ensure(input.sessionId);
        innerWorkers.submit(input);
        publishWorkers(input.sessionId);
      },
      cancel: async (actionId: string, reason: string) => {
        await innerWorkers.cancel(actionId, reason);
        for (const session of sessions.list()) publishWorkers(session.sessionId);
      },
      isCancelled: (actionId) => innerWorkers.isCancelled(actionId),
      listActiveActions: (sessionId) => innerWorkers.listActiveActions(sessionId),
    };

    const orchestrator = new DefaultSlowOrchestrator(llm, registry, workers);
    const gateway = new WebChannelGateway({
      bus,
      telemetry,
      prefetchBudgetMs: PREFETCH_BUDGET_MS,
      ...(options.idlePushThresholdMs === undefined
        ? {}
        : { idlePushThresholdMs: options.idlePushThresholdMs }),
    });
    const disableReasoning = resolveTalkerDisableReasoning(
      gatewayRuntime.capabilities.thinkingChannel,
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

    // 将真实决策门产出的姿态（DIRECT / BRIDGE / HOLD）实时推送为 `type: "stance"` SSE 事件，
    // 供 Inspector 的 StanceFrame 与 Bot 气泡下方 MicroLabels 展示。
    const postureByTurn = new Map<string, Posture>();
    const resolveEtaTier = (capId: string): InflightActionRef["etaTier"] => {
      try {
        return registry.getSpec(capId).latencyTier;
      } catch {
        return "MEDIUM";
      }
    };
    const handleTurnDecision = (observation: TurnDecisionObservation): void => {
      const key = `${observation.sessionId}\u0000${observation.turnId}`;
      const stateVersion = latestStateVersionBySession.get(observation.sessionId) ?? 0;
      const stance = projectDecisionToStanceFrame(
        observation,
        stateVersion,
        postureByTurn.get(key),
        resolveEtaTier,
      );
      if (stance === null) return;
      if (postureByTurn.size >= 128) {
        const oldest = postureByTurn.keys().next().value;
        if (oldest !== undefined) postureByTurn.delete(oldest);
      }
      postureByTurn.set(key, stance.posture);
      bus.publish(observation.sessionId, {
        type: "stance",
        sessionId: observation.sessionId,
        stance,
      });
    };

    let gate: DefaultSpeechRunner;
    const sink: KernelEventSink = {
      onSpeechDirective: (request) => gate.startDirective(request),
      onSpeechCancel: (sessionId, turnId, reason) =>
        gate.cancelDirective(sessionId, turnId, reason),
      onMindStateUpdated: (input) => gate.onMindStateUpdated(input),
    };
    const kernel = new DefaultSilentKernel({
      eventLog,
      mindStates,
      registry,
      orchestrator,
      egressStream: gatewayRuntime.egressStream,
      decisionGate: new DefaultTurnDecisionGate(llm, {
        onFallback: (error) => {
          const trace = getCurrentTurnTrace();
          if (trace === undefined) {
            reportError(error);
            return;
          }
          publishTurnError({
            sessionId: trace.sessionId,
            turnId: trace.turnId,
            stage: "step0",
            error,
          });
        },
      }),
      onTurnDecision: handleTurnDecision,
      sink,
      parentScope: sessionsScope,
      prefetchTimeoutMs: PREFETCH_BUDGET_MS,
      onBackgroundError: reportError,
    });
    const liveBridge = createGatewayLiveBridge({
      runtime: gatewayRuntime,
      eventLog,
      kernel,
      telemetry,
      touchSession: (sessionId) => sessions.touch(sessionId),
    });

    const gateOptions: WithParentScope<DefaultSpeechGateOptions> = {
      gateway,
      talker,
      recentTurns: liveBridge.compileRecentTurns,
      onBotSpoke: liveBridge.commitBotSpoke,
      onTurnFailure: async (failure) => {
        const quarantinedNodeIds =
          (await kernel.handleTurnFailure?.({
            sessionId: failure.sessionId,
            turnId: failure.turnId,
            code: failure.code,
            retryable: failure.retryable,
            userHint: failure.userHint,
          })) ?? [];
        bus.publish(failure.sessionId, {
          type: "failure.notice",
          sessionId: failure.sessionId,
          failure: {
            code: failure.code,
            turnId: failure.turnId,
            retryable: failure.retryable,
            userHint: failure.userHint,
            ...(quarantinedNodeIds.length === 0
              ? {}
              : { quarantinedNodeIds: [...quarantinedNodeIds] }),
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
    };
    gate = new DefaultSpeechRunner(gateOptions);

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

    // 活跃会话的冷场心跳：驱动 SpeechGate 的 IDLE_PUSH / Spark 破冰路径。
    // 只遍历有 SSE 订阅或近期活跃的会话，避免为早已离开的会话反复读状态。
    // rootScope.signal 是闸栏：停机一旦开始就不再发起新的读库与表达。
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
        const state: MindState = await mindStates.get(session.sessionId);
        if (rootScope.signal.aborted) return;
        await gate.onIdleTick(session.sessionId, idleMs, state);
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
    // ③ 后台驱动循环最后登记：interval 由作用域销毁时自动清除。
    const idleIntervalMs = options.idleTickIntervalMs ?? DEFAULT_IDLE_TICK_MS;
    if (idleIntervalMs > 0) {
      rootScope.setInterval(
        "idle-tick",
        () => void runIdleTick().catch(reportError),
        idleIntervalMs,
      );
    }
    // 登记在 interval 之后 → LIFO 下最先执行：等在途 tick 落定，
    // 避免它们在 SQLite 关闭后继续写入。
    rootScope.onDispose("drain-idle-ticks", async () => {
      while (inFlightTicks.size > 0) await Promise.all([...inFlightTicks]);
    });

    const close = async (): Promise<void> => {
      const report = await rootScope.dispose("shutdown");
      // 单项失败已在 onCleanupError 里逐条上报；这里只留一句摘要便于发现。
      if (report.errors.length > 0) {
        reportError(
          new Error(`[scope:${report.scopeName}] 停机释放有 ${report.errors.length} 项失败或超时`),
        );
      }
    };

    return {
      kernel,
      gate,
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
      listCharacterCards: gatewayRuntime.listCharacterCards,
      activateCharacterCard: gatewayRuntime.activateCharacterCard,
      capabilitiesStatus: () => registry.status(),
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
    // 半成品组合根不能留下常驻连接、文件监听与数据库句柄。
    await rootScope.dispose("bootstrap failed");
    throw error;
  }
}
