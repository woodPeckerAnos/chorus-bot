import { z } from "zod";
import {
  type EffectScope,
  type FailureTaxonomy,
  type InputEnvelope,
  type MessageVisibility,
  PostureSchema,
  type MindState,
  type PresenceState,
  type StanceFrame,
  type Tier1RouterCard,
  type TurnPhysicalState,
  type TurnSpeechRequest,
  type WorkerStepUpdate,
} from "@chorus-bot/contracts";

export const PlannedActionSchema = z.object({
  actionId: z.string().min(1),
  capId: z.string().min(1),
  intent: z.string().min(1),
  /** 必须逐字引用当前 userText，供确定性清洗拒绝模型凭空规划。 */
  triggerEvidence: z.string().min(1),
});
export type PlannedAction = z.infer<typeof PlannedActionSchema>;

export const Step0DecisionSchema = z.object({
  /** 本轮前台发言姿态：只决定怎么开口，不表达取消或打断（见 PREEMPT_SEMANTICS）。 */
  posture: PostureSchema,
  /** 意图性质，供确定性清洗层做硬约束：闲聊/纯叫停不得新规划动作。旧黄金标签可省略。 */
  intentNature: z
    .enum(["CHAT_OR_VENT", "PURE_CANCEL", "EXPLICIT_TOOL_REQUEST", "IMPLICIT_FACT_GAP"])
    .default("CHAT_OR_VENT"),
  /**
   * 前台发声打断信号，与 posture 正交：是否立即熔断当前活跃表达流。
   * 取消活跃任务（actionsToCancel 非空）时必须为 true，见 docs/PREEMPT_SEMANTICS.md。
   */
  interruptCurrentSpeech: z.boolean().default(false),
  /** HOLD 姿态的等待预算（毫秒）；到期未完成则由表达层降级为 BRIDGE。 */
  holdTimeoutMs: z.number().int().nonnegative().default(0),
  /** 建议新启动的动作；内核会按能力白名单与 triggerEvidence 再过滤一次。 */
  actionsToSpawn: z.array(PlannedActionSchema).default([]),
  /** 建议取消的动作 id；内核只会保留指向仍在执行/未墓碑化动作的取消请求。 */
  actionsToCancel: z.array(z.string()).default([]),
  /** 用户本轮要求但当前不可用的能力 id，供表达层坦诚说明。 */
  missingCapabilities: z.array(z.string()).default([]),
  /** 给 Talker 的简短表达角度，不是最终回答。 */
  suggestedAngle: z.string().optional(),
});
export type Step0Decision = z.infer<typeof Step0DecisionSchema>;

/** Step 0 极速微判决核：入参只有 Tier 1 名片，从类型层面隔离工具 Schema。 */
export interface Step0Router {
  decide(params: {
    readonly userText: string;
    readonly recentTurns: readonly { readonly role: "user" | "assistant"; readonly text: string }[];
    readonly activeActions: readonly {
      readonly actionId: string;
      readonly capId: string;
      readonly intent: string;
    }[];
    readonly routerCards: readonly Tier1RouterCard[];
    /**
     * 已登记但当前不可用的能力（探活降级 / 缺密钥 / 已禁用）。
     * 只用于让快核把“用户要的能力暂时挂了”写成 missingCapabilities；绝不进入可规划集合。
     */
    readonly unavailableCapabilities?: readonly Tier1RouterCard[];
    /** V2 Priority 层极简规则摘要，帮助 Step 0 感知已生效硬约束。 */
    readonly priorityDirectivesSummary?: readonly string[];
    /** V2 Autonomous 自由工作记忆画布正文，供 Step 0 判断是否需要立项 memory_recall。 */
    readonly workingCanvasMarkdown?: string;
    readonly signal?: AbortSignal;
  }): Promise<Step0Decision>;
}

