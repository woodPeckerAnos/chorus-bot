import { z } from "zod";
import type { WorkingCanvasChapter } from "@chorus-bot/contracts";
import {
  CanvasEditOpSchema,
  DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS,
  type WorkingCanvasLimits,
} from "../working-canvas-manager.js";

/** 安全阀超限原地收缩的默认最大重试次数（收敛为 1 次，失败后转入翻页交接，消灭无效拉锯）。 */
export const DEFAULT_MAX_IN_PLACE_SHRINK_RETRIES = 1;

/** @deprecated 兼容旧导出，等价于 `DEFAULT_MAX_IN_PLACE_SHRINK_RETRIES`。 */
export const DEFAULT_MAX_SAFETY_RETRIES = DEFAULT_MAX_IN_PLACE_SHRINK_RETRIES;

/** 注入给模型参考的近期已封存章节目录条数上限（避免长会话目录在 prompt 中无界重复）。 */
export const RECENT_ARCHIVED_CHAPTERS_CONTEXT_LIMIT = 6;

/**
 * Autonomous 记忆整理计划 Schema（严格零语义分类枚举、零修订原因枚举）。
 *
 * 仅提供三个极简原语：
 * 1. `canvasEdits` + `referencedNodeIdsToAdd`：局部编辑、整页重组或翻页归档（`replace` / `append` / `rewrite` / `seal_and_fork`）；
 * 2. `archiveNodes`：向不可变冷库归档新事实（必须带原文 evidenceQuote）；
 * 3. `annotateNodes`：为已有冷库节点追加非破坏性自由备注。
 *
 * Priority 护栏层规则完全不在此 Schema 中，模型无权修改或删除 Priority 层。
 * 保持为纯 `z.object(...)` 以兼容外部 `.pick()` / `.extend()` 派生 Schema。
 */
export const AutonomousMemoryPlanSchema = z.object({
  canvasEdits: z.array(CanvasEditOpSchema).default([]),
  referencedNodeIdsToAdd: z.array(z.string().trim().min(1)).default([]),
  archiveNodes: z
    .array(
      z.object({
        content: z.string().trim().min(1).max(600),
        evidenceQuote: z.string().min(1),
        contextBrief: z.string().trim().max(240).optional(),
        eventTime: z.string().trim().max(80).optional(),
        corroboratesNodeId: z.string().trim().min(1).optional(),
      }),
    )
    .default([]),
  annotateNodes: z
    .array(
      z.object({
        targetNodeId: z.string().trim().min(1),
        note: z.string().trim().min(1).max(480),
      }),
    )
    .default([]),
});
export type AutonomousMemoryPlan = z.infer<typeof AutonomousMemoryPlanSchema>;

/**
 * 归一化单条原始画布编辑对象：
 * 部分模型在 `json_object` 模式下可能将判别键 `op` 误写成 `type`（例如 `{"type":"seal_and_fork",...}`）。
 * 在不放宽任何内容校验的前提下，仅当缺少 `op` 且存在字符串 `type` 时将其归一化为 `op`。
 */
function normalizeRawCanvasEdit(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return raw;
  }
  const rec = raw as Record<string, unknown>;
  if (rec["op"] === undefined && typeof rec["type"] === "string") {
    return { ...rec, op: rec["type"] };
  }
  return raw;
}

/** 归一化包含 `canvasEdits` 数组的模型原始 JSON 输出，防止 `type`/`op` 键名漂移触发 `schemaFallback`。 */
export function normalizeRawCanvasEditsContainer(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return raw;
  }
  const rec = raw as Record<string, unknown>;
  if (Array.isArray(rec["canvasEdits"])) {
    return {
      ...rec,
      canvasEdits: rec["canvasEdits"].map(normalizeRawCanvasEdit),
    };
  }
  return raw;
}

export const PlannerOutputDecodeSchema = z.preprocess(
  normalizeRawCanvasEditsContainer,
  AutonomousMemoryPlanSchema,
);

export const CompactionPlanSchema = z.preprocess(
  normalizeRawCanvasEditsContainer,
  z.object({
    canvasEdits: z.array(CanvasEditOpSchema).min(1),
  }),
);

const SealAndForkOpSchema = z.object({
  op: z.literal("seal_and_fork"),
  chapterSummary: z.string().trim().min(1),
  carryOverMarkdown: z.string(),
});

/**
 * 翻页交接与轻装精简重试（`chorus_canvas_fork`）专用输出校验器：
 * - 首选格式：`{"canvasEdits":[{"op":"seal_and_fork","chapterSummary":"...","carryOverMarkdown":"..."}]}`；
 * - 容错格式：若模型在 `json_object` 模式下直接顶层输出 `{"op":"seal_and_fork","chapterSummary":"...","carryOverMarkdown":"..."}`
 *   （或用 `type` 代替 `op`），自动归一化为单元素 `canvasEdits` 数组，彻底消灭非必要的解析失败。
 */
