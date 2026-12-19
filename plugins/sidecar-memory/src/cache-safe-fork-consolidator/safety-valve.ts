import type { WorkingCanvasChapter } from "@chorus-bot/contracts";
import type { LlmMessage } from "@chorus-bot/llm";
import {
  CompactionPlanSchema,
  ForkHandoffPlanSchema,
  formatForkReceipt,
  type AutonomousMemoryPlan,
} from "../memory-sidecar.js";
import type { CanvasEditOutcome } from "../types.js";
import {
  DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS,
  type WorkingCanvasManager,
} from "../working-canvas-manager.js";
import { extractTrailingJsonWithSchema } from "./json.js";

/** `applyCanvasWithSafetyValve` 需要的管理器与观测回调集合。 */
export interface CacheSafeForkSafetyValveHost {
  readonly canvasManager: WorkingCanvasManager;
  readonly maxForkRetries: number;
  readonly maxInPlaceShrinkRetries: number;
  readonly epochForkCarryOverFallbackTokens: number;
  readonly reportExtractionError: (error: unknown) => void;
  readonly reportCanvasWarning: (warning: string) => void;
}

/**
 * 复用 V2.1.3a 画布安全阀两级自救，同时让重试继续沿着同一个 Fork 热前缀末尾追加反馈消息：
 * - 路径 A（`fork_carry_over_limit_exceeded`）：最多 1 次轻装精简重试；
 * - 路径 B（`hard_limit_exceeded`）：最多 `maxInPlaceShrinkRetries` 次原地收缩重试 → 1 次安全阀翻页接管（含最多 1 次轻装重试）；
 * - 仍超限时 Fail-Closed 整体回滚，SQLite 零脏写。
 */
