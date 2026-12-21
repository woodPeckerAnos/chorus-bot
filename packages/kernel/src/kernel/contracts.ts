import type {
  ConsolidationStrategy,
  EffectScope,
  MindState,
  TurnDecisionGate,
  TurnDecisionObservation,
} from "@chorus-bot/contracts";
import type { CapabilityRegistry } from "@chorus-bot/capabilities";
import type { EventLogStore, MindStateStore } from "@chorus-bot/store";
import type { EgressEventStream } from "../egress-stream.js";
import type { EpochFlipController, EpochFlipTriggerReason } from "../epoch-flip-controller.js";
import type {
  KernelEventSink,
  PlannedAction,
  SlowOrchestrator,
  Step0Router,
} from "../silent-kernel.js";
import type { TurnCoordinatorLimits } from "../turn-coordinator.js";

/**
 * 同模型 Cache-Safe Fork 异步整理回调契约（由组合根桥接 `CacheSafeForkConsolidator`）。
 * 内核不反向依赖 `speech` 或具体插件包，仅在 `BOT_SPOKE` 提交后趁热异步触发，
 * 绝不写入 `BOT_SPOKE` 事件，也绝不污染 `recentTurns`。
 */
export interface ForkConsolidationTriggerInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly botSpokeSeqId: number;
  readonly userText: string;
  readonly actualBotSpokenText: string;
  readonly mindState: MindState;
  /** 若由 EpochFlipController 触发，携带发起翻页瞬间的并发水位线 turnId。 */
  readonly flipWatermarkTurnId?: string;
  readonly flipTriggerReason?: EpochFlipTriggerReason;
  readonly signal?: AbortSignal;
}

export type ForkConsolidationHandler = (
  input: ForkConsolidationTriggerInput,
) => Promise<Readonly<Record<string, unknown>> | void>;

export interface SilentKernelOptions {
  readonly eventLog: EventLogStore;
  readonly mindStates: MindStateStore;
  /** @deprecated 仅保留旧测试/benchmark 的编译入口；新运行路径使用 decisionGate。 */
  readonly step0?: Step0Router;
  readonly decisionGate?: TurnDecisionGate;
  readonly turnLimits?: TurnCoordinatorLimits;
  readonly parentScope?: EffectScope;
  readonly onTurnDecision?: (observation: TurnDecisionObservation) => void;
  readonly orchestrator: SlowOrchestrator;
  readonly registry: CapabilityRegistry;
  readonly sink: KernelEventSink;
  /** 可选稳态下行游标事件流；注入后自动将 speech_commit / failure_notice / turn_closed 落盘扇出。 */
  readonly egressStream?: EgressEventStream;
  /**
   * 记忆整理执行策略（V2.2 双模式并存，默认 `"sidecar_async"` 零破坏 V2.1.3a 默认行为）：
   * - `"sidecar_async"`：沿用所有已注册 sidecar 的 `onTurnCommitted` 异步旁路；
   * - `"talker_cache_safe_fork"`：在 `BOT_SPOKE` 落账后立即异步触发 `onForkConsolidate`，
   *   复用主 Talker 上游 KV Cache 热窗口（仍允许非记忆侧车如 emotion 正常运行）。
   */
  readonly consolidationStrategy?: ConsolidationStrategy;
  /** `consolidationStrategy === "talker_cache_safe_fork"` 时的异步整理钩子。 */
  readonly onForkConsolidate?: ForkConsolidationHandler;
  /** 可选前台 Epoch 整块翻页控制器（含纯物理 Cost Gate、缓存债务与并发水位线保护）。 */
  readonly epochController?: EpochFlipController;
  /** 可选停机/作用域取消信号，透传至异步 Fork 整理以保证优雅中止与 Fail-Closed。 */
  readonly consolidationSignal?: AbortSignal;
  readonly prefetchTimeoutMs?: number;
  readonly now?: () => Date;
  readonly createId?: () => string;
  readonly onBackgroundError?: (error: unknown) => void;
}

export interface ActiveAction extends PlannedAction {
  /** 能力声明的时延档；立项时快照，供 StanceFrame 的 inflightActions 使用。 */
  readonly etaTier: "FAST" | "MEDIUM" | "LONG";
  readonly originTurnId?: string;
  readonly workerKind?: "memory_recall" | "tool_worker";
}
