/** 单条对话事件（可来自 chorus.db EventLog/memory_turns 或 Benchmark 回放事件流）。 */
export interface VoiceBaselineTurnEvent {
  readonly sessionId: string;
  readonly seq: number;
  readonly role: "user" | "bot";
  readonly text: string;
  readonly timestampMs: number;
}

/** 监测线索词定义：支持主词 + 同义词/别名列表。 */
export interface VoiceCueDefinition {
  readonly cueKey: string;
  readonly aliases?: readonly string[];
}

/** `memory_pragmatics` 账本快照（用于与事件流交叉验证上下文压缩后计数守恒）。 */
export interface PragmaticsLedgerSnapshot {
  readonly sessionId: string;
  readonly cueKey: string;
  readonly mentionsInLast7d: number;
  readonly lastInitiatedBy?: "user" | "bot";
}

export interface VoiceBaselineInput {
  readonly events: readonly VoiceBaselineTurnEvent[];
  /** 可选冻结词表；若未传则自动从 canvasMarkdownBySession 抽取。 */
  readonly cues?: readonly (string | VoiceCueDefinition)[];
  /** 按 sessionId 映射的最新画布正文（用于自动抽取监测线索词）。 */
  readonly canvasMarkdownBySession?: Readonly<Record<string, string>>;
  /**
   * 按 sessionId 映射的 Priority 规则正文集合。
   * 位于隔离区的安全/禁忌护栏词条默认不作为“Bot 主动搬出记忆线索”误统计。
   */
  readonly priorityRulesBySession?: Readonly<Record<string, readonly string[]>>;
  /** 可选 `memory_pragmatics` 账本，供报告附带交叉核对信息。 */
  readonly pragmaticsLedger?: readonly PragmaticsLedgerSnapshot[];
}

export interface CueIntervalDistribution {
  readonly totalUnpromptedIntervals: number;
  readonly medianHours: number | null;
  readonly cumulativeShare: {
    readonly within3h: number;
    readonly within1d: number;
    readonly within3d: number;
    readonly within7d: number;
    readonly within14d: number;
  };
}

export interface CueBaselineStats {
  readonly cueKey: string;
  readonly litCount: number;
  readonly unCount: number;
  readonly badRepeat3hCount: number;
  readonly goodReunion72hCount: number;
}

export interface KuchiguseMetrics {
  readonly openingEligibleCount: number;
  readonly openingRepeatedCount: number;
  readonly openingRepeatRate7d: number;
  readonly closingEligibleCount: number;
  readonly closingRepeatedCount: number;
  readonly closingRepeatRate7d: number;
  readonly topRepeatedOpenings: readonly { readonly sentence: string; readonly count: number }[];
  readonly topRepeatedClosings: readonly { readonly sentence: string; readonly count: number }[];
}

export interface VoiceBaselineReport {
  readonly totalSessions: number;
  readonly totalUserMessages: number;
  readonly totalBotReplies: number;
  readonly monitoredCues: readonly string[];
  readonly excludedPriorityCues: readonly string[];
  readonly totals: {
    readonly litCount: number;
    readonly unCount: number;
    readonly badRepeat3hCount: number;
    readonly badRepeat3hPer100BotReplies: number;
    readonly goodReunion72hCount: number;
    readonly goodReunion72hPer100BotReplies: number;
  };
  readonly intervalDistribution: CueIntervalDistribution;
  readonly kuchiguse: KuchiguseMetrics;
  readonly perCue: readonly CueBaselineStats[];
  readonly ledgerEntriesObserved: number;
}
