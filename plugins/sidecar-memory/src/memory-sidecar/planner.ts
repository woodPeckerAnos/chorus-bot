import type { RecalledMemoryNode, WorkingCanvasChapter } from "@chorus-bot/contracts";
import type { MemorySidecarRuntime } from "./runtime.js";
import {
  AutonomousMemoryPlanSchema,
  buildPlannerSystemPrompt,
  formatCanvasMeterLine,
  PlannerOutputDecodeSchema,
  selectRecentArchivedChapters,
  type AutonomousMemoryPlan,
} from "./schemas.js";

export interface PlanAutonomousUpdateInput {
  readonly activePageMarkdown: string;
  readonly activePageTokens: number;
  readonly activePageChars: number;
  readonly archivedIndexTokens: number;
  readonly totalProjectionTokens: number;
  readonly archivedChapters: readonly WorkingCanvasChapter[];
  readonly overSoftLimit: boolean;
  readonly coldStoreNodeCount: number;
  readonly lastEditReceipt: string;
  readonly ownUtterance: string;
  readonly actualBotSpokenText: string;
  readonly missedCandidates: readonly RecalledMemoryNode[];
  readonly recentlyRecalled: readonly RecalledMemoryNode[];
}

export async function planAutonomousUpdate(
  runtime: MemorySidecarRuntime,
  input: PlanAutonomousUpdateInput,
): Promise<AutonomousMemoryPlan> {
  if (runtime.llmClient === undefined) {
    return { canvasEdits: [], referencedNodeIdsToAdd: [], archiveNodes: [], annotateNodes: [] };
  }
  const limits = runtime.canvasManager.limits;
  const nowIso = runtime.now().toISOString();
  const meterLine = formatCanvasMeterLine({
    activePageTokens: input.activePageTokens,
    targetTokens: limits.targetTokens,
    hardLimitTokens: limits.hardLimitTokens,
    forkCarryOverMaxTokens: limits.forkCarryOverMaxTokens,
    archivedIndexTokens: input.archivedIndexTokens,
    archivedChapterCount: input.archivedChapters.length,
    totalProjectionTokens: input.totalProjectionTokens,
    coldStoreNodeCount: input.coldStoreNodeCount,
    lastEditReceipt: input.lastEditReceipt,
  });
  const recentChapters = selectRecentArchivedChapters(input.archivedChapters);

  // `meter` 置于载荷首字段；附带最近至多 6 条只读 `archivedChapters` 供模型看清 `Ch.K` 已覆盖的时间边界。
  const payload: Record<string, unknown> = {
    meter: meterLine,
    sessionTimestamp: nowIso,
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
      estimatedTokens: input.activePageTokens,
      charCount: input.activePageChars,
      remainingSafetyValveTokens: Math.max(0, limits.hardLimitTokens - input.activePageTokens),
      targetTokens: limits.targetTokens,
      softLimitTokens: limits.softLimitTokens,
      hardLimitTokens: limits.hardLimitTokens,
      forkCarryOverMaxTokens: limits.forkCarryOverMaxTokens,
      overSoftLimit: input.overSoftLimit,
    },
    userText: input.ownUtterance,
    actualBotSpokenText: input.actualBotSpokenText,
  };
  if (input.missedCandidates.length > 0) {
    payload["missedRecallCandidates"] = input.missedCandidates.map((node) => ({
      nodeId: node.nodeId,
      content: node.content,
      evidenceQuote: node.evidenceQuote,
      eventTime: node.eventTime,
      annotations: node.annotations.map((ann) => ({
        seq: ann.createdSeq,
        note: ann.note,
      })),
    }));
  }
  if (input.recentlyRecalled.length > 0) {
    payload["recentlyRecalledNodes"] = input.recentlyRecalled.map((node) => ({
      nodeId: node.nodeId,
      content: node.content,
      annotations: node.annotations.map((ann) => ann.note),
    }));
  }

  const raw = await runtime.llmClient.generateStructured({
    profile: "sidecar_extract",
    systemPrompt: buildPlannerSystemPrompt(limits, input.overSoftLimit),
    schema: PlannerOutputDecodeSchema,
    schemaName: "chorus_autonomous_memory_plan",
    messages: [{ role: "user", content: JSON.stringify(payload) }],
    temperature: 0,
    maxOutputTokens: Math.max(4_096, limits.hardLimitTokens * 2),
    disableReasoning: true,
    ...(runtime.extractionSignal !== undefined ? { signal: runtime.extractionSignal } : {}),
  });
  return AutonomousMemoryPlanSchema.parse(raw);
}
