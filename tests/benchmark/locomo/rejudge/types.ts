import type { LlmClient } from "@chorus-bot/llm";
import type { CostLedger } from "../cost-ledger.js";
import type {
  BenchmarkRunId,
  LocomoCategoryName,
  ModelPricingTable,
  QaRunRecord,
} from "../types.js";

export const RUN_ORDER: readonly BenchmarkRunId[] = ["0", "A", "B"];

export const DEFAULT_REJUDGE_SAMPLE_SIZE = 300;
export const DEFAULT_REJUDGE_SEED = 20261216;
export const DEFAULT_REJUDGE_MAX_TOKENS = 256;
export const DEFAULT_REJUDGE_CONCURRENCY = 4;
export const DEFAULT_DISAGREEMENT_SAMPLE_LIMIT = 15;

export interface RejudgeCliArgs {
  readonly reportDir: string;
  /** 若省略则自动重判 `<report-dir>/raw/` 内存在的全部对照组。 */
  readonly runs?: readonly BenchmarkRunId[];
  /** `"all"` 全量重判，或正整数执行按 5 类别 × 各对话的确定性分层抽样（默认 300）。 */
  readonly sampleSize: number | "all";
  readonly seed: number;
  readonly judgeModel?: string;
  readonly judgeProvider?: string;
  readonly judgeBaseUrl?: string;
  /** 保存异构裁判 API Key 的环境变量名（严禁打印明文）。 */
  readonly judgeApiKeyEnv?: string;
  /** 单题 JSON 判定最大输出 Token（默认 256，防止思考型模型过度消耗推理 Token）。 */
  readonly maxTokens: number;
  /** 可选推理强度透传参数（如 `none` / `minimal` / `low` / `medium` / `high`）。 */
  readonly reasoningEffort?: string;
  /** 可选思考模式开关透传（如 `disabled` / `enabled`，映射为 `thinking: { type }`）。 */
  readonly thinking?: "disabled" | "enabled";
  readonly concurrency: number;
  readonly resume: boolean;
  readonly dryRun: boolean;
  readonly pricingPath?: string;
  readonly outPrefix: string;
}

export interface RejudgeQuestionKey {
  readonly qaId: string;
  readonly sampleId: string;
  readonly index: number;
  readonly category: LocomoCategoryName;
}

export interface RejudgeTask {
  readonly key: string;
  readonly runId: BenchmarkRunId;
  readonly record: QaRunRecord;
}

export interface RejudgeCacheEntry {
  readonly key: string;
  readonly runId: BenchmarkRunId;
  readonly qaId: string;
  readonly sampleId: string;
  readonly verdict: "CORRECT" | "WRONG";
  readonly reason: string;
  readonly model: string;
  readonly observedModel?: string;
  readonly latencyMs: number;
  readonly cachedAt: string;
}

export interface McNemarTestResult {
  readonly n: number;
  readonly bothCorrect: number;
  readonly bothWrong: number;
  /** Run B 正确且 Run A 错误的题数。 */
  readonly onlyB: number;
  /** Run A 正确且 Run B 错误的题数。 */
  readonly onlyA: number;
  readonly discordant: number;
  readonly rateA: number;
  readonly rateB: number;
  readonly deltaBMinusA: number;
  /** 连续性校正 McNemar 卡方统计量。 */
  readonly chiSquareCorrected: number;
  /** 精确双侧二项检验 p-value（在小样本与大样本分歧数下均无近似偏差）。 */
  readonly exactPValue: number;
}

export interface RunRejudgeAccuracySummary {
  readonly runId: BenchmarkRunId;
  readonly sampledTotal: number;
  readonly sampledStandard4: number;
  readonly primaryStandard4Acc?: number;
  readonly heteroStandard4Acc: number;
  readonly deltaStandard4Acc?: number;
  readonly primaryAll5Acc?: number;
  readonly heteroAll5Acc: number;
  readonly deltaAll5Acc?: number;
  readonly byCategory: readonly {
    readonly category: LocomoCategoryName;
    readonly count: number;
    readonly primaryAcc?: number;
    readonly heteroAcc: number;
    readonly deltaAcc?: number;
  }[];
}

export interface InterRaterAgreementEntry {
  readonly scope: BenchmarkRunId | "ALL";
  readonly sampleSize: number;
  readonly rawAgreementRate: number;
  readonly cohensKappa: number;
  readonly bothCorrect: number;
  readonly bothWrong: number;
  readonly primaryOnlyCorrect: number;
  readonly heteroOnlyCorrect: number;
}

