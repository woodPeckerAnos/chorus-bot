import type { MemorySidecarRuntime } from "./runtime.js";
import type { CanvasSafetyValveApplyInput, SafetyValveApplyOutcome } from "./canvas-types.js";
import {
  CompactionPlanSchema,
  formatForkReceipt,
  selectRecentArchivedChapters,
} from "./schemas.js";

export interface InPlaceShrinkRetryState {
  readonly proposedContent: string;
  readonly proposedTokens: number;
  readonly proposedChars: number;
  readonly excessTokens: number;
}

export type InPlaceShrinkRetryResult =
  | (InPlaceShrinkRetryState &
      Omit<SafetyValveApplyOutcome, "outcome"> & {
        readonly outcome: SafetyValveApplyOutcome["outcome"];
        readonly inPlaceShrinkTriggered: number;
      })
  | (InPlaceShrinkRetryState & {
      readonly inPlaceShrinkTriggered: number;
      readonly outcome?: undefined;
    });

export async function runInPlaceShrinkRetries(
  runtime: MemorySidecarRuntime,
  input: CanvasSafetyValveApplyInput,
  initial: InPlaceShrinkRetryState,
): Promise<InPlaceShrinkRetryResult> {
  let proposedContent = initial.proposedContent;
  let proposedTokens = initial.proposedTokens;
  let proposedChars = initial.proposedChars;
  let excessTokens = initial.excessTokens;
  let inPlaceShrinkTriggered = 0;
  const limits = runtime.canvasManager.limits;
  const snapshot = () => ({
    proposedContent,
    proposedTokens,
    proposedChars,
    excessTokens,
    inPlaceShrinkTriggered,
  });

  // 一级自救：原地收缩重试（默认最多 1 次）。
  if (runtime.maxInPlaceShrinkRetries > 0) {
    const recentChapters = selectRecentArchivedChapters(input.existingChapters);
    for (let attempt = 1; attempt <= runtime.maxInPlaceShrinkRetries; attempt += 1) {
      if (runtime.extractionSignal?.aborted) break;
      inPlaceShrinkTriggered += 1;

      const safetyMeterLine = `[safety_valve] proposed: ${proposedTokens} tokens (${proposedChars} chars), safety_valve: ${limits.hardLimitTokens} tokens, over_by: ${excessTokens} tokens (attempt ${attempt}/${runtime.maxInPlaceShrinkRetries})`;

      const retryContextLine =
        attempt === 1
          ? `Trim and reorganize \`proposedDraftMarkdown\` in place using a single \`rewrite\` so the active page fits comfortably under the ${limits.hardLimitTokens}-token physical safety valve (comfortable target reference: ~${limits.targetTokens} tokens) — or use \`seal_and_fork\` with a light fresh \`carryOverMarkdown\` (<= ${limits.forkCarryOverMaxTokens} tokens).`
          : `Your previous trim attempt was STILL over the physical safety valve (proposed ${proposedTokens} > ${limits.hardLimitTokens} tokens, over_by ${excessTokens} tokens). Condense \`proposedDraftMarkdown\` substantially using \`rewrite\` or use \`seal_and_fork\` (with \`carryOverMarkdown <= ${limits.forkCarryOverMaxTokens}\` tokens).`;

      try {
        const retryRaw = await runtime.llmClient!.generateStructured({
          profile: "sidecar_extract",
          systemPrompt: [
            "Your proposed Active Working Canvas draft exceeded the physical safety valve and could not be committed yet.",
            safetyMeterLine,
            retryContextLine,
            "Preserve the same language as the draft. All full timestamped records remain losslessly stored in the cold store.",
            'Return strictly valid JSON matching: {"canvasEdits":[{"op":"rewrite","content":"..."}]} or {"canvasEdits":[{"op":"seal_and_fork","chapterSummary":"...","carryOverMarkdown":"..."}]}.',
          ].join("\n"),
          schema: CompactionPlanSchema,
          schemaName: "chorus_canvas_compaction",
          messages: [
            {
              role: "user",
              content: JSON.stringify({
                safetyValveMeter: safetyMeterLine,
                attempt,
                maxSafetyRetries: runtime.maxInPlaceShrinkRetries,
                proposedTokens,
                proposedChars,
                safetyValveTokens: limits.hardLimitTokens,
                forkCarryOverMaxTokens: limits.forkCarryOverMaxTokens,
                overByTokens: excessTokens,
                targetTokens: limits.targetTokens,
                softLimitTokens: limits.softLimitTokens,
                archivedChapterCount: input.existingChapters.length,
                ...(recentChapters.length > 0 ? { archivedChapters: recentChapters } : {}),
                proposedDraftMarkdown: proposedContent,
              }),
            },
          ],
          temperature: 0,
          maxOutputTokens: Math.max(4_096, limits.hardLimitTokens * 2),
          disableReasoning: true,
          ...(runtime.extractionSignal !== undefined ? { signal: runtime.extractionSignal } : {}),
        });

        const retryPlan = CompactionPlanSchema.parse(retryRaw);
        const retried = runtime.canvasManager.applyEdits({
          sessionId: input.sessionId,
          edits: retryPlan.canvasEdits,
          referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
          triggerReason: "COMPACT",
          triggerSeq: input.triggerSeq,
        });

        if (retried.ok) {
          if (!retried.changed) {
            return {
              ...snapshot(),
              outcome: "intentionalNoOp",
              changed: false,
              isCompact: false,
              forked: false,
              voluntaryForked: false,
              safetyValveForked: false,
              chapterCount: retried.chapterCount,
              canvasVersion: retried.snapshot.canvasVersion,
              prevTokens: retried.prevTokens,
              nextTokens: retried.nextTokens,
              inPlaceShrinkRetryTriggered: inPlaceShrinkTriggered,
              inPlaceShrinkRetryRescued: 1,
              safetyValveForkTriggered: 0,
              safetyValveForkRescued: 0,
              receipt: `intentionalNoOp (unchanged at ${retried.nextTokens} tokens after safety_valve retry #${attempt})`,
            };
          }
          if (retried.forked) {
            // 在原地收缩重试阶段模型选择了 `seal_and_fork` 且成功落盘：
            // 仅记入安全阀翻页（triggered=1, rescued=1），不把翻页救回混计入原地收缩救回。
            const chIdx = retried.sealedChapter?.chapterIndex ?? retried.chapterCount;
            return {
              ...snapshot(),
              outcome: "applied",
              changed: true,
              isCompact: false,
              forked: true,
              voluntaryForked: false,
              safetyValveForked: true,
              chapterCount: retried.chapterCount,
              canvasVersion: retried.snapshot.canvasVersion,
              prevTokens: retried.prevTokens,
              nextTokens: retried.nextTokens,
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
            ...snapshot(),
            outcome: "applied",
            changed: true,
            isCompact: true,
            forked: false,
            voluntaryForked: false,
            safetyValveForked: false,
            chapterCount: retried.chapterCount,
            canvasVersion: retried.snapshot.canvasVersion,
            prevTokens: retried.prevTokens,
            nextTokens: retried.nextTokens,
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
          proposedChars = retried.currentChars;
          excessTokens = retried.excessTokens;
        } else if (retried.reason === "fork_carry_over_limit_exceeded") {
          proposedContent = retried.attemptedContent;
          proposedTokens = retried.proposedTokens;
          proposedChars = retried.currentChars;
          excessTokens = retried.overByTokens;
        }
      } catch (error) {
        runtime.reportExtractionError(error);
      }
    }
  }
  return snapshot();
}
