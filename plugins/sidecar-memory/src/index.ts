/**
 * `@chorus-bot/plugin-memory` 公共入口：统一导出 MemorySidecar、冷库、召回/投影器、
 * WorkingCanvas、cache-safe fork consolidator 及其公开类型。
 */
export {
  buildForkConsolidationUserMessage,
  CacheSafeForkConsolidator,
  DEFAULT_EPOCH_FORK_MAX_RETRIES,
  extractTrailingJsonWithSchema,
  type CacheSafeForkConsolidatorOptions,
  type ForkAccumulatedUsage,
  type ForkConsolidateInput,
  type ForkConsolidationResult,
  type ForkStablePrefix,
} from "./cache-safe-fork-consolidator.js";
export {
  AutonomousMemoryPlanSchema,
  CompactionPlanSchema,
  DEFAULT_MAX_IN_PLACE_SHRINK_RETRIES,
  DEFAULT_MAX_SAFETY_RETRIES,
  ForkHandoffPlanSchema,
  formatCanvasMeterLine,
  formatForkReceipt,
  MemorySidecar,
  normalizeRawCanvasEditsContainer,
  PlannerOutputDecodeSchema,
  RECENT_ARCHIVED_CHAPTERS_CONTEXT_LIMIT,
  selectRecentArchivedChapters,
  type AutonomousMemoryPlan,
} from "./memory-sidecar.js";
export {
  DEFAULT_RECALL_TOP_K,
  DEFAULT_RRF_LITERAL_WEIGHT,
  DEFAULT_RRF_SEMANTIC_WEIGHT,
  MemoryColdStore,
  type ArchiveNodeInput,
  type ArchiveNodeResult,
  type MemoryColdStoreOptions,
  type MemoryEmbeddingClient,
  type RecallMemoryInput,
} from "./memory-cold-store.js";
export {
  MemoryDatabase,
  PLUGIN_MEMORY_V2_SCHEMA_SQL,
} from "./memory-db.js";
export {
  DEFAULT_RECALL_PROJECTOR_MAX_SUMMARY_TOKENS,
  MEMORY_RECALL_CAP_ID,
  MEMORY_RECALL_HANDLER_KEY,
  MEMORY_RECALL_TOOL_NAME,
  MEMORY_RECALL_TOOLS,
  MemoryRecallExecutor,
  MemoryRecallProjector,
  type MemoryRecallExecutorOptions,
  type MemoryRecallProjectorOptions,
} from "./memory-recall-capability.js";
export {
  DEFAULT_MISS_AUDIT_COSINE_MARGIN,
  DEFAULT_MISS_AUDIT_LITERAL_FLOOR,
  DEFAULT_MISS_AUDIT_LITERAL_RATIO,
  DEFAULT_MISS_AUDIT_MAX_PER_TURN,
  DEFAULT_MISS_AUDIT_MIN_COSINE_FLOOR,
  isCorrectionOrReminderUtterance,
  MissRecallAuditor,
  type MissRecallAuditorOptions,
  type MissRecallAuditRecord,
} from "./miss-recall-auditor.js";
export {
  extractCueKeysFromCanvas,
  PragmaticTelemetryTracker,
} from "./pragmatic-telemetry.js";
export {
  PriorityRuleStore,
  type PriorityRuleSource,
} from "./priority-rule-store.js";
export {
  computeLiteralScore,
  estimateCanvasTokens,
  extractLiteralTokens,
  preprocessForMemory,
  truncateCanvasTextByTokens,
  truncateText,
  verifyEvidenceAttribution,
  type MemoryPreprocessResult,
} from "./text.js";
export {
  MEMORY_PREFETCH_BUDGET_MS,
  type CanvasEditOutcome,
  type CanvasSessionTelemetry,
  type MemoryCommitPatch,
  type MemoryExtractionClient,
  type MemorySidecarOptions,
  type MemoryV2MindStateProjection,
} from "./types.js";
export {
  CanvasEditOpSchema,
  DEFAULT_CANVAS_HARD_LIMIT_CHARS,
  DEFAULT_CANVAS_HARD_LIMIT_TOKENS,
  DEFAULT_CANVAS_SOFT_LIMIT_CHARS,
  DEFAULT_CANVAS_SOFT_LIMIT_TOKENS,
  DEFAULT_CANVAS_TARGET_CHARS,
  DEFAULT_CANVAS_TARGET_TOKENS,
  DEFAULT_CHAPTER_SUMMARY_MAX_TOKENS,
  DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS,
  DEFAULT_FORK_CARRY_OVER_RATIO,
  renderArchivedChaptersIndex,
  renderWorkingCanvasProjection,
  sanitizeChapterSummary,
  WorkingCanvasManager,
  type ActiveCanvasPageState,
  type ApplyCanvasEditsResult,
  type CanvasEditOp,
  type WorkingCanvasLimits,
  type WorkingCanvasLimitsInput,
} from "./working-canvas-manager.js";
