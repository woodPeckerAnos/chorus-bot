import type { WorkingCanvasChapter } from "@chorus-bot/contracts";
import {
  RECENT_ARCHIVED_CHAPTERS_CONTEXT_LIMIT,
  selectRecentArchivedChapters,
} from "../memory-sidecar.js";
import {
  DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS,
  type WorkingCanvasLimits,
} from "../working-canvas-manager.js";

/**
 * 构造挂载在完整稳定前缀**最末尾**的单条 `user` 整理消息。
 *
 * 严格遵循 Freehand 原则与 V2.1.3a/V2.2b 架构：
 * - 不修改任何 `system` 消息或历史消息，保证上游 Prompt Prefix-Cache 100% 命中父 Talker 热前缀；
 * - 不含任何语义删减规则清单或分类枚举，仅提供客观三口径 `[meter]`、当前活跃页本体、
 *   最近至多 6 条只读 `Archived Chapters` 目录、冷库节点数与显式 JSON 字段契约；
 * - V2.2b 修复两处确定性偏置：① 明确 `seal_and_fork` 封存的是当前活跃页承载的全部既有内容（及本次收尾进展），
 *   `chapterSummary` 必须覆盖从上一封存章终点（创建 `Ch.1` 时从当前活跃页最早日期/对话算起）至本次封存的完整连续时间跨度，
 *   消除 Epoch 1 错位蒸发；② 消除“每 Epoch 必翻页”偏置（活跃页空间充裕时优先原地维护）；
 *   ③ 显式透出 `chapterSummary` 客观预算（1–2 句完整短句，建议 `<= 110 tokens`，含精确起止日期与核心事件锚点）。
 */
