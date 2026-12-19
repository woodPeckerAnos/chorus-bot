/**
 * LoCoMo 基准评测套件共享类型定义。
 *
 * 严格隔离在 `tests/benchmark/locomo/` 下，不触碰任何生产包语义；
 * 遵循反作弊红线：标准化数据结构中不包含 `session_summary`、`event_summary`、`observation`。
 */

export type LocomoCategoryId = 1 | 2 | 3 | 4 | 5;

export type LocomoCategoryName =
  "multi_hop" | "temporal" | "open_domain" | "single_hop" | "adversarial";

export const LOCOMO_CATEGORY_MAP: Readonly<Record<LocomoCategoryId, LocomoCategoryName>> =
  Object.freeze({
    1: "multi_hop",
    2: "temporal",
    3: "open_domain",
    4: "single_hop",
    5: "adversarial",
  });

export const LOCOMO_ALL_CATEGORIES: readonly LocomoCategoryName[] = Object.freeze([
  "multi_hop",
  "temporal",
  "open_domain",
  "single_hop",
  "adversarial",
]);

export const LOCOMO_STANDARD_CATEGORIES: readonly LocomoCategoryName[] = Object.freeze([
  "multi_hop",
  "temporal",
  "open_domain",
  "single_hop",
]);

export type BenchmarkRunId = "0" | "A" | "B";
export type ConsolidateMode = "session" | "every_n_turns" | "epoch_fork";

/** 单条规范化后的 LoCoMo 对话轮次（严格不含任何预生成摘要字段）。 */
export interface LocomoTurn {
  readonly diaId: string;
  readonly speaker: string;
  readonly text: string;
  readonly blipCaption?: string;
}

/** 按 session 编号升序排列的标准化 Session。 */
export interface LocomoSession {
  readonly sessionNumber: number;
  readonly sessionId: string;
  readonly rawDateTime: string;
  /** 解析为 ISO-8601 格式的历史事件时间（用于 event_time 与整理日期锚点）。 */
  readonly isoDateTime: string;
  /** 仅含 YYYY-MM-DD 的日期头，便于紧凑拼接。 */
  readonly isoDate: string;
  readonly turns: readonly LocomoTurn[];
}

/** 标准化后的单条 QA 样本。 */
export interface LocomoQaItem {
  readonly qaId: string;
  readonly sampleId: string;
  readonly index: number;
  readonly question: string;
  readonly categoryId: LocomoCategoryId;
  readonly category: LocomoCategoryName;
  /** Category 1-4 的标准答案；Category 5 通常缺失。 */
  readonly answer?: string;
  /** Category 5 专用：错误前提干扰项，严禁当作正确真值。 */
  readonly adversarialAnswer?: string;
  /** LoCoMo 自带的证据 dia_id 列表（用于计算 Evidence Recall@K）。 */
  readonly evidence: readonly string[];
}

/** 标准化后的单段 LoCoMo 长对话样本（反作弊：零预生成摘要字段）。 */
export interface LocomoConversationSample {
  readonly sampleId: string;
  readonly speakerA: string;
  readonly speakerB: string;
  readonly sessions: readonly LocomoSession[];
  readonly qa: readonly LocomoQaItem[];
  /** 对话末次 Session 的 ISO 时间，作为在线 QA 提问的当前时间锚点。 */
  readonly finalSessionIsoDateTime: string;
  readonly finalSessionIsoDate: string;
}

/** 成本账单追踪阶段枚举。 */
export type CostStage =
  | "ingest_embed"
  | "ingest_sidecar"
  | "qa_step0"
  | "qa_recall_embed"
  | "qa_generate"
  | "judge_primary"
  | "judge_secondary";

export interface StageCostSummary {
  readonly stage: CostStage;
  readonly calls: number;
  readonly promptTokens: number;
  readonly cachedPromptTokens?: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly exactUsageCalls: number;
  readonly estimatedUsageCalls: number;
  readonly latencyP50Ms: number;
  readonly latencyP95Ms: number;
  readonly totalLatencyMs: number;
}

