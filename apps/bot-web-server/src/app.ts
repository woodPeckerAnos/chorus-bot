import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  DefaultCapabilityRegistry,
  DefaultWorkerPool,
  LocalTsExecutor,
  McpClientPool,
  type CapabilityRegistry,
  type SubmitActionInput,
  type WorkerPool,
} from "@chorus-bot/capabilities";
import {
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
import { MemorySidecar } from "@chorus-bot/plugin-memory";
import { DefaultSpeechGate, LlmTalker, type SpeechGate } from "@chorus-bot/speech";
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
import {
  ReloadableModelRouter,
  type LlmStatus,
  type ReloadOutcome,
} from "./reloadable-router.js";
import { TelemetryRecorder } from "./telemetry.js";
import { WebChannelGateway } from "./web-channel.js";

/** 组合根对外暴露的 LLM：可观测状态、可热重载、可释放。 */
export interface WebLlm extends LlmClient {
  status(): LlmStatus;
  reload(): Promise<ReloadOutcome>;
  dispose(): void;
}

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
  /** 统一停定时器、取消 Worker、关 MCP 子进程、关 SQLite 连接。 */
  close(): Promise<void>;
}

const DEFAULT_SESSION_ID = "web-dev";
const PREFETCH_BUDGET_MS = 80;
const DEFAULT_IDLE_TICK_MS = 1_000;
/** 无 SSE 订阅且超过该窗口没有活动的会话不再参与冷场心跳。 */
const ACTIVE_SESSION_WINDOW_MS = 10 * 60 * 1_000;

function logCapabilityHealth(summary: CapabilitiesStatusSummary): void {
  console.log(
    `[mcp] 能力探活：HEALTHY ${summary.healthy} / DEGRADED ${summary.degraded}`
      + ` / DISABLED ${summary.disabled}（共 ${summary.total}）`,
  );
  for (const item of summary.items) {
    const mark = item.state === "HEALTHY" ? "✓" : item.state === "DEGRADED" ? "✗" : "–";
    const tools = item.state === "HEALTHY" ? ` tools: ${item.exposedTools.join(", ")}` : "";
    const missing = item.missingEnvVars.length > 0
      ? ` 缺少环境变量: ${item.missingEnvVars.join(", ")}`
      : "";
    const reason = item.error === undefined ? "" : ` 原因: ${item.error}`;
    // 只打印变量名与脱敏后的原因摘要；密钥值永远不会出现在这里。
    console.log(`  ${mark} ${item.capId} (${item.transportType}) ${item.state}${tools}${missing}${reason}`);
  }
}

/**
 * Web 调试台的组合根。
 *
 * 与 apps/bot-cli 的区别：所有内核协作者都被包了一层只读观测（EventBus 发布 /
 * 遥测打点），并且外部 MCP 走常驻连接池 + fail-soft 探活——缺密钥、超时或
 * 不可达只会把能力标为 DEGRADED，绝不阻断进程启动。
 */
export async function createWebBot(options: WebBotOptions): Promise<WebBot> {
  await mkdir(options.dataDirectory, { recursive: true });
  const config = options.configDirectory;
  const reportError = options.onError
    ?? ((error: unknown) => console.error(formatErrorForConsole(error)));

  // 启动时 fail-fast；运行期 models.yaml 变更后整体替换路由快照（见 ReloadableModelRouter）。
  const modelsPath = resolve(config, "models.yaml");
  const llm: WebLlm = options.llm ?? await ReloadableModelRouter.load(modelsPath, {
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

  const capabilitiesPath = options.capabilitiesPath ?? resolve(config, "capabilities.yaml");
  const registry = new DefaultCapabilityRegistry({
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  const persona = await readFile(resolve(config, "persona.md"), "utf8");

  const database = openChorusDatabase(resolve(options.dataDirectory, "chorus.db"));
  const mcpPool = new McpClientPool({
    diagnostics: (capId, message) => console.error(`[mcp:${capId}] ${message}`),
    onConnectionLost: (capId, reason) => {
      registry.markDegraded(capId, reason);
      console.error(`[mcp:${capId}] 连接中断，能力已降级：${reason}`);
    },
  });

  try {
    await registry.loadManifestFromYaml(capabilitiesPath);
    registry.registerExecutor("mcp_stdio", mcpPool);
    registry.registerExecutor("mcp_streamable_http", mcpPool);
    registry.registerExecutor("mcp_sse", mcpPool);
    registry.registerExecutor("local_ts", new LocalTsExecutor());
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

    const ingress = new WebIngress({
      ...(options.defaultCoalesceMs === undefined
        ? {}
        : { defaultCoalesceMs: options.defaultCoalesceMs }),
      dispatch: (input) => kernel.handleUserInput(input),
      onDispatchError: (error, context) => {
        publishTurnError({ ...context, stage: "ingress", error });
      },
    });

    // 活跃会话的冷场心跳：驱动 SpeechGate 的 IDLE_PUSH / Spark 破冰路径。
    // 只遍历有 SSE 订阅或近期活跃的会话，避免为早已离开的会话反复读状态。
    const runIdleTick = async (): Promise<void> => {
      const now = Date.now();
      for (const session of sessions.list()) {
        const idleMs = now - session.lastActivity;
        if (idleMs > ACTIVE_SESSION_WINDOW_MS && bus.subscriberCount(session.sessionId) === 0) {
          continue;
        }
        const state: MindState = await mindStates.get(session.sessionId);
        await gate.onIdleTick(session.sessionId, idleMs, state);
      }
    };
    const idleIntervalMs = options.idleTickIntervalMs ?? DEFAULT_IDLE_TICK_MS;
    const idleTimer = idleIntervalMs > 0
      ? setInterval(() => {
        void runIdleTick().catch(reportError);
      }, idleIntervalMs)
      : undefined;
    idleTimer?.unref?.();

    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      if (idleTimer !== undefined) clearInterval(idleTimer);
      ingress.dispose();
      // 先取消运行中的 Worker，再停表达层，最后关 MCP 子进程与 SQLite。
      for (const session of sessions.list()) {
        for (const action of workers.listActiveActions(session.sessionId)) {
          await workers.cancel(action.actionId, "bot-web-server 正在关闭");
        }
      }
      await gate.dispose();
      await registry.close();
      llm.dispose();
      memory.dispose();
      database.close();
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
    await registry.close().catch(() => undefined);
    llm.dispose();
    database.close();
    throw error;
  }
}
