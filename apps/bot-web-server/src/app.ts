import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  DefaultCapabilityRegistry,
  DefaultWorkerPool,
  LocalTsExecutor,
  McpClientPool,
  type CapabilityRegistry,
  type CapabilityRegistryOptions,
  type DefaultWorkerPoolOptions,
  type McpClientPoolOptions,
  type SubmitActionInput,
  type WorkerPool,
} from "@chorus-bot/capabilities";
import {
  EffectScope,
  getCurrentTurnTrace,
  type CapabilitiesStatusSummary,
  type CognitiveSidecar,
  type DomainEvent,
  type MindState,
} from "@chorus-bot/contracts";
import {
  DefaultSilentKernel,
  DefaultSlowOrchestrator,
  DefaultStep0Router,
  type KernelEventSink,
  type SilentKernel,
} from "@chorus-bot/kernel";
import type { LlmClient } from "@chorus-bot/llm";
import { EmotionSidecar } from "@chorus-bot/plugin-emotion";
import {
  MEMORY_RECALL_CAP_ID,
  MEMORY_RECALL_HANDLER_KEY,
  MEMORY_RECALL_TOOLS,
  MemoryRecallExecutor,
  MemoryRecallProjector,
  MemorySidecar,
} from "@chorus-bot/plugin-memory";
import {
  DefaultSpeechGate,
  LlmTalker,
  type DefaultSpeechGateOptions,
  type SpeechGate,
} from "@chorus-bot/speech";
import {
  LocalArtifactStore,
  openChorusDatabase,
  SqliteEventLog,
  SqliteMindStateStore,
  SqliteSessionRegistry,
  type ArtifactStore,
  type EventLogStore,
  type MindStateStore,
  type SessionRegistry,
} from "@chorus-bot/store";
import { EventBus } from "./event-bus.js";
import { describeError, formatErrorForConsole } from "./errors.js";
import { WebIngress } from "./ingress.js";
import { ReloadableModelRouter, type LlmStatus, type ReloadOutcome } from "./reloadable-router.js";
import { TelemetryRecorder } from "./telemetry.js";
import { WebChannelGateway } from "./web-channel.js";

/** 组合根对外暴露的 LLM：可观测状态、可热重载、可释放。 */
export interface WebLlm extends LlmClient {
  status(): LlmStatus;
  reload(): Promise<ReloadOutcome>;
  dispose(): void;
}

/**
 * 协作者的可选 parentScope 契约（capabilities / speech 包）。
 *
 * 用交叉类型按结构声明，而不是直接写进对象字面量：对方 dist 尚未重建时
 * typecheck 也不被阻塞；对方的类型与此不一致时会在这里直接报错。
 */
type WithParentScope<T> = T & { readonly parentScope?: EffectScope };

export interface WebBotOptions {
  readonly configDirectory: string;
  readonly dataDirectory: string;
  readonly onError?: (error: unknown) => void;
  /** 是否监听 config/models.yaml 并热重载路由；默认 true。 */
  readonly watchModels?: boolean;
  /** 覆盖能力清单路径；默认 `${configDirectory}/capabilities.yaml`。 */
  readonly capabilitiesPath?: string;
  /** 启动时并发探活外部 MCP；默认 true。 */
  readonly probeCapabilities?: boolean;
  /** idleTick 周期；默认 1000ms，传 0 表示不启动定时器（测试手动驱动 runIdleTick）。 */
  readonly idleTickIntervalMs?: number;
  /** 输入聚合窗默认值；默认 900ms。 */
  readonly defaultCoalesceMs?: number;
  /** 渠道冷场阈值；默认 15000ms。 */
  readonly idlePushThresholdMs?: number;
  /** `${ENV_VAR}` 解析用的环境；默认 process.env。 */
  readonly env?: NodeJS.ProcessEnv;
  /** 注入 LLM（测试用）；未注入时从 config/models.yaml fail-fast 加载。 */
  readonly llm?: WebLlm;
}

export interface WebBot {
  readonly llm: WebLlm;
  readonly sessions: SessionRegistry;
  readonly mindStates: MindStateStore;
  readonly eventLog: EventLogStore;
  readonly workers: WorkerPool;
  readonly kernel: SilentKernel;
  readonly gate: SpeechGate;
  readonly registry: CapabilityRegistry;
  readonly bus: EventBus;
  /** 进程根作用域；停机与诊断（/api/debug/scopes）的唯一入口。 */
  readonly rootScope: EffectScope;
  /** 会话域：输入聚合窗定时器与每条 SSE 长连接都挂在这里。 */
  readonly sessionsScope: EffectScope;

  readonly artifacts: ArtifactStore & {
    read(artifactId: string): Promise<{
      readonly bytes: Uint8Array;
      readonly mimeType: string;
    } | null>;
  };
  readonly ingress: {
    readonly defaultCoalesceMs: number;
    enqueue(params: {
      readonly sessionId: string;
      readonly text: string;
      readonly modality: "text";
      readonly coalesceMs: number;
    }): { readonly messageId: string };
  };
  capabilitiesStatus(): CapabilitiesStatusSummary;
  reloadCapabilities(): Promise<{
    readonly ok: boolean;
    readonly changed?: boolean;
    readonly error?: string;
  }>;
  /** 立即驱动一次冷场心跳（定时器之外的手动入口，测试与运维用）。 */
  runIdleTick(): Promise<void>;
  /** 幂等停机：销毁根作用域，由 LIFO 决定停定时器、取消 Worker、关 MCP、关 SQLite 的顺序。 */
  close(): Promise<void>;
}

const DEFAULT_SESSION_ID = "web-dev";
const PREFETCH_BUDGET_MS = 80;
const DEFAULT_IDLE_TICK_MS = 1_000;
/** 无 SSE 订阅且超过该窗口没有活动的会话不再参与冷场心跳。 */
const ACTIVE_SESSION_WINDOW_MS = 10 * 60 * 1_000;

function logCapabilityHealth(summary: CapabilitiesStatusSummary): void {
  console.log(
    `[mcp] 能力探活：HEALTHY ${summary.healthy} / DEGRADED ${summary.degraded}` +
      ` / DISABLED ${summary.disabled}（共 ${summary.total}）`,
  );
  for (const item of summary.items) {
    const mark = item.state === "HEALTHY" ? "✓" : item.state === "DEGRADED" ? "✗" : "–";
    const tools = item.state === "HEALTHY" ? ` tools: ${item.exposedTools.join(", ")}` : "";
    const missing =
      item.missingEnvVars.length > 0 ? ` 缺少环境变量: ${item.missingEnvVars.join(", ")}` : "";
    const reason = item.error === undefined ? "" : ` 原因: ${item.error}`;
    // 只打印变量名与脱敏后的原因摘要；密钥值永远不会出现在这里。
    console.log(
      `  ${mark} ${item.capId} (${item.transportType}) ${item.state}${tools}${missing}${reason}`,
    );
  }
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
    };

    // MindState 包装：任何权威更新（含侧车补丁、Spark 消费）都实时投影到前端。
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
    const talker = new LlmTalker({ client: llm, cacheableSystemPrefix: persona });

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
    const gateOptions: WithParentScope<DefaultSpeechGateOptions> = {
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
      parentScope: speechScope,
    };
    gate = new DefaultSpeechGate(gateOptions);

    const ingress = new WebIngress({
      ...(options.defaultCoalesceMs === undefined
        ? {}
        : { defaultCoalesceMs: options.defaultCoalesceMs }),
      scope: sessionsScope,
      dispatch: (input) => kernel.handleUserInput(input),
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