export interface ModelPricingEntry {
  /** 每百万输入 Token 单价（美元）。 */
  readonly inputPerMillionUsd: number;
  /** 每百万输出 Token 单价（美元）。 */
  readonly outputPerMillionUsd: number;
}

export type ModelPricingTable = Readonly<Record<string, ModelPricingEntry>>;

/** Run B 建库期间的 V2 画布内部观测统计（含 4 类未变更拆解与安全阀原地重试统计）。 */
export interface V2CanvasIngestionStats {
  readonly consolidateMode: ConsolidateMode;
  readonly totalConsolidations: number;
  readonly compactCount: number;
  readonly hardLimitBreaches: number;
  readonly finalCanvasVersion: number;
  readonly finalCanvasChars: number;
  /** 最终画布语言无关确定性估算 Token 数。 */
  readonly finalCanvasTokens?: number;
  readonly finalCanvasSha256: string;
  readonly sha256StableCount: number;
  readonly sha256ChangedCount: number;
  readonly sha256StableRatio: number;
  /** 5 类互斥编辑归因计数（applied + 4 类未变更 = totalConsolidations）。 */
  readonly appliedCount?: number;
  readonly intentionalNoOpCount?: number;
  readonly hardLimitRollbackCount?: number;
  readonly replaceMissCount?: number;
  readonly schemaFallbackCount?: number;
  /** 安全阀原地收缩重试触发与救回次数（恒满足 rescued <= triggered）。 */
  readonly inPlaceShrinkRetryTriggered?: number;
  readonly inPlaceShrinkRetryRescued?: number;
  /** 安全阀翻页接管/轻装重试触发与救回次数（恒满足 rescued <= triggered）。 */
  readonly safetyValveForkTriggered?: number;
  readonly safetyValveForkRescued?: number;
  /** @deprecated 兼容旧工件：等价于 `inPlaceShrinkRetryTriggered` / `inPlaceShrinkRetryRescued`。 */
  readonly safetyValveRetryCount?: number;
  readonly safetyValveRescuedCount?: number;
  /** V2.1.3 写满翻页遥测：已封存章节数、模型主动翻页次数、安全阀接管兜底翻页次数。 */
  readonly chapterCount?: number;
  readonly voluntaryForkCount?: number;
  readonly safetyValveForkCount?: number;
  readonly archivedBySidecarCount: number;
  readonly annotatedBySidecarCount: number;
  readonly warnings: readonly string[];
}

/** 单段对话的建库产物与缓存元数据。 */
export interface ConversationIngestionSummary {
  readonly sampleId: string;
  readonly sessionId: string;
  readonly dbPath: string;
  readonly consolidateMode: ConsolidateMode;
  readonly windowSize: number;
  readonly coldWindowCount: number;
  readonly coldIngestedFromCache: boolean;
  readonly canvasIngestedFromCache: boolean;
  readonly llmModel: string;
  readonly embedModel: string;
  readonly embedDimensions: number;
  readonly ingestElapsedMs: number;
  readonly coldEmbedCalls: number;
  readonly coldEmbedTokens: number;
  readonly sidecarTokens: {
    readonly promptTokens: number;
    readonly cachedPromptTokens?: number;
    readonly completionTokens: number;
    readonly totalTokens: number;
  };
  readonly v2CanvasStats?: V2CanvasIngestionStats;
}

/** 单次冷库检索轨迹（用于 Evidence Recall@K 与 literal_fallback 观测）。 */
export interface RecallTraceEntry {
  readonly hop: number;
  readonly query: string;
  readonly mode: "hybrid_online" | "literal_fallback";
  readonly latencyMs: number;
  readonly nodeIds: readonly string[];
  readonly recalledDiaIds: readonly string[];
  readonly recalledCount: number;
}