export function buildForkConsolidationUserMessage(input: {
  readonly meterLine: string;
  readonly nowIso: string;
  readonly activePageMarkdown: string;
  readonly activePageTokens: number;
  readonly activePageChars: number;
  readonly archivedIndexTokens: number;
  readonly totalProjectionTokens: number;
  readonly archivedChapters: readonly WorkingCanvasChapter[];
  readonly coldStoreNodeCount: number;
  readonly lastEditReceipt: string;
  readonly limits: WorkingCanvasLimits;
  readonly overSoftLimit: boolean;
  readonly disableArchiveNodes: boolean;
}): string {
  const recentChapters = selectRecentArchivedChapters(
    input.archivedChapters,
    RECENT_ARCHIVED_CHAPTERS_CONTEXT_LIMIT,
  );
  const instructions = [
    "[INTERNAL MEMORY CONSOLIDATION — CACHE-SAFE FORK]",
    "You are performing an isolated background memory consolidation pass over the full conversation epoch shown above.",
    "Do NOT reply to the user as a chat turn. Your output is NEVER shown to the user and NEVER enters recentTurns.",
    "CRITICAL (Variant-A Cache Contract): Tool definitions (such as `bash`) are intentionally preserved in this request ONLY to maintain KV prefix cache alignment. You MUST NOT invoke or call ANY tool in this consolidation pass — output ONLY the required JSON object directly in plain text.",
    "Signal-vs-noise extraction rule: When the epoch above contains executive `bash` tool loops, distill ONLY durable human-bot conversation facts, verified conclusions, and `[BOT_SPOKE]` commitments into the working canvas, sealed chapters, and cold store. Ignore transient shell commands, exit codes, `[meter]` status lines, and `[ASYNC_DISPATCHED]` plumbing noise.",
    "Review the entire conversation history above holistically together with the current Active Working Canvas below, and maintain durable memory cleanly in the same language as the conversation.",
    input.meterLine,
    `Workspace & chapter archive architecture: the entire conversation epoch shown above has formally ended, and all verbatim timestamped turns have already been losslessly persisted into the immutable cold store (${input.coldStoreNodeCount} nodes, retrievable via memory_recall). If the current Active Working Canvas still has ample headroom (for example, well below the soft pressure watermark of ${input.limits.softLimitTokens} tokens), prefer maintaining it directly in place with \`replace\` / \`append\` / \`rewrite\` — you do NOT need to invoke \`seal_and_fork\` on every epoch; only call \`seal_and_fork\` when the page becomes crowded or a stage naturally concludes and needs fresh headroom. When you invoke \`seal_and_fork\`, it losslessly seals ALL existing content currently on the Active Working Canvas together with the developments being wrapped up now into \`working_canvas_chapters\` and pins its \`chapterSummary\` automatically in the read-only \`Archived Chapters\` index at the top of the canvas, then opens a clean new page. Therefore, \`chapterSummary\` MUST cover the complete continuous time span from the end of the latest entry in \`archivedChapters\` (or, if no chapter is archived yet and you are creating Ch.1, starting from the earliest date/conversation recorded on the current Active Working Canvas) up through this seal — NEVER summarize only the newly arrived epoch while omitting earlier history already on the active page. Keep \`chapterSummary\` to 1–2 complete, concise sentences (recommended <= ${DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS} tokens, with exact start/end dates and core event anchors) so it avoids truncation. Because sealed history is preserved in full in the chapter archive and cold store, developments from the sealed span can be absorbed into \`chapterSummary\` while keeping \`carryOverMarkdown\` as a light fresh start carrying only concise current core state and open threads (physical start ceiling: ${input.limits.forkCarryOverMaxTokens} tokens).`,
    `Objective limits: active page comfortable target ${input.limits.targetTokens} tokens | soft pressure watermark ${input.limits.softLimitTokens} tokens | physical safety valve ${input.limits.hardLimitTokens} tokens | new-page fork start limit ${input.limits.forkCarryOverMaxTokens} tokens | chapterSummary recommended <= ${DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS} tokens (1–2 complete concise sentences with exact start/end dates and core event anchors).`,
    ...(input.overSoftLimit
      ? [
          `[Capacity Meter Notice] The active working canvas page is above the soft pressure watermark (${input.limits.softLimitTokens} tokens). You may reorganize in place with \`rewrite\` or losslessly seal this page and start a light new page (<= ${input.limits.forkCarryOverMaxTokens} tokens) with \`seal_and_fork\`.`,
        ]
      : []),
    input.disableArchiveNodes
      ? "Note: verbatim cold-store archival is handled separately for this run; leave `archiveNodes` as `[]` and focus on `canvasEdits` and `annotateNodes`."
      : "Never fabricate facts: every `archiveNodes[i].evidenceQuote` must be a verbatim contiguous substring of a user message above.",
    "Output ONLY one valid JSON object at the end of your response matching this exact schema (do NOT rename keys):",
    `\`\`\`json\n{"canvasEdits":[{"op":"append","newText":"..."} | {"op":"replace","oldText":"exact substring from currentCanvas.markdown","newText":"..."} | {"op":"rewrite","content":"full reorganized active-page markdown"} | {"op":"seal_and_fork","chapterSummary":"1-2 complete concise sentences (recommended <= ${DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS} tokens) with exact start/end dates and core event anchors covering the full continuous span from the end of the last archived chapter (or earliest date on currentCanvas for Ch.1) through this seal","carryOverMarkdown":"light fresh active-page start (<= fork_start_limit tokens)"}],"referencedNodeIdsToAdd":[],"archiveNodes":[],"annotateNodes":[{"targetNodeId":"existingNodeId","note":"evolution/clarification note"}]}\n\`\`\``,
    "Current memory state payload:",
    JSON.stringify({
      meter: input.meterLine,
      sessionTimestamp: input.nowIso,
      coldStoreNodeCount: input.coldStoreNodeCount,
      archivedChapterCount: input.archivedChapters.length,
      archivedIndexTokens: input.archivedIndexTokens,
      totalProjectionTokens: input.totalProjectionTokens,
      lastEditReceipt: input.lastEditReceipt,
      ...(recentChapters.length > 0 ? { archivedChapters: recentChapters } : {}),
      currentCanvas: {
        pageNumber: input.archivedChapters.length + 1,
        markdown: input.activePageMarkdown,
        activePageTokens: input.activePageTokens,
        charCount: input.activePageChars,
        remainingSafetyValveTokens: Math.max(
          0,
          input.limits.hardLimitTokens - input.activePageTokens,
        ),
        targetTokens: input.limits.targetTokens,
        softLimitTokens: input.limits.softLimitTokens,
        hardLimitTokens: input.limits.hardLimitTokens,
        forkCarryOverMaxTokens: input.limits.forkCarryOverMaxTokens,
        overSoftLimit: input.overSoftLimit,
      },
    }),
  ];
  return instructions.join("\n\n");
}
