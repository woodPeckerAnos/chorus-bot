import { z } from "zod";
import {
  PragmaticTelemetryItemSchema,
  PriorityDirectiveSchema,
  WorkingCanvasProjectionSchema,
} from "./memory.js";

/**
 * 前台发言姿态三态：直接回答、短暂等待或桥接说明。
 *
 * Posture 只决定本轮 Talker 面对当前意图如何开口；后台任务取消
 * （actionsToCancel）与前台发声打断（interruptCurrentSpeech）是正交
 * 控制信号，唯一合法组合见 docs/PREEMPT_SEMANTICS.md 真值表。
 */
export const PostureSchema = z.enum(["DIRECT", "HOLD", "BRIDGE"]);
export type Posture = z.infer<typeof PostureSchema>;

/**
 * 能力调用的时延层级。
 *
 * Tier 只描述调度与等待策略，不代表能力权限，也不应成为跨层传递内部
 * 执行细节的通道。路由层只消费摘要卡片，执行层才接触完整 transport。
 */
export const LatencyTierSchema = z.enum(["FAST", "MEDIUM", "LONG"]);
export type LatencyTier = z.infer<typeof LatencyTierSchema>;

/** 主动表达机会的紧急程度。 */
export const SparkUrgencySchema = z.enum([
  "OPPORTUNISTIC",
  "IDLE_PUSH",
  "INTERRUPT",
]);
export type SparkUrgency = z.infer<typeof SparkUrgencySchema>;

/** 仍在执行的能力动作引用；只保留协调所需的最小信息。 */
export const InflightActionRefSchema = z.object({
  actionId: z.string(),
  capId: z.string(),
  intent: z.string(),
  etaTier: LatencyTierSchema,
});
export type InflightActionRef = z.infer<typeof InflightActionRefSchema>;

/**
 * 某一 turn 的表达决策快照。
 *
 * stateVersion 是版本栅栏：消费方只能应用与当前 MindState 版本匹配的
 * stance，过期帧不得覆盖较新的决策。数组是只读投影，调用方不应原地修改。
 */
export const StanceFrameSchema = z.object({
  turnId: z.string(),
  stateVersion: z.number().int().nonnegative(),
  posture: PostureSchema,
  holdTimeoutMs: z.number().int().nonnegative().default(0),
  /**
   * 前台发声打断信号：为 true 时表达层立即熔断当前活跃 Talker 流、
   * 取消未到期 HOLD 定时器并触发渠道截断对账。与 posture 正交。
   */
  interruptCurrentSpeech: z.boolean().default(false),
  inflightActions: z.array(InflightActionRefSchema).readonly().default([]),
  missingCapabilities: z.array(z.string()).readonly().default([]),
  forbidClaimingIncapacity: z.boolean().default(true),
  forbidGuessingFacts: z.boolean().default(false),
  suggestedAngle: z.string().optional(),
});
export type StanceFrame = z.infer<typeof StanceFrameSchema>;

/** 可供后续表达消费的、已经投影过的能力结果。 */
export const SparkItemSchema = z.object({
  sparkId: z.string(),
  capId: z.string(),
  summary: z.string(),
  urgency: SparkUrgencySchema.default("OPPORTUNISTIC"),
  artifactUrl: z.string().optional(),
  createdAt: z.string().datetime(),
});
export type SparkItem = z.infer<typeof SparkItemSchema>;

/**
 * 会话认知状态的单一事实源。
 *
 * 表达、主动发言和能力协调都读取同一份 MindState，而不是各自维护可互相
 * 覆盖的事实副本。状态拥有者通过替换快照并递增 stateVersion 来更新；其中
 * 的 memories、facts、sparks 均为只读投影，尤其 verifiedFacts 只能写入已经
 * 验证的信息，不能把模型猜测提升为事实。
 */
export const MindStateSchema = z.object({
  sessionId: z.string(),
  stateVersion: z.number().int().nonnegative(),
  updatedAt: z.string().datetime(),
  emotionalState: z.record(z.string(), z.unknown()).default({}),
  /** V1 兼容槽位：平滑兼容现有单测与快照序列化。 */
  recalledMemories: z.array(z.string()).readonly().default([]),
  /** V2 Priority 层：用户/系统显式钉选的最高优先硬规则，模型侧车不可篡改。 */
  priorityDirectives: z.array(PriorityDirectiveSchema).readonly().default([]),
  /** V2 Autonomous 层：无枚举自由有界工作记忆画布的当前快照投影。 */
  workingCanvas: WorkingCanvasProjectionSchema.optional(),
  /** V2 客观语用遥测：零 LLM 统计的画布线索提及频次与发起方。 */
  pragmaticTelemetry: z.array(PragmaticTelemetryItemSchema).readonly().default([]),
  verifiedFacts: z.array(z.string()).readonly().default([]),
  pendingSparks: z.array(SparkItemSchema).readonly().default([]),
  passthroughSlots: z.record(z.string(), z.string()).default({}),
});
export type MindState = z.infer<typeof MindStateSchema>;
