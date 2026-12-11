import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  DefaultCapabilityRegistry,
  DefaultWorkerPool,
  LocalTsExecutor,
  McpAdapter,
  type CapabilityRegistry,
  type SubmitActionInput,
  type WorkerPool,
} from "@chorus-bot/capabilities";
import {
  getCurrentTurnTrace,
  type CognitiveSidecar,
  type DomainEvent,
  type MindState,
} from "@chorus-bot/contracts";
import {
  DefaultSilentKernel,
  DefaultSlowOrchestrator,
  DefaultStep0Router,
  type KernelEventSink,
} from "@chorus-bot/kernel";
import { EmotionSidecar } from "@chorus-bot/plugin-emotion";
import { MemorySidecar } from "@chorus-bot/plugin-memory";
import { DefaultSpeechGate, LlmTalker } from "@chorus-bot/speech";
import {
  LocalArtifactStore,
  MemoryStateStore,
  SqliteEventLog,
  type EventLogStore,
  type MindStateStore,
} from "@chorus-bot/store";
import { EventBus } from "./event-bus.js";
import { describeError, formatErrorForConsole } from "./errors.js";
import { ReloadableModelRouter } from "./reloadable-router.js";
import { TelemetryRecorder } from "./telemetry.js";
import { WebChannelGateway } from "./web-channel.js";

export interface WebBotOptions {
  readonly configDirectory: string;
  readonly dataDirectory: string;
  readonly onError?: (error: unknown) => void;
  /** 是否监听 config/models.yaml 并热重载路由；默认 true。 */
  readonly watchModels?: boolean;
}

export interface SessionInfo {
  readonly sessionId: string;
  readonly createdAt: string;
  lastActivity: number;
}

/** 内存会话注册表：Web 台只负责列出/切换，历史事件仍由 SQLite EventLog 持久化。 */
export class SessionRegistry {
  readonly #sessions = new Map<string, SessionInfo>();

  public ensure(sessionId: string): SessionInfo {
    let info = this.#sessions.get(sessionId);
    if (info === undefined) {
      info = { sessionId, createdAt: new Date().toISOString(), lastActivity: Date.now() };
      this.#sessions.set(sessionId, info);
    }
    return info;
  }

  public touch(sessionId: string): void {
    this.ensure(sessionId).lastActivity = Date.now();
  }

  public list(): readonly SessionInfo[] {
    return [...this.#sessions.values()];
  }
}

const DEFAULT_SESSION_ID = "web-dev";
const PREFETCH_BUDGET_MS = 80;

/**
 * Web 调试台的组合根。与 apps/bot-cli 的唯一区别是：所有内核协作者都被
 * 包了一层只读观测（EventBus 发布 / 遥测打点），不改任何核心包行为。
 */
export async function createWebBot(options: WebBotOptions) {
  await mkdir(options.dataDirectory, { recursive: true });
  const config = options.configDirectory;
  const reportError = options.onError ?? ((error: unknown) => console.error(formatErrorForConsole(error)));
  const bus = new EventBus();
  const telemetry = new TelemetryRecorder();
  const sessions = new SessionRegistry();
  sessions.ensure(process.env["CHORUS_SESSION_ID"] ?? DEFAULT_SESSION_ID);

  // 启动时 fail-fast；运行期 models.yaml 变更后整体替换路由快照（见 ReloadableModelRouter）。
  const modelsPath = resolve(config, "models.yaml");
  const llm = await ReloadableModelRouter.load(modelsPath, {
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
      reportError(new Error(`LLM 路由热重载失败，继续使用旧路由\n${formatErrorForConsole(error)}`));
    },
  });
  const registry = new DefaultCapabilityRegistry();
  await registry.loadManifestFromYaml(resolve(config, "capabilities.yaml"));
  const mcp = new McpAdapter();
  registry.registerExecutor("mcp_stdio", mcp);
  registry.registerExecutor("mcp_streamable_http", mcp);
  registry.registerExecutor("mcp_sse", mcp);
  registry.registerExecutor("local_ts", new LocalTsExecutor());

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

  const memory = new MemorySidecar({
    databasePath: resolve(options.dataDirectory, "memory.db"),
    llmClient: llm,
    onExtractionError: reportError,
  });
  registry.registerSidecar(timedSidecar(memory));
  registry.registerSidecar(timedSidecar(new EmotionSidecar()));

  /**
   * 表达链路的失败既进终端也进 SSE：Step 0 静默降级与 Talker 抛错原本都只
   * 留在后端日志里，前端只能看到一个空气泡。这里把原因（含量上游响应体）
   * 推给对应会话，让调试台直接显示“本轮为什么没有回复”。
   */
  const publishTurnError = (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly stage: "step0" | "speech";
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
  const innerEventLog = new SqliteEventLog(resolve(options.dataDirectory, "events.db"));
  const eventLog: EventLogStore = {
    append: async (event: DomainEvent) => {
      const seqId = await innerEventLog.append(event);
      bus.publish(event.sessionId, { type: "event.appended", sessionId: event.sessionId, event });
      if (event.type === "WORKER_UPDATE") publishWorkers(event.sessionId);
      return seqId;
    },
    listRecentTurns: (sessionId, limit) => innerEventLog.listRecentTurns(sessionId, limit),
    replay: (sessionId, fromSeqId) => innerEventLog.replay(sessionId, fromSeqId),
  };

  // MindState 包装：任何权威更新（含侧车补丁、Spark 消费）都实时投影到前端。
  const innerMindStates = new MemoryStateStore();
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
    publicBaseUrl: "/artifacts",
  });
  // 预创建产物目录，避免 serveStatic 在首次产出前报 root not found。
  await mkdir(resolve(options.dataDirectory, "artifacts"), { recursive: true });
  const innerWorkers = new DefaultWorkerPool(registry, { artifactStore: artifacts });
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
  });
  const talker = new LlmTalker({
    client: llm,
    cacheableSystemPrefix: await readFile(resolve(config, "persona.md"), "utf8"),
  });

  let gate: DefaultSpeechGate;
  const sink: KernelEventSink = {
    onStanceReady: async (input) => {
      bus.publish(input.sessionId, {
        type: "stance",
        sessionId: input.sessionId,
        stance: input.stance,
      });
      await gate.onStanceFrame(input);
    },
    onMindStateUpdated: (input) => gate.onMindStateUpdated(input),
  };
  const kernel = new DefaultSilentKernel({
    eventLog,
    mindStates,
    registry,
    orchestrator,
    step0: new DefaultStep0Router(llm, {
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
    sink,
    prefetchTimeoutMs: PREFETCH_BUDGET_MS,
    onBackgroundError: reportError,
  });
  gate = new DefaultSpeechGate({
    gateway,
    talker,
    recentTurns: (sessionId) => eventLog.listRecentTurns(sessionId, 3),
    onBotSpoke: (delivery) => {
      sessions.touch(delivery.sessionId);
      return kernel.handleBotSpoke(delivery);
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
  });

  return {
    kernel,
    gate,
    gateway,
    bus,
    sessions,
    llm,
    registry: registry as CapabilityRegistry,
    workers,
    mindStates: innerMindStates,
    eventLog: innerEventLog,
    artifactsDirectory: resolve(options.dataDirectory, "artifacts"),
    dispose: async () => {
      llm.dispose();
      await gate.dispose();
      memory.dispose();
      innerEventLog.close();
    },
  };
}
