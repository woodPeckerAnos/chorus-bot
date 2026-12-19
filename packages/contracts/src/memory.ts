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
 * 自由画布的对称编辑原语（含 V2.1.3 写满翻页通道 `seal_and_fork`）：
 * - `replace`：局部精确替换，要求 `oldText` 在当前活跃页中逐字命中；
 * - `append`：在当前活跃页末尾增量追加；
 * - `rewrite`：整块原子重写/重组当前活跃页本体（绝不触碰上方只读章节目录）；
 * - `seal_and_fork`：将当前活跃页无损封存至独立不可变归档表 `working_canvas_chapters`，
 *   并以 `carryOverMarkdown` 开启干净的新一页活跃画布。
 *
 * 保持为纯 `z.discriminatedUnion("op", ...)` 以保留 `.options` 静态结构兼容性。
 */
export const CanvasEditOpSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("replace"),
    oldText: z.string(),
    newText: z.string(),
  }),
  z.object({
    op: z.literal("append"),
    newText: z.string(),
  }),
  z.object({
    op: z.literal("rewrite"),
    content: z.string(),
  }),
  z.object({
    op: z.literal("seal_and_fork"),
    /** 1–2 句客观章节摘要（含大致时间跨度与核心事件线索，供只读目录索引使用）。 */
    chapterSummary: z.string().trim().min(1),
    /** 新一页活跃画布内容（核心背景、未完结事项与本轮新进展）。 */
    carryOverMarkdown: z.string(),
  }),
]);
export type CanvasEditOp = z.infer<typeof CanvasEditOpSchema>;

/**
 * 不可变已封存画布章节视图（独立保存于 `working_canvas_chapters`，与 `memory_nodes` 物理隔离）。
 */
export const WorkingCanvasChapterSchema = z.object({
  id: z.number().int().positive(),
  sessionId: z.string().min(1),
  chapterIndex: z.number().int().positive(),
  summary: z.string().min(1),
  archivedMarkdown: z.string(),
  sourceSnapshotVersion: z.number().int().nonnegative(),
  estimatedTokens: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
});
export type WorkingCanvasChapter = z.infer<typeof WorkingCanvasChapterSchema>;

/**
 * Autonomous 自由有界工作记忆画布的只读投影。
 *
 * 不预设任何固定分区模板或比例，只提供物理上限、版本与内容哈希；
 * 当会话存在已封存章节时，`contentMarkdown` 为「只读章节目录 + 当前活跃页」的复合投影，
 * `sha256Hash` 对完整复合投影计算以维持 KV-Cache 去重与前缀稳定性。
 */
export const WorkingCanvasProjectionSchema = z.object({
  canvasVersion: z.number().int().nonnegative(),
  sha256Hash: z.string(),
  contentMarkdown: z.string(),
  charCount: z.number().int().nonnegative(),
  hardLimitChars: z.number().int().positive(),
  /** 语言无关确定性估算 Token 数（CJK/全角=1.0，ASCII/其他=0.25，向上取整）。 */
  estimatedTokens: z.number().int().nonnegative().optional(),
  /** 仅当前活跃页本体的估算 Token 数（不含只读章节目录；`hardLimitTokens` 仅约束此值）。 */
  activePageTokens: z.number().int().nonnegative().optional(),
  /** 当前会话已封存的历史章节数（默认 0）。 */
  archivedChapterCount: z.number().int().nonnegative().optional(),
  /** 物理安全阀 Token 上限（默认 2000，仅约束当前活跃页本体）。 */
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