export async function applyCanvasWithSafetyValve(
  host: CacheSafeForkSafetyValveHost,
  input: {
    readonly sessionId: string;
    readonly edits: AutonomousMemoryPlan["canvasEdits"];
    readonly referencedNodeIdsToAdd: readonly string[];
    readonly triggerReason: string;
    readonly triggerSeq: number;
    readonly currentCanvasMarkdown: string;
    readonly currentCanvasVersion: number;
    readonly currentTokens: number;
    readonly existingChapters: readonly WorkingCanvasChapter[];
    readonly baseTrailing: readonly LlmMessage[];
    readonly invokeForkStream: (trailingMessages: readonly LlmMessage[]) => Promise<string>;
    readonly signal?: AbortSignal;
  },
) {
  const first = host.canvasManager.applyEdits({
    sessionId: input.sessionId,
    edits: input.edits,
    referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
    triggerReason: input.triggerReason,
    triggerSeq: input.triggerSeq,
  });

  if (first.ok) {
    if (!first.changed) {
      return {
        outcome: "intentionalNoOp" as CanvasEditOutcome,
        changed: false,
        isCompact: false,
        forked: false,
        voluntaryForked: false,
        safetyValveForked: false,
        chapterCount: first.chapterCount,
        canvasVersion: first.snapshot.canvasVersion,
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
        outcome: "applied" as CanvasEditOutcome,
        changed: true,
        isCompact: false,
        forked: true,
        voluntaryForked: true,
        safetyValveForked: false,
        chapterCount: first.chapterCount,
        canvasVersion: first.snapshot.canvasVersion,
        inPlaceShrinkRetryTriggered: 0,
        inPlaceShrinkRetryRescued: 0,
        safetyValveForkTriggered: 0,
        safetyValveForkRescued: 0,
        receipt: formatForkReceipt(chIdx, first.prevTokens, first.nextTokens),
      };
    }
    return {
      outcome: "applied" as CanvasEditOutcome,
      changed: true,
      isCompact: first.isCompact,
      forked: false,
      voluntaryForked: false,
      safetyValveForked: false,
      chapterCount: first.chapterCount,
      canvasVersion: first.snapshot.canvasVersion,
      inPlaceShrinkRetryTriggered: 0,
      inPlaceShrinkRetryRescued: 0,
      safetyValveForkTriggered: 0,
      safetyValveForkRescued: 0,
      receipt: `applied (${first.prevTokens} -> ${first.nextTokens} tokens)`,
    };
  }

  if (first.reason === "old_text_not_found") {
    host.reportCanvasWarning(
      "Fork canvas edit rejected (replaceMiss): oldText not found in current active page.",
    );
    return {
      outcome: "replaceMiss" as CanvasEditOutcome,
      changed: false,
      isCompact: false,
      forked: false,
      voluntaryForked: false,
      safetyValveForked: false,
      chapterCount: input.existingChapters.length,
      canvasVersion: input.currentCanvasVersion,
      inPlaceShrinkRetryTriggered: 0,
      inPlaceShrinkRetryRescued: 0,
      safetyValveForkTriggered: 0,
      safetyValveForkRescued: 0,
      receipt: `replaceMiss (oldText not found in current active page; unchanged at ${input.currentTokens} tokens)`,
    };
  }

  if (first.reason === "duplicate_chapter_rejected") {
    host.reportCanvasWarning(
      `Fork seal_and_fork rejected (duplicate_chapter_rejected by ${first.duplicateBy}, existing Ch.${first.existingChapterIndex}).`,
    );
    return {
      outcome: "intentionalNoOp" as CanvasEditOutcome,
      changed: false,
      isCompact: false,
      forked: false,
      voluntaryForked: false,
      safetyValveForked: false,
      chapterCount: input.existingChapters.length,
      canvasVersion: input.currentCanvasVersion,
      inPlaceShrinkRetryTriggered: 0,
      inPlaceShrinkRetryRescued: 0,
      safetyValveForkTriggered: 0,
      safetyValveForkRescued: 0,
      receipt: `duplicate_chapter_skipped (already archived as Ch.${first.existingChapterIndex}; unchanged at ${input.currentTokens} tokens)`,
    };
  }

  const limits = host.canvasManager.limits;
  /**
   * 大跨度 Epoch `seal_and_fork` 轻装精简重试循环（V2.2a）：
   * - 最多执行 `maxForkRetries`（默认 2）次原地精简，每次携带上一版超限草稿全文与精确 `overByTokens`；
   * - 反馈明确客观架构事实：整段 Epoch 已完结且原文已无损沉入冷库，刚结束 Epoch 进展可归入 `chapterSummary`，
   *   新页 `carryOverMarkdown` 仅需保留当前核心状态与未完结线索轻装起步；
   * - 第 1 次轻装重试仍严格校验 `<= forkCarryOverMaxTokens (1000)`；
   * - 仅在第 2 次（末次）轻装重试返回时允许 `<= epochForkCarryOverFallbackTokens (默认 softLimitTokens = 1200)` 落盘，
   *   避免擦边球导致整段 5-Session 画布更新蒸发；若仍超过兜底线或 `hardLimitTokens`，依然严格 Fail-Closed 回滚。
   */
  const runLightStartTrimLoop = async (params: {
    readonly trailing: readonly LlmMessage[];
    readonly proposedTokens: number;
    readonly limitTokens: number;
    readonly overByTokens: number;
    readonly overLimitCarryOverMarkdown: string;
    readonly attemptedChapterSummary: string;
  }) => {
    const nextChapterIndex = input.existingChapters.length + 1;
    let currentTrailing: LlmMessage[] = [...params.trailing];
    let currentProposedTokens = params.proposedTokens;
    let currentOverByTokens = params.overByTokens;
    let currentDraft = params.overLimitCarryOverMarkdown;
    let currentSummary = params.attemptedChapterSummary;

    for (let attempt = 1; attempt <= host.maxForkRetries; attempt += 1) {
      if (input.signal?.aborted) break;
      const targetLimitTokens = limits.forkCarryOverMaxTokens;
      // V2.2b：轻装重试反馈同步明确完整连续时间跨度（上一章终点或 Ch.1 时从当前活跃页最早日期算起）与 chapterSummary <= 110 tokens 预算。
      const feedback = [
        `[fork_start_limit] carry_over: ${currentProposedTokens} tokens, new_page_start_limit: ${targetLimitTokens} tokens, over_by: ${currentOverByTokens} tokens (attempt ${attempt}/${host.maxForkRetries}) | sealing_as_chapter: Ch.${nextChapterIndex}`,
        `Your \`seal_and_fork\` \`carryOverMarkdown\` exceeded the physical new-page start ceiling (${targetLimitTokens} tokens) and was rolled back. Remember: the entire conversation epoch above has formally ended and all raw turns are already losslessly preserved in the cold store. \`seal_and_fork\` seals all existing content on the current Active Working Canvas plus the developments being wrapped up now as Ch.${nextChapterIndex}, so finished developments can be absorbed into \`chapterSummary\` — you do NOT need to copy multi-session history into \`carryOverMarkdown\`. Condense \`carryOverMarkdown\` into a light fresh start carrying only concise current core state and open threads, strictly within ${targetLimitTokens} tokens (aiming below ~${Math.floor(targetLimitTokens * 0.8)} tokens). Write \`chapterSummary\` as 1–2 complete, concise sentences (recommended <= ${DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS} tokens, with exact start/end dates and core event anchors) covering the complete continuous time span from the end of the latest entry in \`archivedChapters\` (or, when creating Ch.1 with no prior archived chapter, starting from the earliest date/conversation recorded on the current Active Working Canvas) up through this seal — never omit earlier history already on the active page.`,
        'Output ONLY one valid JSON object: {"canvasEdits":[{"op":"seal_and_fork","chapterSummary":"...","carryOverMarkdown":"..."}]}',
        JSON.stringify({
          attemptedChapterSummary: currentSummary,
          overLimitCarryOverMarkdown: currentDraft,
        }),
      ].join("\n\n");

      const reply = await input.invokeForkStream([
        ...currentTrailing,
        { role: "user", content: feedback },
      ]);
      currentTrailing = [
        ...currentTrailing,
        { role: "user", content: feedback },
        { role: "assistant", content: reply },
      ];
      const parsed = extractTrailingJsonWithSchema(reply, ForkHandoffPlanSchema);
      // 仅在末次轻装重试（且至少为第 2 次重试）启用 Epoch 专属物理兜底起步线（默认 softLimitTokens = 1200）；
      // 首轮与第 1 次轻装重试依然严格校验 `<= forkCarryOverMaxTokens (1000)`。
      const useEpochFallbackLimit = attempt === host.maxForkRetries && attempt >= 2;
      const applied = host.canvasManager.applyEdits({
        sessionId: input.sessionId,
        edits: parsed.canvasEdits,
        referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
        triggerReason: "FORK",
        triggerSeq: input.triggerSeq,
        ...(useEpochFallbackLimit
          ? { forkCarryOverLimitOverrideTokens: host.epochForkCarryOverFallbackTokens }
          : {}),
      });

      if (applied.ok) {
        return {
          applied,
          attempt,
          usedFallbackCeiling:
            useEpochFallbackLimit && applied.nextTokens > limits.forkCarryOverMaxTokens,
          lastProposedTokens: applied.nextTokens,
        } as const;
      }
      if (applied.reason === "fork_carry_over_limit_exceeded") {
        currentProposedTokens = applied.proposedTokens;
        currentOverByTokens = Math.max(1, applied.proposedTokens - limits.forkCarryOverMaxTokens);
        currentDraft = applied.attemptedContent;
        currentSummary = applied.attemptedChapterSummary;
        continue;
      }
      // 其他非起步上限拒写（如 duplicate_chapter_rejected / hard_limit_exceeded）直接结束重试循环。
      return {
        applied,
        attempt,
        usedFallbackCeiling: false,
        lastProposedTokens: currentProposedTokens,
      } as const;
    }

    return {
      applied: undefined,
      attempt: host.maxForkRetries,
      usedFallbackCeiling: false,
      lastProposedTokens: currentProposedTokens,
    } as const;
  };

  // 路径 A：主动 `seal_and_fork` 超过 `forkCarryOverMaxTokens` → 最多 `maxForkRetries`（默认 2）次轻装重试。
  if (first.reason === "fork_carry_over_limit_exceeded") {
    let lastProposed = first.proposedTokens;
    try {
      const trimResult = await runLightStartTrimLoop({
        trailing: input.baseTrailing,
        proposedTokens: first.proposedTokens,
        limitTokens: first.limitTokens,
        overByTokens: first.overByTokens,
        overLimitCarryOverMarkdown: first.attemptedContent,
        attemptedChapterSummary: first.attemptedChapterSummary,
      });
      lastProposed = trimResult.lastProposedTokens;
      if (trimResult.applied?.ok && trimResult.applied.changed) {
        const slimmed = trimResult.applied;
        const chIdx = slimmed.sealedChapter?.chapterIndex ?? slimmed.chapterCount;
        const tag = trimResult.usedFallbackCeiling
          ? ` [after light-start trim #${trimResult.attempt}, epoch fallback <= ${host.epochForkCarryOverFallbackTokens}]`
          : ` [after light-start trim #${trimResult.attempt}]`;
        return {
          outcome: "applied" as CanvasEditOutcome,
          changed: true,
          isCompact: false,
          forked: slimmed.forked,
          voluntaryForked: false,
          safetyValveForked: slimmed.forked,
          chapterCount: slimmed.chapterCount,
          canvasVersion: slimmed.snapshot.canvasVersion,
          inPlaceShrinkRetryTriggered: 0,
          inPlaceShrinkRetryRescued: 0,
          safetyValveForkTriggered: 1,
          safetyValveForkRescued: 1,
          receipt: formatForkReceipt(chIdx, slimmed.prevTokens, slimmed.nextTokens, tag),
        };
      }
    } catch (error) {
      host.reportExtractionError(error);
    }

    host.reportCanvasWarning(
      `Fork seal_and_fork light-start retries exhausted (${host.maxForkRetries} attempts, last carry_over ${lastProposed}, start_limit ${first.limitTokens}, fallback ${host.epochForkCarryOverFallbackTokens}); rolled back.`,
    );
    return {
      outcome: "hardLimitRollback" as CanvasEditOutcome,
      changed: false,
      isCompact: false,
      forked: false,
      voluntaryForked: false,
      safetyValveForked: false,
      chapterCount: input.existingChapters.length,
      canvasVersion: input.currentCanvasVersion,
      inPlaceShrinkRetryTriggered: 0,
      inPlaceShrinkRetryRescued: 0,
      safetyValveForkTriggered: 1,
      safetyValveForkRescued: 0,
      receipt: `hardLimitRollback (carry_over ${lastProposed} > limits ${first.limitTokens}/${host.epochForkCarryOverFallbackTokens} after ${host.maxForkRetries} light-start retries; rolled back to ${input.currentTokens} tokens)`,
    };
  }

  // 路径 B：常规编辑超过 `hardLimitTokens` → 一级原地收缩重试 → 二级安全阀翻页接管（含最多 1 次轻装重试）。
  let trailing: LlmMessage[] = [...input.baseTrailing];
  let proposedContent = first.attemptedContent;
  let proposedTokens = first.currentTokens;
  let excessTokens = first.excessTokens;
  let inPlaceShrinkTriggered = 0;

  for (let attempt = 1; attempt <= host.maxInPlaceShrinkRetries; attempt += 1) {
    if (input.signal?.aborted) break;
    inPlaceShrinkTriggered += 1;
    const feedback = [
      `[safety_valve] proposed: ${proposedTokens} tokens, safety_valve: ${limits.hardLimitTokens} tokens, over_by: ${excessTokens} tokens (attempt ${attempt}/${host.maxInPlaceShrinkRetries})`,
      `Condense your proposed active page in place with \`rewrite\` below ${limits.hardLimitTokens} tokens (target ~${limits.targetTokens} tokens), OR use \`seal_and_fork\` with a light fresh \`carryOverMarkdown\` (<= ${limits.forkCarryOverMaxTokens} tokens).`,
      'Output ONLY one valid JSON object: {"canvasEdits":[{"op":"rewrite","content":"..."}]} or {"canvasEdits":[{"op":"seal_and_fork","chapterSummary":"...","carryOverMarkdown":"..."}]}',
    ].join("\n\n");

    try {
      const reply = await input.invokeForkStream([
        ...trailing,
        { role: "user", content: feedback },
      ]);
      trailing = [
        ...trailing,
        { role: "user", content: feedback },
        { role: "assistant", content: reply },
      ];
      const retryPlan = extractTrailingJsonWithSchema(reply, CompactionPlanSchema);
      const retried = host.canvasManager.applyEdits({
        sessionId: input.sessionId,
        edits: retryPlan.canvasEdits,
        referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
        triggerReason: "COMPACT",
        triggerSeq: input.triggerSeq,
      });

      if (retried.ok) {
        if (!retried.changed) {
          return {
            outcome: "intentionalNoOp" as CanvasEditOutcome,
            changed: false,
            isCompact: false,
            forked: false,
            voluntaryForked: false,
            safetyValveForked: false,
            chapterCount: retried.chapterCount,
            canvasVersion: retried.snapshot.canvasVersion,
            inPlaceShrinkRetryTriggered: inPlaceShrinkTriggered,
            inPlaceShrinkRetryRescued: 1,
            safetyValveForkTriggered: 0,
            safetyValveForkRescued: 0,
            receipt: `intentionalNoOp (unchanged at ${retried.nextTokens} tokens after safety_valve retry #${attempt})`,
          };
        }
        if (retried.forked) {
          const chIdx = retried.sealedChapter?.chapterIndex ?? retried.chapterCount;
          return {
            outcome: "applied" as CanvasEditOutcome,
            changed: true,
            isCompact: false,
            forked: true,
            voluntaryForked: false,
            safetyValveForked: true,
            chapterCount: retried.chapterCount,
            canvasVersion: retried.snapshot.canvasVersion,
            inPlaceShrinkRetryTriggered: inPlaceShrinkTriggered,
            inPlaceShrinkRetryRescued: 0,
            safetyValveForkTriggered: 1,
            safetyValveForkRescued: 1,
            receipt: formatForkReceipt(
              chIdx,
              retried.prevTokens,
              retried.nextTokens,
              ` [safety_valve retry #${attempt}]`,
            ),
          };
        }
        return {
          outcome: "applied" as CanvasEditOutcome,
          changed: true,
          isCompact: true,
          forked: false,
          voluntaryForked: false,
          safetyValveForked: false,
          chapterCount: retried.chapterCount,
          canvasVersion: retried.snapshot.canvasVersion,
          inPlaceShrinkRetryTriggered: inPlaceShrinkTriggered,
          inPlaceShrinkRetryRescued: 1,
          safetyValveForkTriggered: 0,
          safetyValveForkRescued: 0,
          receipt: `applied (${retried.prevTokens} -> ${retried.nextTokens} tokens, rescued on safety_valve retry #${attempt})`,
        };
      }

      if (retried.reason === "hard_limit_exceeded") {
        proposedContent = retried.attemptedContent;
        proposedTokens = retried.currentTokens;
        excessTokens = retried.excessTokens;
      } else if (retried.reason === "fork_carry_over_limit_exceeded") {
        proposedContent = retried.attemptedContent;
        proposedTokens = retried.proposedTokens;
        excessTokens = retried.overByTokens;
      }
    } catch (error) {
      host.reportExtractionError(error);
    }
  }

  // 二级自救：安全阀翻页接管
  let safetyValveForkTriggered = 0;
  if (input.currentCanvasMarkdown.trim().length > 0 && !(input.signal?.aborted ?? false)) {
    safetyValveForkTriggered = 1;
    const nextChapterIndex = input.existingChapters.length + 1;
    // V2.2b：安全阀翻页接管同步强调覆盖当前活跃页全部既有历史（含 Ch.1 最早日期）与 chapterSummary 预算。
    const feedback = [
      `[safety_valve_fork] active_page_full (${input.currentTokens} tokens), over_limit_draft: ${proposedTokens}/${limits.hardLimitTokens} tokens (over_by: ${excessTokens}) | sealing_as_chapter: Ch.${nextChapterIndex} | new_page_start_limit: ${limits.forkCarryOverMaxTokens} tokens`,
      `The entire conversation epoch above has formally ended and all raw turns are losslessly preserved in the cold store. Seal ALL existing content on the current active page (\`pageToSealMarkdown\`) together with the developments being wrapped up now as Ch.${nextChapterIndex} (absorbing finished developments into \`chapterSummary\`) and start Page ${nextChapterIndex + 1} with a light fresh \`carryOverMarkdown\` carrying only concise current core state and open threads, strictly <= ${limits.forkCarryOverMaxTokens} tokens. Write \`chapterSummary\` as 1–2 complete, concise sentences (recommended <= ${DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS} tokens, with exact start/end dates and core event anchors) covering the complete continuous time span from the end of the latest entry in \`archivedChapters\` (or, when creating Ch.1 with no prior archived chapter, starting from the earliest date/conversation recorded on \`pageToSealMarkdown\`) up through this seal — never omit earlier history on the active page.`,
      'Output ONLY one valid JSON object: {"canvasEdits":[{"op":"seal_and_fork","chapterSummary":"...","carryOverMarkdown":"..."}]}',
      JSON.stringify({
        pageToSealMarkdown: input.currentCanvasMarkdown,
        overLimitDraftMarkdown: proposedContent,
      }),
    ].join("\n\n");

    try {
      const reply = await input.invokeForkStream([
        ...trailing,
        { role: "user", content: feedback },
      ]);
      trailing = [
        ...trailing,
        { role: "user", content: feedback },
        { role: "assistant", content: reply },
      ];
      const forkPlan = extractTrailingJsonWithSchema(reply, ForkHandoffPlanSchema);
      const forkApplied = host.canvasManager.applyEdits({
        sessionId: input.sessionId,
        edits: forkPlan.canvasEdits,
        referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
        triggerReason: "FORK",
        triggerSeq: input.triggerSeq,
      });

      if (forkApplied.ok && forkApplied.changed) {
        const chIdx = forkApplied.sealedChapter?.chapterIndex ?? forkApplied.chapterCount;
        return {
          outcome: "applied" as CanvasEditOutcome,
          changed: true,
          isCompact: false,
          forked: forkApplied.forked,
          voluntaryForked: false,
          safetyValveForked: forkApplied.forked,
          chapterCount: forkApplied.chapterCount,
          canvasVersion: forkApplied.snapshot.canvasVersion,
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

      if (
        !forkApplied.ok &&
        forkApplied.reason === "fork_carry_over_limit_exceeded" &&
        !(input.signal?.aborted ?? false)
      ) {
        const trimResult = await runLightStartTrimLoop({
          trailing,
          proposedTokens: forkApplied.proposedTokens,
          limitTokens: forkApplied.limitTokens,
          overByTokens: forkApplied.overByTokens,
          overLimitCarryOverMarkdown: forkApplied.attemptedContent,
          attemptedChapterSummary: forkApplied.attemptedChapterSummary,
        });
        if (trimResult.applied?.ok && trimResult.applied.changed) {
          const slimmed = trimResult.applied;
          const chIdx = slimmed.sealedChapter?.chapterIndex ?? slimmed.chapterCount;
          const tag = trimResult.usedFallbackCeiling
            ? ` [safety_valve takeover + light-start trim #${trimResult.attempt}, epoch fallback <= ${host.epochForkCarryOverFallbackTokens}]`
            : ` [safety_valve takeover + light-start trim #${trimResult.attempt}]`;
          return {
            outcome: "applied" as CanvasEditOutcome,
            changed: true,
            isCompact: false,
            forked: slimmed.forked,
            voluntaryForked: false,
            safetyValveForked: slimmed.forked,
            chapterCount: slimmed.chapterCount,
            canvasVersion: slimmed.snapshot.canvasVersion,
            inPlaceShrinkRetryTriggered: inPlaceShrinkTriggered,
            inPlaceShrinkRetryRescued: 0,
            safetyValveForkTriggered,
            safetyValveForkRescued: 1,
            receipt: formatForkReceipt(chIdx, slimmed.prevTokens, slimmed.nextTokens, tag),
          };
        }
      }
    } catch (error) {
      host.reportExtractionError(error);
    }
  }

  host.reportCanvasWarning(
    `Fork canvas safety-valve exhausted (inPlaceRetries=${inPlaceShrinkTriggered}/${host.maxInPlaceShrinkRetries}, forkTriggered=${safetyValveForkTriggered}); rolled back with zero dirty chapters.`,
  );
  return {
    outcome: "hardLimitRollback" as CanvasEditOutcome,
    changed: false,
    isCompact: false,
    forked: false,
    voluntaryForked: false,
    safetyValveForked: false,
    chapterCount: input.existingChapters.length,
    canvasVersion: input.currentCanvasVersion,
    inPlaceShrinkRetryTriggered: inPlaceShrinkTriggered,
    inPlaceShrinkRetryRescued: 0,
    safetyValveForkTriggered,
    safetyValveForkRescued: 0,
    receipt: `hardLimitRollback (proposed ${proposedTokens} > limits after ${inPlaceShrinkTriggered} in-place retries + ${safetyValveForkTriggered} fork takeover; rolled back to ${input.currentTokens} tokens)`,
  };
}
