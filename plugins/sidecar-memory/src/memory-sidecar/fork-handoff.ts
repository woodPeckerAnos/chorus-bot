import type { WorkingCanvasChapter } from "@chorus-bot/contracts";
import type { MemorySidecarRuntime } from "./runtime.js";
import { ForkHandoffPlanSchema, selectRecentArchivedChapters } from "./schemas.js";
import {
  DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS,
  type ApplyCanvasEditsResult,
} from "../working-canvas-manager.js";

export interface ForkCarryOverSlimRetryInput {
  readonly sessionId: string;
  readonly referencedNodeIdsToAdd: readonly string[];
  readonly triggerSeq: number;
  readonly existingChapters: readonly WorkingCanvasChapter[];
  readonly pageToSealMarkdown: string;
  readonly latestTurnText: string;
  readonly actualBotSpokenText: string;
  readonly overLimitCarryOverMarkdown: string;
  readonly attemptedChapterSummary: string;
  readonly proposedTokens: number;
  readonly limitTokens: number;
  readonly overByTokens: number;
}

/**
 * 轻装精简重试（最多 1 次）：
 * 当 `seal_and_fork` 的 `carryOverMarkdown` 超过物理新页起步上限 `forkCarryOverMaxTokens` 时，
 * 直接把模型刚写的 `carryOverMarkdown` 草稿全文连同精确超额量递回模型，让模型将其压缩至起步上限以内。
 */
export async function runForkCarryOverSlimRetry(
  runtime: MemorySidecarRuntime,
  input: ForkCarryOverSlimRetryInput,
): Promise<ApplyCanvasEditsResult> {
  const limits = runtime.canvasManager.limits;
  const nextChapterIndex = input.existingChapters.length + 1;
  const recentChapters = selectRecentArchivedChapters(input.existingChapters);
  const slimMeterLine = `[fork_start_limit] carry_over: ${input.proposedTokens} tokens, new_page_start_limit: ${input.limitTokens} tokens, over_by: ${input.overByTokens} tokens | sealing_as_chapter: Ch.${nextChapterIndex}`;

  try {
    const raw = await runtime.llmClient!.generateStructured({
      profile: "sidecar_extract",
      systemPrompt: [
        "Your `seal_and_fork` `carryOverMarkdown` draft exceeded the physical new-page start ceiling and was rolled back.",
        slimMeterLine,
        `The old page is losslessly archived in \`working_canvas_chapters\` (its summary is pinned in the read-only \`Archived Chapters\` index) and all raw turns remain in the cold store. Condense \`overLimitCarryOverMarkdown\` into a light fresh start for Page ${nextChapterIndex + 1} that fits strictly within ${input.limitTokens} tokens (aiming below ~${Math.floor(input.limitTokens * 0.8)} tokens leaves generous room for upcoming sessions).`,
        `Keep \`chapterSummary\` to 1–2 complete, concise sentences (recommended <= ${DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS} tokens, with exact start/end dates and core event anchors) covering the full continuous time span from the end of the latest entry in \`archivedChapters\` (or, when creating Ch.1 with no prior archived chapter, starting from the earliest date/conversation recorded on the sealed active page) up through this seal.`,
        "Preserve the same language as the draft.",
        'Return strictly valid JSON matching: {"canvasEdits":[{"op":"seal_and_fork","chapterSummary":"...","carryOverMarkdown":"..."}]}.',
      ].join("\n"),
      schema: ForkHandoffPlanSchema,
      schemaName: "chorus_canvas_fork",
      messages: [
        {
          role: "user",
          content: JSON.stringify({
            forkStartLimitMeter: slimMeterLine,
            nextChapterIndex,
            nextPageNumber: nextChapterIndex + 1,
            proposedCarryOverTokens: input.proposedTokens,
            newPageStartLimitTokens: input.limitTokens,
            overByTokens: input.overByTokens,
            ...(recentChapters.length > 0 ? { archivedChapters: recentChapters } : {}),
            attemptedChapterSummary: input.attemptedChapterSummary,
            overLimitCarryOverMarkdown: input.overLimitCarryOverMarkdown,
            latestTurnText: input.latestTurnText,
            ...(input.actualBotSpokenText.trim().length > 0
              ? { actualBotSpokenText: input.actualBotSpokenText }
              : {}),
          }),
        },
      ],
      temperature: 0,
      maxOutputTokens: Math.max(4_096, limits.hardLimitTokens * 2),
      disableReasoning: true,
      ...(runtime.extractionSignal !== undefined ? { signal: runtime.extractionSignal } : {}),
    });

    const plan = ForkHandoffPlanSchema.parse(raw);
    return runtime.canvasManager.applyEdits({
      sessionId: input.sessionId,
      edits: plan.canvasEdits,
      referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
      triggerReason: "FORK",
      triggerSeq: input.triggerSeq,
    });
  } catch (error) {
    runtime.reportExtractionError(error);
    return {
      ok: false as const,
      reason: "fork_carry_over_limit_exceeded" as const,
      proposedTokens: input.proposedTokens,
      limitTokens: input.limitTokens,
      overByTokens: input.overByTokens,
      currentChars: Array.from(input.overLimitCarryOverMarkdown).length,
      attemptedContent: input.overLimitCarryOverMarkdown,
      attemptedChapterSummary: input.attemptedChapterSummary,
    };
  }
}