export const ForkHandoffPlanSchema = z.preprocess(
  (raw) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return raw;
    }
    const rec = raw as Record<string, unknown>;
    if (Array.isArray(rec["canvasEdits"])) {
      return {
        ...rec,
        canvasEdits: rec["canvasEdits"].map(normalizeRawCanvasEdit),
      };
    }
    if (typeof rec["chapterSummary"] === "string" && typeof rec["carryOverMarkdown"] === "string") {
      return {
        canvasEdits: [
          {
            op: "seal_and_fork",
            chapterSummary: rec["chapterSummary"],
            carryOverMarkdown: rec["carryOverMarkdown"],
          },
        ],
      };
    }
    return raw;
  },
  z.object({
    canvasEdits: z.array(SealAndForkOpSchema).length(1),
  }),
);

/** 构造翻页成功后的客观释放量回执，例如：`forked Ch.3 (1910 -> 640 tokens, freed 1270 tokens)`。 */
export function formatForkReceipt(
  chapterIndex: number,
  prevTokens: number,
  nextTokens: number,
  suffix = "",
): string {
  const freed = prevTokens - nextTokens;
  const freedLabel = freed >= 0 ? `freed ${freed} tokens` : `delta +${Math.abs(freed)} tokens`;
  return `forked Ch.${chapterIndex} (${prevTokens} -> ${nextTokens} tokens, ${freedLabel})${suffix}`;
}

/** 提取最近 N 条已封存章节（若总数不足 N 条则返回全量），供模型看清 `Ch.K` 覆盖边界、避免套娃重复摘要。 */
export function selectRecentArchivedChapters(
  chapters: readonly WorkingCanvasChapter[],
  limit: number = RECENT_ARCHIVED_CHAPTERS_CONTEXT_LIMIT,
): readonly { readonly chapterIndex: number; readonly summary: string }[] {
  const slice = chapters.length > limit ? chapters.slice(-limit) : chapters;
  return slice.map((ch) => ({
    chapterIndex: ch.chapterIndex,
    summary: ch.summary,
  }));
}

/**
 * 生成 Freehand 风格的三口径单行客观系统 Meter，同时如实汇报：
 * - `active_page`：当前活跃页本体 Token、舒适目标、安全阀上限与翻页新页起步物理上限；
 * - `archived_index`：上方只读章节目录区的 Token 占用与已封存章节数；
 * - `total_projection`：复合投影总 Token 占用（让模型直观感知目录 + 活跃页的总体量）；
 * - `cold_store`：冷库无损原始节点数；
 * - `last_edit`：上一轮客观编辑/翻页释放量回执。
 * 纯客观数值与事实反馈，不包含任何机械指令或增删规则清单。
 */
export function formatCanvasMeterLine(input: {
  readonly activePageTokens: number;
  readonly targetTokens: number;
  readonly hardLimitTokens: number;
  readonly forkCarryOverMaxTokens: number;
  readonly archivedIndexTokens: number;
  readonly archivedChapterCount: number;
  readonly totalProjectionTokens: number;
  readonly coldStoreNodeCount: number;
  readonly lastEditReceipt: string;
}): string {
  return `[meter] active_page: ${input.activePageTokens} / ${input.targetTokens} target (valve: ${input.hardLimitTokens}, fork_start_limit: ${input.forkCarryOverMaxTokens}) | archived_index: ${input.archivedIndexTokens} tokens (${input.archivedChapterCount} chapters) | total_projection: ${input.totalProjectionTokens} tokens | cold_store: ${input.coldStoreNodeCount} nodes | last_edit: ${input.lastEditReceipt}`;
}

/**
 * 构造 Autonomous Memory Planner 系统提示词（Freehand 范式 + V2.1.3a 轻装 `seal_and_fork` 通道）。
 *
 * 设计约束：
 * 1. 语言中性：自然保持与输入对话一致的语言；
 * 2. 对称原语：提供 `append` / `replace` / `rewrite` / `seal_and_fork`，显式给出精确字段名以防止 `json_object` 键名漂移；
 * 3. 消除“全文搬家”偏置并明确 V2.2b 封存覆盖边界与摘要预算：不给任何语义删除规则清单，仅客观澄清物理架构事实——
 *    `seal_and_fork` 封存当前活跃页所承载的全部既有内容（及本次收尾进展）至 `working_canvas_chapters`、
 *    其 `chapterSummary`（建议 1–2 句完整短句，`<= 110 tokens`，含起止日期与核心事件锚点）须覆盖自上一封存章终点
 *    （创建 `Ch.1` 时从当前活跃页最早日期/对话算起）直至本次封存的完整连续时间跨度；`carryOverMarkdown` 是新页的轻装起步
 *    （物理起步上限 `forkCarryOverMaxTokens`），无需把旧页全文搬家复制过来。
 */