/** 单题执行输出记录（落盘至 raw JSON 供报告脚本自动汇总）。 */
export interface QaRunRecord {
  readonly qaId: string;
  readonly sampleId: string;
  readonly index: number;
  readonly runId: BenchmarkRunId;
  readonly categoryId: LocomoCategoryId;
  readonly category: LocomoCategoryName;
  readonly question: string;
  readonly referenceAnswer?: string;
  readonly adversarialAnswer?: string;
  readonly evidenceDiaIds: readonly string[];
  readonly modelAnswer: string;
  readonly latencyMs: number;
  readonly promptTokens: number;
  readonly cachedPromptTokens?: number;
  readonly completionTokens: number;
  readonly step0PromptTokens: number;
  readonly step0CachedPromptTokens?: number;
  readonly step0CompletionTokens: number;
  readonly recallEmbedTokens: number;
  readonly recallTriggered: boolean;
  readonly recallHops: number;
  readonly recallTotalLatencyMs: number;
  readonly literalFallbackCount: number;
  readonly recalledDiaIds: readonly string[];
  readonly recallTraces: readonly RecallTraceEntry[];
  readonly tokenF1?: number;
  readonly primaryJudge?: JudgeVerdictRecord;
  readonly secondaryJudge?: JudgeVerdictRecord;
}

export interface JudgeVerdictRecord {
  readonly verdict: "CORRECT" | "WRONG";
  readonly reason: string;
  readonly model: string;
  readonly latencyMs: number;
}

/** 单段对话 + 单 Run 的完整落盘工件。 */
export interface ConversationRunArtifact {
  readonly schemaVersion: 1;
  readonly sampleId: string;
  readonly runId: BenchmarkRunId;
  readonly runTag: string;
  readonly createdAt: string;
  readonly qaModel: string;
  readonly embedModel: string;
  readonly temperature: number;
  readonly qaPromptSha256: string;
  readonly routerPromptSha256?: string;
  readonly ingestion?: ConversationIngestionSummary;
  readonly workingCanvasSnapshot?: string;
  /** Run 0 原始对话全文字符数与估算 Token 数（便于审计单题实际输入规模）。 */
  readonly rawTranscriptChars?: number;
  readonly rawTranscriptEstimatedTokens?: number;
  readonly records: readonly QaRunRecord[];
  readonly stageCosts: readonly StageCostSummary[];
}

/** 检索探针指标。 */
export interface RetrievalProbeMetrics {
  readonly questionsWithEvidence: number;
  readonly recalledQuestions: number;
  readonly anyEvidenceHitRate: number;
  readonly fullEvidenceRecallRate: number;
  readonly meanEvidenceRecallRatio: number;
}

/** 双裁判交叉抽检统计。 */
export interface DualJudgeAgreementStats {
  readonly primaryModel: string;
  readonly secondaryModel: string;
  readonly sampleSize: number;
  readonly rawAgreementRate: number;
  readonly cohensKappa: number;
  readonly bothCorrect: number;
  readonly bothWrong: number;
  readonly primaryOnlyCorrect: number;
  readonly secondaryOnlyCorrect: number;
  readonly byCategory: Readonly<
    Record<
      LocomoCategoryName,
      {
        readonly count: number;
        readonly rawAgreementRate: number;
      }
    >
  >;
}