/** Step 1..N 异步编排核，按需加载 Tier 2 并支持取消抢占。 */
export interface SlowOrchestrator {
  spawnAction(params: {
    readonly sessionId: string;
    readonly action: PlannedAction;
    readonly recentTurns: readonly { readonly role: "user" | "assistant"; readonly text: string }[];
    /** 低权重、非指令权威的只读环境参考注脚（如 ambient.location），供工具参数规划按需选用。 */
    readonly ambientNotes?: readonly string[];
    readonly scope?: EffectScope;
    readonly onWorkerUpdate: (update: WorkerStepUpdate) => Promise<void>;
  }): Promise<void>;

  /** 多查询作为一个 wave 直接派发；实现不得再调用一次盲规划器。 */
  spawnMemoryRecall?(params: {
    readonly sessionId: string;
    readonly actionId: string;
    readonly queries: readonly string[];
    readonly scope: EffectScope;
    readonly onWorkerUpdate: (update: WorkerStepUpdate) => Promise<void>;
  }): Promise<void> | void;

  cancelActions(actionIds: readonly string[], reason: string): Promise<void>;
}

/** apps 层通过该回调桥接 SpeechGate，kernel 不依赖 speech。 */
export interface KernelEventSink {
  /** 旧姿态回调仅为历史适配保留；新协调器不会调用。 */
  onStanceReady?(params: {
    readonly sessionId: string;
    readonly userText: string;
    readonly stance: StanceFrame;
    readonly mindState: MindState;
  }): Promise<void>;

  /** Spark/主动表达仍复用该观测入口；普通 worker 不再绕过决策门直接发言。 */
  onMindStateUpdated?(params: {
    readonly sessionId: string;
    readonly mindState: MindState;
    readonly triggerReason: "WORKER_DONE" | "WORKER_CLUE" | "SPARK_ADDED" | "PROACTIVE";
    readonly completedActionId?: string;
  }): Promise<void>;

  onSpeechDirective?(request: TurnSpeechRequest): void;
  onSpeechCancel?(sessionId: string, turnId: string, reason: string): void | Promise<void>;
  onPresence?(params: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly state: PresenceState;
  }): void;
}

export interface TurnAcceptance {
  readonly turnId: string;
  readonly state: TurnPhysicalState;
}

export interface SilentKernel {
  handleUserInput(params: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly userText: string;
    readonly modality: "text" | "voice";
    readonly inputEnvelope?: InputEnvelope;
    /** 当上游 Ring0Gateway.submitIngress 已写入 USER_SPOKE 时置 true，防止重复落盘。 */
    readonly skipUserEventAppend?: boolean;
    /** 可选由 ContextCompiler 预编译完成的净历史视图（已替换毒丸、隔离 thread_log、剥离历史思维链）。 */
    readonly precompiledHistory?: readonly {
      readonly role: "user" | "assistant";
      readonly text: string;
    }[];
    /** 可选由 ContextCompiler 产出的低权重只读环境参考注脚（如 ambient.location）。 */
    readonly ambientNotes?: readonly string[];
  }): Promise<TurnAcceptance>;

  handleWorkerUpdate(sessionId: string, update: WorkerStepUpdate): Promise<MindState | null>;

  handleUserBargeIn(sessionId: string): Promise<void>;

  handleBotSpoke(params: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly actualSpokenText: string;
    readonly wasInterrupted: boolean;
    readonly consumedSparkIds: readonly string[];
    readonly speechKind?: "ack" | "utter";
    readonly mindVersion?: number;
    readonly speechId?: string;
    readonly visibility?: MessageVisibility;
    readonly quarantineReason?: string;
    /** 当上游 Ring0Gateway.commitSpeech 已完成渲染并落盘 speech_commit 时置 true，防止双写游标流。 */
    readonly skipEgressPublish?: boolean;
  }): Promise<void>;

  /** 统一失败处理：对风控拦截执行节点隔离并落盘 FAILURE_NOTICE / failure_notice。 */
  handleTurnFailure?(params: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly code: FailureTaxonomy;
    readonly retryable: boolean;
    readonly userHint: string;
  }): Promise<readonly string[]>;

  handleExternalTrigger(params: {
    readonly sessionId: string;
    readonly source: string;
    readonly payload: Readonly<Record<string, unknown>>;
  }): Promise<void>;
}
