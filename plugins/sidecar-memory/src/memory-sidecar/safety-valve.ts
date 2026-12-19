import type { MemorySidecarRuntime } from "./runtime.js";
import type { CanvasSafetyValveApplyInput, SafetyValveApplyOutcome } from "./canvas-types.js";
import { runForkCarryOverSlimRetry } from "./fork-handoff.js";
import { runInPlaceShrinkRetries } from "./in-place-retry.js";
import {
  ForkHandoffPlanSchema,
  formatForkReceipt,
  selectRecentArchivedChapters,
} from "./schemas.js";
import { DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS } from "../working-canvas-manager.js";

/**
 * 落盘画布编辑，并在超限时执行口径清晰、两组独立计数的两级自救：
 *
 * 1. **直接命中**：
 *    - 常规编辑 `<= hardLimitTokens`：直接落盘；
 *    - 模型主动 `seal_and_fork` 且 `carryOverMarkdown <= forkCarryOverMaxTokens`：单事务原子封页开新页，计入 `voluntaryForkCount`，
 *      并在 `last_edit` 给出 `forked Ch.K (old -> new tokens, freed delta tokens)` 回执；
 *    - `duplicate_chapter_rejected`：防重守卫拦截同源快照/同哈希重复封章，返回 `intentionalNoOp` 与清晰回执；
 *    - `old_text_not_found`：返回 `replaceMiss`。
 * 2. **路径 A——主动 `seal_and_fork` 触发 `fork_carry_over_limit_exceeded`**：
 *    - 不计入原地收缩重试；直接进入 **1 次轻装精简重试（`chorus_canvas_fork`）**，
 *      将模型刚写的 `carryOverMarkdown` 草稿与精确超额量（`carry_over: X tokens, new_page_start_limit: Y tokens, over_by: Z tokens`）反馈给模型；
 *    - 计入 `safetyValveForkTriggered = 1`，重试成功则 `safetyValveForkRescued = 1`；仍超限则回滚零脏写并记为 `hardLimitRollback`。
 * 3. **路径 B——常规编辑触发 `hard_limit_exceeded`**：
 *    - 一级自救：最多 `maxInPlaceShrinkRetries`（默认 1）次原地收缩重试（`chorus_canvas_compaction`），
 *      每次实际调用累加 `inPlaceShrinkRetryTriggered += 1`；仅当原地收缩直接救回（含 `rewrite` 救回或模型在收缩重试中主动 `seal_and_fork` 成功）时累加对应救回计数；
 *    - 二级自救：若原地收缩重试仍超限且存在非空旧页，发起 **1 次安全阀翻页接管（`chorus_canvas_fork`）**，
 *      计入 `safetyValveForkTriggered += 1`；若翻页交接返回的 `carryOverMarkdown` 首次超过 `forkCarryOverMaxTokens`，
 *      给予最多 **1 次**带超限 `carryOverMarkdown` 草稿与精确超额量的轻装精简重试；
 *    - 成功则 `safetyValveForkRescued = 1`（恒满足 `rescued <= triggered`）；仍超限或解析失败则整体回滚零脏写并计入 `hardLimitRollback`。
 */
