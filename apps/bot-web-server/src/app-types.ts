/**
 * Web 调试台组合根公共类型契约（`WebBot` / `WebBotOptions` / `HealthRuntimeStatus`）。
 */
import type { CapabilityRegistry, WorkerPool } from "@chorus-bot/capabilities";
import type { CapabilitiesStatusSummary, EffectScope, InputEnvelope } from "@chorus-bot/contracts";
import type {
  BackgroundJobRegistry,
  EgressEventStream,
  EpochFlipConfigInput,
  EpochFlipController,
  ExtensionProcessSpec,
  ExtensionSupervisor,
  FreehandExecutiveLoop,
  InteractionManager,
  Ring0Gateway,
} from "@chorus-bot/kernel";
import type { LlmClient } from "@chorus-bot/llm";
import type { DecoupledSpeechQueue } from "@chorus-bot/speech";
import type {
  ArtifactStore,
  EventLogStore,
  MindStateStore,
  SessionRegistry,
} from "@chorus-bot/store";
import type {
  ActivateCharacterCardInput,
  ActivateCharacterCardOutcome,
  CharacterCardListResponse,
} from "./card-manager.js";
import type { EventBus } from "./event-bus.js";
import type { ExtensionsDebugPayload } from "./gateway-runtime.js";
import type { LlmStatus, ReloadOutcome } from "./reloadable-router.js";
import type { DiscardedUtteranceSnapshot, UtteranceThoughtSnapshot } from "./web-channel.js";

export type { DiscardedUtteranceSnapshot, UtteranceThoughtSnapshot } from "./web-channel.js";

/** 组合根对外暴露的 LLM：可观测状态、可热重载、可释放。 */
export interface WebLlm extends LlmClient {
  status(): LlmStatus;
  reload(): Promise<ReloadOutcome>;
  dispose(): void;
}

export interface GatewayTurnSubmitResult {
  readonly duplicated: boolean;
  readonly turnId: string;
  readonly status?: "ACTIVE" | "SLEEP";
  readonly cachedResponse?: unknown;
  readonly preprocessFallbackUsed?: boolean;
}

export type EmbeddingStatus = "configured" | "literal_fallback";
export type RuntimeHealthState = "HEALTHY" | "DEGRADED_RUNTIME";

export interface RuntimeHealthSummary {
  readonly embeddingStatus: EmbeddingStatus;
  readonly runtimeState: RuntimeHealthState;
  readonly degradedReasons: readonly string[];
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
  /** 可选随 Web 进程托管的 Ring 2/3 外层扩展子进程列表；缺省为空以兼容既有 MCP 计数测试。 */
  readonly extensionSpecs?: readonly ExtensionProcessSpec[];
  /** 可选覆盖内置角色卡目录（默认 `extensions/style-pipeline/cards`）。 */
  readonly builtinCardsDirectory?: string;
  /** 可选覆盖 Talker 推理流开关；缺省按 ChannelCapabilities.thinkingChannel 与 CHORUS_DISABLE_REASONING 决定。 */
  readonly disableReasoning?: boolean;
  /** 可选覆盖主循环推理开关（默认 false 即开启思考，并与变体 A Fork 整理 100% 一致）。 */
  readonly executiveDisableReasoning?: boolean;
  /** 可选 Epoch 翻页物理参数覆盖（便于测试与调优）。 */
  readonly epochConfig?: EpochFlipConfigInput;
}

export interface WebBot {
  readonly llm: WebLlm;
  readonly sessions: SessionRegistry;
  readonly mindStates: MindStateStore;
  readonly eventLog: EventLogStore;
  /** 兼容视图：映射自 `jobs`（运行中后台任务列表与手动 Abort）。 */
  readonly workers: WorkerPool;
  /** Freehand 事件化常驻控制面主循环（取代旧 Step 0 + TurnCoordinator）。 */
  readonly executive: FreehandExecutiveLoop;
  /** 会话级后台任务注册表与 600ms 快慢双轨调度器。 */
  readonly jobs: BackgroundJobRegistry;
  /** 独立 Talker 温和排程队列（零 `No speech delivered` 墓碑）。 */
  readonly speechQueue: DecoupledSpeechQueue;
  /** 前台 Epoch 原子工具组翻页控制器。 */
  readonly epochController: EpochFlipController;
  /** 读取指定会话按 utteranceId 独立归档的思考记录（供历史回放与 SSE snapshot 隔离还原）。 */
  readonly getSessionThoughts?: (
    sessionId: string,
  ) => Readonly<Record<string, UtteranceThoughtSnapshot>>;
  /** 尚未绑定 utteranceId 的 stepId 前置思考快照（刷新页面不丢前置增量）。 */
  readonly getPendingThoughts?: (
    sessionId: string,
  ) => Readonly<Record<string, UtteranceThoughtSnapshot>>;
  /** 静默回收 tombstone，供重连清理漏收 discard 的本地占位。 */
  readonly getDiscardedUtterances?: (sessionId: string) => readonly DiscardedUtteranceSnapshot[];
  readonly registry: CapabilityRegistry;
  readonly bus: EventBus;
  /** 进程根作用域；停机与诊断（/api/debug/scopes）的唯一入口。 */
  readonly rootScope: EffectScope;
  /** 会话域：输入聚合窗定时器、主循环与每条 SSE 长连接都挂在这里。 */
  readonly sessionsScope: EffectScope;
  readonly gateway?: Ring0Gateway;
  readonly egressStream?: EgressEventStream;
  readonly interactions?: InteractionManager;
  readonly extensions?: ExtensionSupervisor;
  readonly extensionsDebugSnapshot?: () => ExtensionsDebugPayload;
  /** 统一经 Ring0Gateway（幂等去重 + preprocess_input + ContextCompiler）受理一轮实时对话并投递 EventInbox。 */
  readonly submitGatewayTurn?: (params: {
    readonly sessionId: string;
    readonly turnId?: string;
    readonly userText?: string;
    readonly idempotencyKey?: string;
    readonly envelope?: InputEnvelope;
  }) => Promise<GatewayTurnSubmitResult>;
  /** 用户打断当前正在播报的回复（未出字则静默回收占位气泡，已出字则做截断对账）。 */
  readonly bargeIn?: (sessionId: string, actualSpokenText?: string) => Promise<void>;
  readonly listCharacterCards?: () => Promise<CharacterCardListResponse>;
  readonly activateCharacterCard?: (
    input: ActivateCharacterCardInput,
  ) => Promise<ActivateCharacterCardOutcome>;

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
      readonly envelope?: InputEnvelope;
    }): { readonly messageId: string };
  };
  capabilitiesStatus(): CapabilitiesStatusSummary;
  /** 计算包含 embeddingStatus 与能力/扩展降级状态的运行态健康摘要。 */
  runtimeHealth?: () => RuntimeHealthSummary;
  reloadCapabilities(): Promise<{
    readonly ok: boolean;
    readonly changed?: boolean;
    readonly error?: string;
  }>;
  /** 立即驱动一次冷场心跳（定时器之外的手动入口，测试与运维用）。 */
  runIdleTick(): Promise<void>;
  /** 幂等停机：销毁根作用域，由 LIFO 决定停定时器、取消后台任务、关 MCP、关 SQLite 的顺序。 */
  close(): Promise<void>;
}

export function logCapabilityHealth(summary: CapabilitiesStatusSummary): void {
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
    console.log(
      `  ${mark} ${item.capId} (${item.transportType}) ${item.state}${tools}${missing}${reason}`,
    );
  }
}