/** 最终汇总报告 JSON 结构（完全由落盘工件自动计算）。 */
export interface LocomoBenchmarkReport {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly runTag: string;
  readonly dataPath: string;
  readonly conversationIds: readonly string[];
  /** 每段对话的原始全文 Token 规模审计（Run 0 实测均值 / 估算值）。 */
  readonly conversationRawTokenStats?: readonly {
    readonly sampleId: string;
    readonly rawTranscriptChars: number;
    readonly rawTranscriptEstimatedTokens: number;
    readonly run0MeanPromptTokensPerQuestion?: number;
  }[];
  readonly totalConversationsInDataset: number;
  readonly config: {
    readonly runs: readonly BenchmarkRunId[];
    readonly consolidateMode: ConsolidateMode;
    readonly topK: number;
    readonly temperature: number;
    readonly qaModel: string;
    readonly embedModel: string;
    readonly primaryJudgeModel: string;
    readonly secondaryJudgeModel?: string;
    readonly promptHashes: {
      readonly qaSystemPromptSha256: string;
      readonly runBRouterPromptSha256: string;
      readonly standardJudgePromptSha256: string;
      readonly adversarialJudgePromptSha256: string;
    };
  };
  readonly runSummaries: readonly RunAggregateSummary[];
  readonly dualJudgeAgreement?: DualJudgeAgreementStats;
  readonly costProjection10Conversations: readonly {
    readonly runId: BenchmarkRunId;
    readonly observedConversations: number;
    readonly observedUsd: number;
    readonly projected10ConvUsd: number;
    readonly observedTotalTokens: number;
    readonly projected10ConvTokens: number;
  }[];
  readonly errorAutopsySamplePath?: string;
}

export interface CategoryMetricSummary {
  readonly category: LocomoCategoryName;
  readonly count: number;
  readonly meanTokenF1?: number;
  readonly judgeAccuracy?: number;
  readonly judgedCount: number;
}

export interface RunAggregateSummary {
  readonly runId: BenchmarkRunId;
  readonly totalQuestions: number;
  readonly standard4Questions: number;
  /** 4 类汇总（Category 1-4，不含对抗题）。 */
  readonly standard4: {
    readonly meanTokenF1: number;
    readonly judgeAccuracy?: number;
  };
  /** 5 类全量汇总（含 Category 5 对抗题，严禁隐藏）。 */
  readonly all5: {
    readonly judgeAccuracy?: number;
  };
  readonly byCategory: readonly CategoryMetricSummary[];
  readonly retrievalProbe?: RetrievalProbeMetrics;
  readonly v2RuntimeMetrics?: {
    readonly recallTriggerRate: number;
    readonly multiHop2Rate: number;
    readonly totalConsolidations: number;
    readonly totalCompactCount: number;
    readonly totalHardLimitBreaches: number;
    readonly meanFinalCanvasTokens: number;
    readonly meanFinalCanvasChars: number;
    readonly inPlaceShrinkRetryTriggered: number;
    readonly inPlaceShrinkRetryRescued: number;
    readonly safetyValveForkTriggered: number;
    readonly safetyValveForkRescued: number;
    readonly safetyValveRetryCount: number;
    readonly safetyValveRescuedCount: number;
    readonly chapterCount: number;
    readonly voluntaryForkCount: number;
    readonly safetyValveForkCount: number;
    readonly outcomeBreakdown: {
      readonly applied: number;
      readonly intentionalNoOp: number;
      readonly hardLimitRollback: number;
      readonly replaceMiss: number;
      readonly schemaFallback: number;
    };
    readonly sha256StableRatio: number;
    readonly literalFallbackCount: number;
  };
  readonly latency: {
    readonly qaP50Ms: number;
    readonly qaP95Ms: number;
    readonly recallP50Ms?: number;
    readonly recallP95Ms?: number;
  };
  readonly costs: {
    readonly ingestEmbedTokens: number;
    readonly ingestSidecarPromptTokens: number;
    readonly ingestSidecarCachedPromptTokens?: number;
    readonly ingestSidecarCompletionTokens: number;
    readonly qaStep0PromptTokens: number;
    readonly qaStep0CachedPromptTokens?: number;
    readonly qaStep0CompletionTokens: number;
    readonly qaRecallEmbedTokens: number;
    readonly qaGeneratePromptTokens: number;
    readonly qaGenerateCachedPromptTokens?: number;
    readonly qaGenerateCompletionTokens: number;
    readonly totalPromptTokens: number;
    readonly totalCachedPromptTokens?: number;
    readonly totalCompletionTokens: number;
    readonly totalEmbedTokens: number;
    readonly estimatedUsd: number;
    readonly perConversationAvgUsd: number;
  };
}