export async function applyCanvasWithSafetyValveRetry(
  runtime: MemorySidecarRuntime,
  input: CanvasSafetyValveApplyInput,
): Promise<SafetyValveApplyOutcome> {
  const first = runtime.canvasManager.applyEdits({
    sessionId: input.sessionId,
    edits: input.edits,
    referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
    triggerReason: input.triggerReason,
    triggerSeq: input.triggerSeq,
  });

  if (first.ok) {
    if (!first.changed) {
      return {
        outcome: "intentionalNoOp",
        changed: false,
        isCompact: false,
        forked: false,
        voluntaryForked: false,
        safetyValveForked: false,
        chapterCount: first.chapterCount,
        canvasVersion: first.snapshot.canvasVersion,
        prevTokens: first.prevTokens,
        nextTokens: first.nextTokens,
        inPlaceShrinkRetryTriggered: 0,
        inPlaceShrinkRetryRescued: 0,
        safetyValveForkTriggered: 0,
        safetyValveForkRescued: 0,
        receipt: `intentionalNoOp (unchanged at ${first.nextTokens} tokens)`,
      };
    }
    if (first.forked) {
      const chIdx = first.sealedChapter?.chapterIndex ?? first.chapterCount;
      return {
        outcome: "applied",
        changed: true,
        isCompact: false,
        forked: true,
        voluntaryForked: true,
        safetyValveForked: false,
        chapterCount: first.chapterCount,
        canvasVersion: first.snapshot.canvasVersion,
        prevTokens: first.prevTokens,
        nextTokens: first.nextTokens,
        inPlaceShrinkRetryTriggered: 0,
        inPlaceShrinkRetryRescued: 0,
        safetyValveForkTriggered: 0,
        safetyValveForkRescued: 0,
        receipt: formatForkReceipt(chIdx, first.prevTokens, first.nextTokens),
      };
    }
    return {
      outcome: "applied",
      changed: true,
      isCompact: first.isCompact,
      forked: false,
      voluntaryForked: false,
      safetyValveForked: false,
      chapterCount: first.chapterCount,
      canvasVersion: first.snapshot.canvasVersion,
      prevTokens: first.prevTokens,
      nextTokens: first.nextTokens,
      inPlaceShrinkRetryTriggered: 0,
      inPlaceShrinkRetryRescued: 0,
      safetyValveForkTriggered: 0,
      safetyValveForkRescued: 0,
      receipt: `applied (${first.prevTokens} -> ${first.nextTokens} tokens)`,
    };
  }

  if (first.reason === "old_text_not_found") {
    runtime.reportCanvasWarning(
      `Canvas edit rejected (replaceMiss): oldText not found in current active canvas page.`,
    );
    return {
      outcome: "replaceMiss",
      changed: false,
      isCompact: false,
      forked: false,
      voluntaryForked: false,
      safetyValveForked: false,
      chapterCount: input.existingChapters.length,
      canvasVersion: input.currentCanvasVersion,
      prevTokens: input.currentTokens,
      nextTokens: input.currentTokens,
      inPlaceShrinkRetryTriggered: 0,
      inPlaceShrinkRetryRescued: 0,
      safetyValveForkTriggered: 0,
      safetyValveForkRescued: 0,
      receipt: `replaceMiss (oldText not found in current active page; unchanged at ${input.currentTokens} tokens — use exact substring, rewrite, or seal_and_fork)`,
    };
  }

  if (first.reason === "duplicate_chapter_rejected") {
    runtime.reportCanvasWarning(
      `Canvas seal_and_fork rejected (duplicate_chapter_rejected by ${first.duplicateBy}, existing Ch.${first.existingChapterIndex}).`,
    );
    return {
      outcome: "intentionalNoOp",
      changed: false,
      isCompact: false,
      forked: false,
      voluntaryForked: false,
      safetyValveForked: false,
      chapterCount: input.existingChapters.length,
      canvasVersion: input.currentCanvasVersion,
      prevTokens: input.currentTokens,
      nextTokens: input.currentTokens,
      inPlaceShrinkRetryTriggered: 0,
      inPlaceShrinkRetryRescued: 0,
      safetyValveForkTriggered: 0,
      safetyValveForkRescued: 0,
      receipt: `duplicate_chapter_skipped (already archived as Ch.${first.existingChapterIndex}; unchanged at ${input.currentTokens} tokens)`,
    };
  }

  const limits = runtime.canvasManager.limits;
  const canCallLlm =
    runtime.llmClient !== undefined && !(runtime.extractionSignal?.aborted ?? false);

  // =========================================================================
  // 路径 A：模型主动 `seal_and_fork` 但 `carryOverMarkdown` 超过新页起步物理上限
  // 给予最多 1 次带超限草稿与精确超额量的轻装精简重试；不混计入原地收缩重试。
  // =========================================================================
  if (first.reason === "fork_carry_over_limit_exceeded") {
    if (!canCallLlm) {
      runtime.reportCanvasWarning(
        `Canvas seal_and_fork exceeded forkCarryOverMaxTokens (${first.proposedTokens}/${first.limitTokens}, over_by ${first.overByTokens}); rolled back.`,
      );
      return {
        outcome: "hardLimitRollback",
        changed: false,
        isCompact: false,
        forked: false,
        voluntaryForked: false,
        safetyValveForked: false,
        chapterCount: input.existingChapters.length,
        canvasVersion: input.currentCanvasVersion,
        prevTokens: input.currentTokens,
        nextTokens: input.currentTokens,
        inPlaceShrinkRetryTriggered: 0,
        inPlaceShrinkRetryRescued: 0,
        safetyValveForkTriggered: 0,
        safetyValveForkRescued: 0,
        receipt: `hardLimitRollback (carry_over ${first.proposedTokens} > fork_start_limit ${first.limitTokens}, over_by ${first.overByTokens}; rolled back to ${input.currentTokens} tokens)`,
      };
    }

    const slimRetry = await runForkCarryOverSlimRetry(runtime, {
      sessionId: input.sessionId,
      referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
      triggerSeq: input.triggerSeq,
      existingChapters: input.existingChapters,
      pageToSealMarkdown: input.currentCanvasMarkdown,
      latestTurnText: input.latestTurnText,
      actualBotSpokenText: input.actualBotSpokenText,
      overLimitCarryOverMarkdown: first.attemptedContent,
      attemptedChapterSummary: first.attemptedChapterSummary,
      proposedTokens: first.proposedTokens,
      limitTokens: first.limitTokens,
      overByTokens: first.overByTokens,
    });

    if (slimRetry.ok && slimRetry.changed) {
      const chIdx = slimRetry.sealedChapter?.chapterIndex ?? slimRetry.chapterCount;
      return {
        outcome: "applied",
        changed: true,
        isCompact: false,
        forked: slimRetry.forked,
        voluntaryForked: false,
        safetyValveForked: slimRetry.forked,
        chapterCount: slimRetry.chapterCount,
        canvasVersion: slimRetry.snapshot.canvasVersion,
        prevTokens: slimRetry.prevTokens,
        nextTokens: slimRetry.nextTokens,
        inPlaceShrinkRetryTriggered: 0,
        inPlaceShrinkRetryRescued: 0,
        safetyValveForkTriggered: 1,
        safetyValveForkRescued: 1,
        receipt: formatForkReceipt(
          chIdx,
          slimRetry.prevTokens,
          slimRetry.nextTokens,
          " [after light-start trim]",
        ),
      };
    }

    const lastProposed =
      !slimRetry.ok && slimRetry.reason === "fork_carry_over_limit_exceeded"
        ? slimRetry.proposedTokens
        : first.proposedTokens;
    runtime.reportCanvasWarning(
      `Canvas seal_and_fork light-start retry exhausted (last carry_over ${lastProposed}/${limits.forkCarryOverMaxTokens} tokens); rolled back with zero dirty chapters.`,
    );
    return {
      outcome: "hardLimitRollback",
      changed: false,
      isCompact: false,
      forked: false,
      voluntaryForked: false,
      safetyValveForked: false,
      chapterCount: input.existingChapters.length,
      canvasVersion: input.currentCanvasVersion,
      prevTokens: input.currentTokens,
      nextTokens: input.currentTokens,
      inPlaceShrinkRetryTriggered: 0,
      inPlaceShrinkRetryRescued: 0,
      safetyValveForkTriggered: 1,
      safetyValveForkRescued: 0,
      receipt: `hardLimitRollback (carry_over ${lastProposed} > fork_start_limit ${limits.forkCarryOverMaxTokens} after 1 light-start retry; rolled back to ${input.currentTokens} tokens)`,
    };
  }

  // =========================================================================
  // 路径 B：常规编辑触发 `hard_limit_exceeded`
  // =========================================================================
  if (!canCallLlm) {
    runtime.reportCanvasWarning(
      `Canvas edit exceeded hardLimitTokens (${first.currentTokens}/${first.hardLimitTokens}, over_by ${first.excessTokens}); rolled back.`,
    );
    return {
      outcome: "hardLimitRollback",
      changed: false,
      isCompact: false,
      forked: false,
      voluntaryForked: false,
      safetyValveForked: false,
      chapterCount: input.existingChapters.length,
      canvasVersion: input.currentCanvasVersion,
      prevTokens: input.currentTokens,
      nextTokens: input.currentTokens,
      inPlaceShrinkRetryTriggered: 0,
      inPlaceShrinkRetryRescued: 0,
      safetyValveForkTriggered: 0,
      safetyValveForkRescued: 0,
      receipt: `hardLimitRollback (proposed ${first.currentTokens} > safety_valve ${first.hardLimitTokens} tokens, over_by ${first.excessTokens}; rolled back to ${input.currentTokens} tokens)`,
    };
  }

  const inPlaceRetry = await runInPlaceShrinkRetries(runtime, input, {
    proposedContent: first.attemptedContent,
    proposedTokens: first.currentTokens,
    proposedChars: first.currentChars,
    excessTokens: first.excessTokens,
  });
  if (inPlaceRetry.outcome !== undefined) {
    return inPlaceRetry;
  }
  let proposedTokens = inPlaceRetry.proposedTokens;
  let excessTokens = inPlaceRetry.excessTokens;
  const inPlaceShrinkTriggered = inPlaceRetry.inPlaceShrinkTriggered;

  // =========================================================================
  // 二级自救：安全阀翻页接管（`chorus_canvas_fork`）
  // 独立计数 `safetyValveForkTriggered` / `safetyValveForkRescued`；
  // 若翻页交接首次返回的 `carryOverMarkdown` 超过 `forkCarryOverMaxTokens`，再给 1 次轻装精简重试。
  // =========================================================================
  const canForkCurrentPage = input.currentCanvasMarkdown.trim().length > 0;
  let safetyValveForkTriggered = 0;

  if (canForkCurrentPage && !(runtime.extractionSignal?.aborted ?? false)) {
    safetyValveForkTriggered = 1;
    const nextChapterIndex = input.existingChapters.length + 1;
    const recentChapters = selectRecentArchivedChapters(input.existingChapters);
    const forkMeterLine = `[safety_valve_fork] active_page_full (${input.currentTokens} tokens), over_limit_draft: ${proposedTokens} / ${limits.hardLimitTokens} tokens (over_by: ${excessTokens}) | sealing_as_chapter: Ch.${nextChapterIndex} | new_page_start_limit: ${limits.forkCarryOverMaxTokens} tokens`;

    try {
      const forkRaw = await runtime.llmClient!.generateStructured({
        profile: "sidecar_extract",
        systemPrompt: [
          `The current Active Working Canvas page is full and will be losslessly sealed as Chapter ${nextChapterIndex} (\`Ch.${nextChapterIndex}\`) in \`working_canvas_chapters\`, with its summary pinned automatically in the read-only \`Archived Chapters\` index at the top of the canvas. All raw timestamped turns also remain losslessly preserved in the cold store (\`memory_recall\`).`,
          forkMeterLine,
          `Output a single \`seal_and_fork\` edit with:`,
          `1. \`chapterSummary\`: 1–2 complete, concise sentences (recommended <= ${DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS} tokens, with exact start/end dates and core event anchors) covering the full continuous time span from the end of the latest entry in \`archivedChapters\` (or, if no chapter is archived yet and creating Ch.1, starting from the earliest date/conversation recorded on \`pageToSealMarkdown\`) up through this seal — never omit earlier history on \`pageToSealMarkdown\` or repeat earlier chapters.`,
          `2. \`carryOverMarkdown\`: a light fresh start for Page ${nextChapterIndex + 1} that MUST stay within the physical start ceiling of ${limits.forkCarryOverMaxTokens} tokens (at most half the page capacity so Page ${nextChapterIndex + 1} has room to grow). Do NOT copy the full previous page over — it is already archived in full.`,
          "Preserve the same language as the conversation.",
          'Return strictly valid JSON matching: {"canvasEdits":[{"op":"seal_and_fork","chapterSummary":"...","carryOverMarkdown":"..."}]}.',
        ].join("\n"),
        schema: ForkHandoffPlanSchema,
        schemaName: "chorus_canvas_fork",
        messages: [
          {
            role: "user",
            content: JSON.stringify({
              safetyValveForkMeter: forkMeterLine,
              nextChapterIndex,
              nextPageNumber: nextChapterIndex + 1,
              safetyValveTokens: limits.hardLimitTokens,
              forkCarryOverMaxTokens: limits.forkCarryOverMaxTokens,
              targetTokens: limits.targetTokens,
              overLimitDraftTokens: proposedTokens,
              overByTokens: excessTokens,
              ...(recentChapters.length > 0 ? { archivedChapters: recentChapters } : {}),
              pageToSealMarkdown: input.currentCanvasMarkdown,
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

      const forkPlan = ForkHandoffPlanSchema.parse(forkRaw);
      const forkApplied = runtime.canvasManager.applyEdits({
        sessionId: input.sessionId,
        edits: forkPlan.canvasEdits,
        referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
        triggerReason: "FORK",
        triggerSeq: input.triggerSeq,
      });

      if (forkApplied.ok && forkApplied.changed) {
        const chIdx = forkApplied.sealedChapter?.chapterIndex ?? forkApplied.chapterCount;
        return {
          outcome: "applied",
          changed: true,
          isCompact: false,
          forked: forkApplied.forked,
          voluntaryForked: false,
          safetyValveForked: forkApplied.forked,
          chapterCount: forkApplied.chapterCount,
          canvasVersion: forkApplied.snapshot.canvasVersion,
          prevTokens: forkApplied.prevTokens,
          nextTokens: forkApplied.nextTokens,
          inPlaceShrinkRetryTriggered: inPlaceShrinkTriggered,
          inPlaceShrinkRetryRescued: 0,
          safetyValveForkTriggered,
          safetyValveForkRescued: 1,
          receipt: formatForkReceipt(
            chIdx,
            forkApplied.prevTokens,
            forkApplied.nextTokens,
            " [safety_valve takeover]",
          ),
        };
      }

      // 若安全阀翻页交接返回的 carryOverMarkdown 依然超过 forkCarryOverMaxTokens，
      // 把刚写的草稿全文 + 精确超额量递回模型，再给 1 次轻装精简重试。
      if (
        !forkApplied.ok &&
        forkApplied.reason === "fork_carry_over_limit_exceeded" &&
        !(runtime.extractionSignal?.aborted ?? false)
      ) {
        proposedTokens = forkApplied.proposedTokens;
        excessTokens = forkApplied.overByTokens;
        const slimmed = await runForkCarryOverSlimRetry(runtime, {
          sessionId: input.sessionId,
          referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
          triggerSeq: input.triggerSeq,
          existingChapters: input.existingChapters,
          pageToSealMarkdown: input.currentCanvasMarkdown,
          latestTurnText: input.latestTurnText,
          actualBotSpokenText: input.actualBotSpokenText,
          overLimitCarryOverMarkdown: forkApplied.attemptedContent,
          attemptedChapterSummary: forkApplied.attemptedChapterSummary,
          proposedTokens: forkApplied.proposedTokens,
          limitTokens: forkApplied.limitTokens,
          overByTokens: forkApplied.overByTokens,
        });
        if (slimmed.ok && slimmed.changed) {
          const chIdx = slimmed.sealedChapter?.chapterIndex ?? slimmed.chapterCount;
          return {
            outcome: "applied",
            changed: true,
            isCompact: false,
            forked: slimmed.forked,
            voluntaryForked: false,
            safetyValveForked: slimmed.forked,
            chapterCount: slimmed.chapterCount,
            canvasVersion: slimmed.snapshot.canvasVersion,
            prevTokens: slimmed.prevTokens,
            nextTokens: slimmed.nextTokens,
            inPlaceShrinkRetryTriggered: inPlaceShrinkTriggered,
            inPlaceShrinkRetryRescued: 0,
            safetyValveForkTriggered,
            safetyValveForkRescued: 1,
            receipt: formatForkReceipt(
              chIdx,
              slimmed.prevTokens,
              slimmed.nextTokens,
              " [safety_valve takeover + light-start trim]",
            ),
          };
        }
        if (!slimmed.ok && slimmed.reason === "fork_carry_over_limit_exceeded") {
          proposedTokens = slimmed.proposedTokens;
          excessTokens = slimmed.overByTokens;
        }
      } else if (!forkApplied.ok && forkApplied.reason === "hard_limit_exceeded") {
        proposedTokens = forkApplied.currentTokens;
        excessTokens = forkApplied.excessTokens;
      }
    } catch (error) {
      runtime.reportExtractionError(error);
    }
  }

  runtime.reportCanvasWarning(
    `Canvas safety-valve retry + fork handoff exhausted (inPlaceRetries=${inPlaceShrinkTriggered}/${runtime.maxInPlaceShrinkRetries}, forkTriggered=${safetyValveForkTriggered}, last proposed ${proposedTokens}/${limits.hardLimitTokens} tokens); rolled back to previous snapshot with zero dirty chapters.`,
  );
  return {
    outcome: "hardLimitRollback",
    changed: false,
    isCompact: false,
    forked: false,
    voluntaryForked: false,
    safetyValveForked: false,
    chapterCount: input.existingChapters.length,
    canvasVersion: input.currentCanvasVersion,
    prevTokens: input.currentTokens,
    nextTokens: input.currentTokens,
    inPlaceShrinkRetryTriggered: inPlaceShrinkTriggered,
    inPlaceShrinkRetryRescued: 0,
    safetyValveForkTriggered,
    safetyValveForkRescued: 0,
    receipt: `hardLimitRollback (proposed ${proposedTokens} > limits after ${inPlaceShrinkTriggered} in-place retries + ${safetyValveForkTriggered} fork takeover; rolled back to ${input.currentTokens} tokens)`,
  };
}
