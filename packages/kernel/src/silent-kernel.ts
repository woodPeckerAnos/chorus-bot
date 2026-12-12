import { z } from "zod";
import {
  PostureSchema,
  type MindState,
  type StanceFrame,
  type Tier1RouterCard,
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
  posture: PostureSchema,
  // 旧黄金标签可以省略；新 Prompt 仍要求模型每次显式输出。
  intentNature: z.enum([
    "CHAT_OR_VENT",
    "PURE_CANCEL",
    "EXPLICIT_TOOL_REQUEST",
    "IMPLICIT_FACT_GAP",
  ]).default("CHAT_OR_VENT"),
  /**
   * 前台发声打断信号，与 posture 正交：是否立即熔断当前活跃表达流。
   * 取消活跃任务（actionsToCancel 非空）时必须为 true，见 docs/PREEMPT_SEMANTICS.md。
   */
  interruptCurrentSpeech: z.boolean().default(false),
  holdTimeoutMs: z.number().int().nonnegative().default(0),
  actionsToSpawn: z.array(PlannedActionSchema).default([]),
  actionsToCancel: z.array(z.string()).default([]),
  missingCapabilities: z.array(z.string()).default([]),
  suggestedAngle: z.string().optional(),
});
export type Step0Decision = z.infer<typeof Step0DecisionSchema>;

/** Step 0 极速微判决核：入参只有 Tier 1 名片，从类型层面隔离工具 Schema。 */
export interface Step0Router {
  decide(params: {
    readonly userText: string;
    readonly recentTurns: readonly { readonly role: "user" | "assistant"; readonly text: string }[];
    readonly activeActions: readonly { readonly actionId: string; readonly capId: string; readonly intent: string }[];
    readonly routerCards: readonly Tier1RouterCard[];
    /**
     * 已登记但当前不可用的能力（探活降级 / 缺密钥 / 已禁用）。
     * 只用于让快核把“用户要的能力暂时挂了”写成 missingCapabilities；绝不进入可规划集合。
     */
    readonly unavailableCapabilities?: readonly Tier1RouterCard[];
    readonly signal?: AbortSignal;
  }): Promise<Step0Decision>;
}

/** Step 1..N 异步编排核，按需加载 Tier 2 并支持取消抢占。 */
export interface SlowOrchestrator {
  spawnAction(params: {
    readonly sessionId: string;
    readonly action: PlannedAction;
    readonly recentTurns: readonly { readonly role: "user" | "assistant"; readonly text: string }[];
    readonly onWorkerUpdate: (update: WorkerStepUpdate) => Promise<void>;
  }): Promise<void>;

  cancelActions(actionIds: readonly string[], reason: string): Promise<void>;
}

/** apps 层通过该回调桥接 SpeechGate，kernel 不依赖 speech。 */
export interface KernelEventSink {
  onStanceReady(params: {
    readonly sessionId: string;
    readonly userText: string;
    readonly stance: StanceFrame;
    readonly mindState: MindState;
  }): Promise<void>;

  onMindStateUpdated(params: {
    readonly sessionId: string;
    readonly mindState: MindState;
    readonly triggerReason: "WORKER_DONE" | "WORKER_CLUE" | "SPARK_ADDED" | "PROACTIVE";
    readonly completedActionId?: string;
  }): Promise<void>;
}

export interface SilentKernel {
  handleUserInput(params: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly userText: string;
    readonly modality: "text" | "voice";
  }): Promise<StanceFrame>;

  handleWorkerUpdate(sessionId: string, update: WorkerStepUpdate): Promise<MindState | null>;

  handleBotSpoke(params: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly actualSpokenText: string;
    readonly wasInterrupted: boolean;
    readonly consumedSparkIds: readonly string[];
  }): Promise<void>;

  handleExternalTrigger(params: {
    readonly sessionId: string;
    readonly source: string;
    readonly payload: Readonly<Record<string, unknown>>;
  }): Promise<void>;
}
