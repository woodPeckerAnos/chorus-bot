import { z } from "zod";

/**
 * Priority 层显式规则投影。
 *
 * 与模型自主整理的工作记忆画布彻底物理隔离：仅允许 USER_EXPLICIT 或 SYSTEM 来源，
 * 模型侧车无权在异步整理中修改或删除此层的任何条目。
 */
export const PriorityDirectiveSchema = z.object({
  ruleId: z.string().min(1),
  ruleText: z.string().min(1),
  source: z.enum(["USER_EXPLICIT", "SYSTEM"]),
  createdAt: z.string().datetime(),
});
export type PriorityDirective = z.infer<typeof PriorityDirectiveSchema>;

/**
 * 零 LLM 客观语用遥测条目。
 *
 * 仅记录客观提及频次与最近发起方，不写死任何机械禁令，
 * 交由表达模型结合语境自主把握分寸感。
 */
export const PragmaticTelemetryItemSchema = z.object({
  cueKey: z.string().min(1),
  mentionsInLast3h: z.number().int().nonnegative(),
  botMentionsInLast3h: z.number().int().nonnegative(),
  mentionsInLast7d: z.number().int().nonnegative(),
  lastMentionedAt: z.string().datetime().optional(),
  lastInitiatedBy: z.enum(["user", "bot"]).optional(),
});
export type PragmaticTelemetryItem = z.infer<typeof PragmaticTelemetryItemSchema>;

/**
 * Autonomous 自由有界工作记忆画布的只读投影。
 *
 * 不预设任何固定分区模板或比例，只提供物理字数上限、版本与内容哈希。
 */
export const WorkingCanvasProjectionSchema = z.object({
  canvasVersion: z.number().int().nonnegative(),
  sha256Hash: z.string(),
  contentMarkdown: z.string(),
  charCount: z.number().int().nonnegative(),
  hardLimitChars: z.number().int().positive(),
  /** 语言无关确定性估算 Token 数（CJK/全角=1.0，ASCII/其他=0.25，向上取整）。 */
  estimatedTokens: z.number().int().nonnegative().optional(),
  /** 物理安全阀 Token 上限（默认 2000）。 */
  hardLimitTokens: z.number().int().positive().optional(),
  referencedNodeIds: z.array(z.string()).readonly().default([]),
  updatedAt: z.string().datetime(),
});
export type WorkingCanvasProjection = z.infer<typeof WorkingCanvasProjectionSchema>;

/**
 * 冷库节点的非破坏性自由备注视图。
 * 无原因分类枚举，保留完整自然语言演进脉络并按 createdSeq 升序呈现。
 */
export const MemoryAnnotationViewSchema = z.object({
  annotationId: z.string().min(1),
  note: z.string().min(1),
  sourceTurnId: z.string().min(1),
  createdSeq: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
});
export type MemoryAnnotationView = z.infer<typeof MemoryAnnotationViewSchema>;

/** 显式 memory_recall 召回的单条不可变冷库节点（含其完整备注链）。 */
export const RecalledMemoryNodeSchema = z.object({
  nodeId: z.string().min(1),
  content: z.string().min(1),
  evidenceQuote: z.string(),
  contextBrief: z.string().optional(),
  evidenceCount: z.number().int().nonnegative(),
  eventTime: z.string().optional(),
  createdSeq: z.number().int().nonnegative(),
  score: z.number(),
  /** hybrid_online 模式下节点向量与查询向量的 L2 归一化点积原始值；literal_fallback 下为 undefined。 */
  rawCosine: z.number().optional(),
  annotations: z.array(MemoryAnnotationViewSchema).readonly().default([]),
});
export type RecalledMemoryNode = z.infer<typeof RecalledMemoryNodeSchema>;

/** memory_recall 能力返回的完整只读载荷，记录检索模式以便观测降级。 */
export const MemoryRecallPayloadSchema = z.object({
  query: z.string(),
  mode: z.enum(["hybrid_online", "literal_fallback"]),
  nodes: z.array(RecalledMemoryNodeSchema).readonly().default([]),
});
export type MemoryRecallPayload = z.infer<typeof MemoryRecallPayloadSchema>;