export interface DisagreementCase {
  readonly runId: BenchmarkRunId;
  readonly qaId: string;
  readonly sampleId: string;
  readonly category: LocomoCategoryName;
  readonly recallTriggered: boolean;
  readonly question: string;
  readonly referenceAnswer?: string;
  readonly adversarialAnswer?: string;
  readonly modelAnswer: string;
  readonly primaryVerdict: "CORRECT" | "WRONG";
  readonly primaryReason: string;
  readonly heteroVerdict: "CORRECT" | "WRONG";
  readonly heteroReason: string;
}

export interface RejudgeReport {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly reportDir: string;
  readonly runs: readonly BenchmarkRunId[];
  readonly sampling: {
    readonly requestedSampleSize: number | "all";
    readonly actualUniqueQuestions: number;
    readonly totalAvailableUniqueQuestions: number;
    readonly seed: number;
    readonly byCategory: Readonly<Record<LocomoCategoryName, number>>;
    readonly byConversation: Readonly<Record<string, number>>;
  };
  readonly judges: {
    readonly primaryModel: string;
    readonly configuredHeteroModel: string;
    readonly observedHeteroModel: string;
    readonly standardJudgePromptSha256: string;
    readonly adversarialJudgePromptSha256: string;
    readonly maxTokens: number;
    readonly reasoningEffort?: string;
    readonly thinking?: "disabled" | "enabled";
  };
  readonly execution: {
    readonly totalJudgments: number;
    readonly cacheHits: number;
    readonly liveCalls: number;
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly estimatedUsd: number;
    readonly cachePath?: string;
  };
  readonly accuracyComparison: readonly RunRejudgeAccuracySummary[];
  readonly interRaterAgreement: readonly InterRaterAgreementEntry[];
  readonly pairedMcNemar?: {
    readonly hetero: {
      readonly standard4: McNemarTestResult;
      readonly all5: McNemarTestResult;
      readonly recallTriggeredTrueAll5: McNemarTestResult;
      readonly recallTriggeredFalseAll5: McNemarTestResult;
      readonly recallTriggeredTrueStandard4: McNemarTestResult;
      readonly recallTriggeredFalseStandard4: McNemarTestResult;
    };
    readonly primary?: {
      readonly standard4: McNemarTestResult;
      readonly all5: McNemarTestResult;
      readonly recallTriggeredTrueAll5: McNemarTestResult;
      readonly recallTriggeredFalseAll5: McNemarTestResult;
      readonly recallTriggeredTrueStandard4: McNemarTestResult;
      readonly recallTriggeredFalseStandard4: McNemarTestResult;
    };
  };
  readonly disagreementSummary: {
    readonly totalDisagreements: number;
    readonly primaryCorrectHeteroWrong: number;
    readonly primaryWrongHeteroCorrect: number;
    readonly sampledCases: readonly DisagreementCase[];
  };
}

export interface RunOfflineRejudgeOptions {
  readonly reportDir: string;
  readonly runs?: readonly BenchmarkRunId[];
  readonly sampleSize?: number | "all";
  readonly seed?: number;
  readonly judgeClient?: LlmClient;
  readonly judgeModelName: string;
  readonly maxTokens?: number;
  readonly reasoningEffort?: string;
  readonly thinking?: "disabled" | "enabled";
  readonly concurrency?: number;
  readonly resume?: boolean;
  readonly dryRun?: boolean;
  readonly ledger?: CostLedger;
  readonly pricingTable?: ModelPricingTable;
  readonly outPrefix?: string;
  readonly onProgress?: (completed: number, total: number, fromCache: number) => void;
}

export interface RunOfflineRejudgeResult {
  readonly report?: RejudgeReport;
  readonly reportMdPath?: string;
  readonly reportJsonPath?: string;
  readonly dryRunSummary: {
    readonly reportDir: string;
    readonly runs: readonly BenchmarkRunId[];
    readonly totalAvailableUniqueQuestions: number;
    readonly sampledUniqueQuestions: number;
    readonly totalTargetJudgments: number;
    readonly cacheHits: number;
    readonly remainingLiveCalls: number;
    readonly byCategory: Readonly<Record<LocomoCategoryName, number>>;
    readonly byConversation: Readonly<Record<string, number>>;
    readonly standardJudgePromptSha256: string;
    readonly adversarialJudgePromptSha256: string;
    readonly cachePath: string;
  };
}