export function buildPlannerSystemPrompt(
  limits: WorkingCanvasLimits,
  overSoftLimit: boolean,
): string {
  const lines = [
    "You are the asynchronous Autonomous Memory Planner for Chorus Bot.",
    "Maintain three things: (1) update the bounded Active Working Canvas (`canvasEdits`), (2) archive durable details to the immutable cold store (`archiveNodes`), and (3) append non-destructive annotations to existing cold-store nodes when facts evolve or need clarification (`annotateNodes`).",
    "Language: naturally write and maintain the Working Canvas, chapter summaries, archived notes, and annotations in the same language as the input conversation (do not translate an English conversation into Chinese, or vice versa).",
    "Output strictly valid JSON matching this exact schema (do NOT rename keys):",
    `{"canvasEdits":[{"op":"append","newText":"..."} | {"op":"replace","oldText":"exact substring from currentCanvas.markdown","newText":"..."} | {"op":"rewrite","content":"full reorganized active-page markdown"} | {"op":"seal_and_fork","chapterSummary":"1-2 complete concise sentences (recommended <= ${DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS} tokens) with exact start/end dates and core event anchors covering the full continuous span from the end of the last archived chapter (or earliest date on currentCanvas for Ch.1) through this seal","carryOverMarkdown":"fresh light active-page start (<= fork_start_limit tokens) without copying the full old page"}],"referencedNodeIdsToAdd":["nodeId"],"archiveNodes":[{"content":"...","evidenceQuote":"verbatim substring from userText","contextBrief":"optional","eventTime":"optional","corroboratesNodeId":"optional"}],"annotateNodes":[{"targetNodeId":"existingNodeId","note":"evolution/clarification note"}]}`,
    'Field reminders: `append` and `replace` use `newText`; `rewrite` uses `content` (replacing ONLY the current active page atomically); `seal_and_fork` uses exact fields `op` ("seal_and_fork"), `chapterSummary`, and `carryOverMarkdown`; `replace.oldText` must match `currentCanvas.markdown` verbatim (any `archivedChapters` are read-only and cannot be targeted by `replace`); `annotateNodes` uses `targetNodeId`.',
    "Never fabricate facts the user did not say: every `archiveNodes[i].evidenceQuote` must be a verbatim contiguous substring of `userText` (never bot replies or quoted blocks).",
    "Skip pure filler, jokes, or meta-chatter about the bot with no lasting value; output empty arrays [] when nothing warrants an update.",
    `Workspace, chapter archive & cold-store architecture: the immutable cold store losslessly preserves all timestamped verbatim records (\`cold_store\` count in \`meter\`) retrievable via \`memory_recall\`. When you invoke \`seal_and_fork\`, all existing content currently on the active page (together with the developments being wrapped up now) is losslessly archived into \`working_canvas_chapters\` and its \`chapterSummary\` is pinned automatically in the read-only \`Archived Chapters\` index at the top of the canvas. Therefore, \`carryOverMarkdown\` is a light fresh start for the new active page (physical start ceiling: ${limits.forkCarryOverMaxTokens} tokens) — there is no need to copy the full previous page over. Write \`chapterSummary\` as 1–2 complete concise sentences (recommended <= ${DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS} tokens, with exact start/end dates and core event anchors) covering the full continuous time span from the end of the latest entry in \`archivedChapters\` (or, if no chapter is archived yet and you are creating Ch.1, starting from the earliest date/conversation recorded on the current active page) up through this seal, without omitting earlier history on the active page or repeating earlier chapters.`,
    `Objective meter reference: active page comfortable target ${limits.targetTokens} tokens | soft pressure watermark ${limits.softLimitTokens} tokens | physical safety valve ${limits.hardLimitTokens} tokens | new-page fork start limit ${limits.forkCarryOverMaxTokens} tokens | chapterSummary recommended <= ${DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS} tokens. All valid edits within ${limits.hardLimitTokens} tokens are accepted as-is; valid \`seal_and_fork\` transitions require \`carryOverMarkdown <= ${limits.forkCarryOverMaxTokens}\` tokens so each new page frees at least half of its growth headroom.`,
    "Check `meter` in the user payload for live `active_page`, `archived_index`, `total_projection`, `cold_store`, and `last_edit` readings, and check `archivedChapters` (recent archived chapters) to see what time span is already indexed.",
    "Priority-layer directives are managed separately by the system guardrail; you have no write access to them and need not duplicate them on the canvas.",
    "If `missedRecallCandidates` is present in the input, the user corrected or reiterated an older cold-store record not covered by the canvas: promote the relevant clue onto the active canvas and include its `nodeId` in `referencedNodeIdsToAdd`.",
  ];
  if (overSoftLimit) {
    lines.push(
      `[Capacity Meter Notice] The active working canvas page is currently above the soft pressure watermark (${limits.softLimitTokens} tokens; comfortable target ${limits.targetTokens} tokens; physical safety valve ${limits.hardLimitTokens} tokens; fork start limit ${limits.forkCarryOverMaxTokens} tokens). All full timestamped records remain safely preserved in the cold store; you may either reorganize the active page in place with \`rewrite\` or losslessly seal this page and start a light new page (<= ${limits.forkCarryOverMaxTokens} tokens) with \`seal_and_fork\`.`,
    );
  }
  return lines.join("\n");
}
