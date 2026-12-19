import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  anthropicProvider,
  geminiProvider,
  ModelRouter,
  openAICompatibleProvider,
  openAIProvider,
  type LlmClient,
} from "@chorus-bot/llm";
import {
  calculateUsdCost,
  CostLedger,
  CostTrackingLlmClient,
  loadPricingTable,
} from "./cost-ledger.js";
import {
  ADVERSARIAL_JUDGE_SYSTEM_PROMPT,
  computeCohensKappa,
  createSeededRandom,
  judgeSingleRecord,
  STANDARD_JUDGE_SYSTEM_PROMPT,
} from "./evaluator.js";
import { sha256Hex } from "./runners.js";
import {
  LOCOMO_ALL_CATEGORIES,
  LOCOMO_STANDARD_CATEGORIES,
  type BenchmarkRunId,
  type ConversationRunArtifact,
  type JudgeVerdictRecord,
  type LocomoBenchmarkReport,
  type LocomoCategoryName,
  type ModelPricingTable,
  type QaRunRecord,
} from "./types.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const RUN_ORDER: readonly BenchmarkRunId[] = ["0", "A", "B"];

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

export function parseRejudgeCliArgs(argv: readonly string[]): RejudgeCliArgs {
  let reportDir: string | undefined;
  let runs: BenchmarkRunId[] | undefined;
  let sampleSize: number | "all" = DEFAULT_REJUDGE_SAMPLE_SIZE;
  let seed = DEFAULT_REJUDGE_SEED;
  let judgeModel: string | undefined;
  let judgeProvider: string | undefined;
  let judgeBaseUrl: string | undefined;
  let judgeApiKeyEnv: string | undefined;
  let maxTokens = DEFAULT_REJUDGE_MAX_TOKENS;
  let reasoningEffort: string | undefined;
  let thinking: "disabled" | "enabled" | undefined;
  let concurrency = DEFAULT_REJUDGE_CONCURRENCY;
  let resume = false;
  let dryRun = false;
  let pricingPath: string | undefined;
  let outPrefix = "rejudge-report";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];

    if (arg === "--help" || arg === "-h") {
      console.log([
        "用法：pnpm bench:locomo:rejudge -- --report-dir <dir> [options]",
        "",
        "离线异构裁判重判工具（绝不重跑离线整理、Embedding、检索或 QA，直接消费 raw/*.json）：",
        "  --report-dir <dir>            已有评测目录（如 reports/locomo-full-v2-1-3a）",
        "  --runs <0,A,B>                指定重判的对照组（默认自动重判目录内存在的全部对照组）",
        "  --sample-size <N|all>         按 5 类 × 各对话确定性分层抽样题数（默认 300；传 all 全量重判）",
        "  --seed <int>                  分层抽样固定随机种子（默认 20261216）",
        "  --judge-model <model>         异构裁判模型名（或设置 LOCOMO_REJUDGE_MODEL / LOCOMO_SECONDARY_JUDGE_MODEL）",
        "  --judge-provider <provider>   协议适配（默认 openai_compatible；支持 openai/openai_compatible/anthropic/gemini）",
        "  --judge-base-url <url>        异构裁判 Base URL（或 LOCOMO_REJUDGE_BASE_URL）",
        "  --judge-api-key-env <ENV>     读取 API Key 的环境变量名（默认 LOCOMO_REJUDGE_API_KEY / LOCOMO_SECONDARY_JUDGE_API_KEY）",
        "  --max-tokens <N>              单题判定最大输出 Token（默认 256）",
        "  --reasoning-effort <level>    可选透传推理强度（如 none/minimal/low/medium/high）",
        "  --thinking <disabled|enabled> 可选透传 thinking.type 开关（兼容支持关闭思考的端点）",
        "  --concurrency <N>             重判并发数（默认 4）",
        "  --resume                      启用 <report-dir>/rejudge-cache/ 断点续判缓存",
        "  --dry-run                     仅校验读取、分层抽样与缓存命中，不发起任何 LLM 调用",
        "  --pricing <path>              自定义模型单价 JSON",
        "  --out-prefix <name>           输出报告文件前缀（默认 rejudge-report）",
      ].join("\n"));
      process.exit(0);
    } else if (arg === "--report-dir" && next !== undefined) {
      reportDir = path.resolve(next);
      i += 1;
    } else if (arg === "--runs" && next !== undefined) {
      const parsed = next
        .split(",")
        .map((r) => r.trim().toUpperCase())
        .filter((r): r is BenchmarkRunId => r === "0" || r === "A" || r === "B");
      if (parsed.length > 0) {
        runs = RUN_ORDER.filter((id) => parsed.includes(id));
      }
      i += 1;
    } else if (arg === "--sample-size" && next !== undefined) {
      const trimmed = next.trim().toLowerCase();
      if (trimmed === "all") {
        sampleSize = "all";
      } else {
        const n = Number(trimmed);
        if (Number.isFinite(n) && n >= 1) {
          sampleSize = Math.floor(n);
        }
      }
      i += 1;
    } else if (arg === "--seed" && next !== undefined) {
      const n = Number(next);
      if (Number.isFinite(n)) seed = Math.floor(n);
      i += 1;
    } else if (arg === "--judge-model" && next !== undefined) {
      judgeModel = next.trim();
      i += 1;
    } else if (arg === "--judge-provider" && next !== undefined) {
      judgeProvider = next.trim();
      i += 1;
    } else if (arg === "--judge-base-url" && next !== undefined) {
      judgeBaseUrl = next.trim();
      i += 1;
    } else if (arg === "--judge-api-key-env" && next !== undefined) {
      judgeApiKeyEnv = next.trim();
      i += 1;
    } else if (arg === "--max-tokens" && next !== undefined) {
      const n = Number(next);
      if (Number.isFinite(n) && n >= 32) maxTokens = Math.floor(n);
      i += 1;
    } else if (arg === "--reasoning-effort" && next !== undefined) {
      reasoningEffort = next.trim();
      i += 1;
    } else if (arg === "--thinking" && next !== undefined) {
      const v = next.trim().toLowerCase();
      if (v === "disabled" || v === "enabled") thinking = v;
      i += 1;
    } else if (arg === "--concurrency" && next !== undefined) {
      const n = Number(next);
      if (Number.isFinite(n) && n >= 1) concurrency = Math.floor(n);
      i += 1;
    } else if (arg === "--resume") {
      resume = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--pricing" && next !== undefined) {
      pricingPath = path.resolve(next);
      i += 1;
    } else if (arg === "--out-prefix" && next !== undefined) {
      outPrefix = next.trim() || "rejudge-report";
      i += 1;
    }
  }

  if (reportDir === undefined) {
    throw new Error("必须提供 --report-dir <dir>（例如 --report-dir reports/locomo-full-v2-1-3a）。");
  }

  return {
    reportDir,
    ...(runs !== undefined ? { runs } : {}),
    sampleSize,
    seed,
    ...(judgeModel !== undefined ? { judgeModel } : {}),
    ...(judgeProvider !== undefined ? { judgeProvider } : {}),
    ...(judgeBaseUrl !== undefined ? { judgeBaseUrl } : {}),
    ...(judgeApiKeyEnv !== undefined ? { judgeApiKeyEnv } : {}),
    maxTokens,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    concurrency,
    resume,
    dryRun,
    ...(pricingPath !== undefined ? { pricingPath } : {}),
    outPrefix,
  };
}

/**
 * 最大余额法（Hamilton method）按比例整数配额分配。
 * 保证所有桶配额之和严格等于 `min(targetTotal, sum(capacities))`，
 * 且在 `targetTotal >= nonEmptyCount` 时每个非空桶至少获得 1 个配额。
 */
function allocateProportionalQuotas(
  capacities: readonly number[],
  targetTotal: number,
): number[] {
  const totalCap = capacities.reduce((sum, c) => sum + c, 0);
  const clampedTarget = Math.max(0, Math.min(totalCap, Math.floor(targetTotal)));
  if (clampedTarget === 0) return capacities.map(() => 0);

  const nonEmptyIndices = capacities
    .map((cap, idx) => ({ cap, idx }))
    .filter((entry) => entry.cap > 0);
  const ensureMinOne = clampedTarget >= nonEmptyIndices.length;

  const quotas = capacities.map(() => 0);
  const remainders: { idx: number; frac: number }[] = [];
  let allocated = 0;

  for (const { cap, idx } of nonEmptyIndices) {
    const exact = (cap / totalCap) * clampedTarget;
    let base = Math.floor(exact);
    if (ensureMinOne && base < 1) {
      base = 1;
    }
    base = Math.min(cap, base);
    quotas[idx] = base;
    allocated += base;
    remainders.push({ idx, frac: exact - Math.floor(exact) });
  }

  // 若因保底至少 1 个导致超出目标数，从配额 > 1 且小数部分最小的桶回退。
  if (allocated > clampedTarget) {
    const shrinkOrder = [...remainders].sort((a, b) => a.frac - b.frac || a.idx - b.idx);
    while (allocated > clampedTarget) {
      let shrunk = false;
      for (const item of shrinkOrder) {
        if (allocated <= clampedTarget) break;
        if ((quotas[item.idx] ?? 0) > 1) {
          quotas[item.idx] = (quotas[item.idx] ?? 0) - 1;
          allocated -= 1;
          shrunk = true;
        }
      }
      if (!shrunk) break;
    }
  }

  // 若仍有剩余配额，按最大余数降序分配到未满桶。
  if (allocated < clampedTarget) {
    const growOrder = [...remainders].sort((a, b) => b.frac - a.frac || a.idx - b.idx);
    while (allocated < clampedTarget) {
      let grew = false;
      for (const item of growOrder) {
        if (allocated >= clampedTarget) break;
        if ((quotas[item.idx] ?? 0) < (capacities[item.idx] ?? 0)) {
          quotas[item.idx] = (quotas[item.idx] ?? 0) + 1;
          allocated += 1;
          grew = true;
        }
      }
      if (!grew) break;
    }
  }

  return quotas;
}

/**
 * 确定性二维分层抽样：按 5 个类别（`cat 1–5`）与各对话（`sampleId`）双维度严格等比抽样。
 *
 * 抽样粒度为唯一题号 `qaId`：先在共享题目池中抽取目标 `qaId` 集合，再将其同时映射到
 * `--runs` 指定的全部对照组（如 Run 0 / A / B），从而保证 Run B vs Run A 的配对 McNemar 检验
 * 在完全一致的题目集合上 100% 精确配对。
 */
export function stratifiedSampleQuestions(
  questions: readonly RejudgeQuestionKey[],
  sampleSize: number | "all",
  seed = DEFAULT_REJUDGE_SEED,
): readonly RejudgeQuestionKey[] {
  // 先做确定性字典序归一化，消除文件系统 readdir 顺序对抽样结果的影响。
  const canonical = [...questions].sort((a, b) =>
    a.sampleId.localeCompare(b.sampleId)
    || a.index - b.index
    || a.qaId.localeCompare(b.qaId),
  );
  if (sampleSize === "all" || sampleSize >= canonical.length) {
    return Object.freeze(canonical);
  }

  const rng = createSeededRandom(seed);
  const byCategory = LOCOMO_ALL_CATEGORIES.map((category) =>
    canonical.filter((q) => q.category === category),
  );
  const catQuotas = allocateProportionalQuotas(
    byCategory.map((list) => list.length),
    sampleSize,
  );

  const selected: RejudgeQuestionKey[] = [];
  for (let catIdx = 0; catIdx < LOCOMO_ALL_CATEGORIES.length; catIdx += 1) {
    const catQuestions = byCategory[catIdx]!;
    const catQuota = catQuotas[catIdx] ?? 0;
    if (catQuota <= 0 || catQuestions.length === 0) continue;

    // 同一类别内再按对话 sampleId 分桶并等比分配配额，桶内确定性洗牌。
    const convIds = [...new Set(catQuestions.map((q) => q.sampleId))].sort((a, b) => a.localeCompare(b));
    const convBuckets = convIds.map((sampleId) => {
      const bucket = catQuestions.filter((q) => q.sampleId === sampleId);
      for (let i = bucket.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rng() * (i + 1));
        const tmp = bucket[i]!;
        bucket[i] = bucket[j]!;
        bucket[j] = tmp;
      }
      return bucket;
    });

    const convQuotas = allocateProportionalQuotas(
      convBuckets.map((b) => b.length),
      catQuota,
    );
    for (let c = 0; c < convBuckets.length; c += 1) {
      const q = convQuotas[c] ?? 0;
      if (q > 0) {
        selected.push(...convBuckets[c]!.slice(0, q));
      }
    }
  }

  selected.sort((a, b) =>
    a.sampleId.localeCompare(b.sampleId)
    || a.index - b.index
    || a.qaId.localeCompare(b.qaId),
  );
  return Object.freeze(selected);
}

/** 计算 `ln(n!)`（对任意非负整数精确累加，避免组合数上溢）。 */
function logFactorial(n: number): number {
  let acc = 0;
  for (let i = 2; i <= n; i += 1) {
    acc += Math.log(i);
  }
  return acc;
}

/**
 * 计算精确配对 McNemar's Test（Run B vs Run A）：
 * - 对分歧对 `(onlyB, onlyA)` 使用精确双侧二项分布检验（$H_0: p = 0.5$），
 *   在小分歧数（如 $b+c < 25$）和大分歧数下均精确无渐近误差；
 * - 同时给出连续性校正 $\chi^2 = \frac{(\max(0, |b - c| - 1))^2}{b + c}$。
 */
export function computeMcNemarTest(
  pairs: readonly { readonly bCorrect: boolean; readonly aCorrect: boolean }[],
): McNemarTestResult {
  const n = pairs.length;
  if (n === 0) {
    return Object.freeze({
      n: 0,
      bothCorrect: 0,
      bothWrong: 0,
      onlyB: 0,
      onlyA: 0,
      discordant: 0,
      rateA: 0,
      rateB: 0,
      deltaBMinusA: 0,
      chiSquareCorrected: 0,
      exactPValue: 1,
    });
  }

  let bothCorrect = 0;
  let bothWrong = 0;
  let onlyB = 0;
  let onlyA = 0;

  for (const pair of pairs) {
    if (pair.bCorrect && pair.aCorrect) bothCorrect += 1;
    else if (!pair.bCorrect && !pair.aCorrect) bothWrong += 1;
    else if (pair.bCorrect && !pair.aCorrect) onlyB += 1;
    else onlyA += 1;
  }

  const discordant = onlyB + onlyA;
  const rateA = (bothCorrect + onlyA) / n;
  const rateB = (bothCorrect + onlyB) / n;
  const deltaBMinusA = rateB - rateA;

  let chiSquareCorrected = 0;
  let exactPValue = 1;
  if (discordant > 0) {
    const diff = Math.max(0, Math.abs(onlyB - onlyA) - 1);
    chiSquareCorrected = (diff * diff) / discordant;

    const k = Math.min(onlyB, onlyA);
    const logFactM = logFactorial(discordant);
    const mLog2 = discordant * Math.LN2;
    let oneSidedTail = 0;
    for (let i = 0; i <= k; i += 1) {
      const logProb = logFactM - logFactorial(i) - logFactorial(discordant - i) - mLog2;
      oneSidedTail += Math.exp(logProb);
    }
    exactPValue = Math.min(1, 2 * oneSidedTail);
  }

  return Object.freeze({
    n,
    bothCorrect,
    bothWrong,
    onlyB,
    onlyA,
    discordant,
    rateA: round4(rateA),
    rateB: round4(rateB),
    deltaBMinusA: round4(deltaBMinusA),
    chiSquareCorrected: round4(chiSquareCorrected),
    exactPValue: round6(exactPValue),
  });
}

/** 读取已有评测目录下的 `raw/*.json` 工件与可选 `report.json` 元数据。 */
export function loadReportDirectoryArtifacts(reportDir: string): {
  readonly artifacts: readonly ConversationRunArtifact[];
  readonly existingReport?: LocomoBenchmarkReport;
  readonly availableRuns: readonly BenchmarkRunId[];
} {
  const rawDir = path.join(reportDir, "raw");
  if (!existsSync(rawDir)) {
    throw new Error(`评测目录缺少 raw/ 子目录: ${rawDir}`);
  }
  const files = readdirSync(rawDir)
    .filter((name) => name.endsWith(".json"))
    .sort((a, b) => a.localeCompare(b));
  if (files.length === 0) {
    throw new Error(`未在 ${rawDir} 找到任何 raw/*.json 工件。`);
  }

  const artifacts: ConversationRunArtifact[] = [];
  const runSet = new Set<BenchmarkRunId>();
  for (const file of files) {
    const parsed = JSON.parse(readFileSync(path.join(rawDir, file), "utf8")) as ConversationRunArtifact;
    if (parsed.runId === "0" || parsed.runId === "A" || parsed.runId === "B") {
      artifacts.push(parsed);
      runSet.add(parsed.runId);
    }
  }

  let existingReport: LocomoBenchmarkReport | undefined;
  const reportJsonPath = path.join(reportDir, "report.json");
  if (existsSync(reportJsonPath)) {
    existingReport = JSON.parse(readFileSync(reportJsonPath, "utf8")) as LocomoBenchmarkReport;
  }

  const availableRuns = RUN_ORDER.filter((id) => runSet.has(id));
  return {
    artifacts: Object.freeze(artifacts),
    ...(existingReport !== undefined ? { existingReport } : {}),
    availableRuns: Object.freeze(availableRuns),
  };
}

/** 构造缓存文件路径：按模型名与双裁判 Prompt 短哈希隔离，避免换模型或换 Prompt 时误复用旧缓存。 */
export function resolveRejudgeCachePath(
  reportDir: string,
  judgeModel: string,
  promptHashPrefix: string,
): string {
  const safeModel = judgeModel.replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(reportDir, "rejudge-cache", `${safeModel}.${promptHashPrefix}.jsonl`);
}

/** 从 JSONL 断点缓存文件加载已完成判定（容忍末尾不完整半行，防止中途崩溃导致缓存失效）。 */
export function loadRejudgeCache(cachePath: string): Map<string, RejudgeCacheEntry> {
  const cache = new Map<string, RejudgeCacheEntry>();
  if (!existsSync(cachePath)) return cache;
  const raw = readFileSync(cachePath, "utf8");
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const parsed = JSON.parse(trimmed) as RejudgeCacheEntry;
      if (
        typeof parsed.key === "string"
        && (parsed.verdict === "CORRECT" || parsed.verdict === "WRONG")
      ) {
        cache.set(parsed.key, parsed);
      }
    } catch {
      // 忽略异常半行，继续恢复其余已完成记录。
    }
  }
  return cache;
}

/** 平衡抽取最多 `limit`（默认 15）条主裁判与异构裁判判定相反的代表性案例，便于人工核查偏差方向。 */
export function selectRepresentativeDisagreements(
  disagreements: readonly DisagreementCase[],
  limit = DEFAULT_DISAGREEMENT_SAMPLE_LIMIT,
  seed = DEFAULT_REJUDGE_SEED,
): readonly DisagreementCase[] {
  if (disagreements.length <= limit) return Object.freeze([...disagreements]);
  const rng = createSeededRandom(seed ^ 0x51a3c9);
  const shuffle = <T>(items: readonly T[]): T[] => {
    const arr = [...items];
    for (let i = arr.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = arr[i]!;
      arr[i] = arr[j]!;
      arr[j] = tmp;
    }
    return arr;
  };

  // 双向交替抽取，确保两类相反分歧（主判对/异构判错 vs 主判错/异构判对）在样本中均衡呈现。
  const primaryYes = shuffle(disagreements.filter((d) => d.primaryVerdict === "CORRECT"));
  const heteroYes = shuffle(disagreements.filter((d) => d.heteroVerdict === "CORRECT"));
  const picked: DisagreementCase[] = [];
  let pIdx = 0;
  let hIdx = 0;
  while (picked.length < limit && (pIdx < primaryYes.length || hIdx < heteroYes.length)) {
    if (pIdx < primaryYes.length) {
      picked.push(primaryYes[pIdx]!);
      pIdx += 1;
    }
    if (picked.length < limit && hIdx < heteroYes.length) {
      picked.push(heteroYes[hIdx]!);
      hIdx += 1;
    }
  }
  return Object.freeze(picked);
}

async function withRetry<T>(fn: () => Promise<T>, maxAttempts = 3): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 1_000 * attempt));
      }
    }
  }
  throw lastError;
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

/**
 * 离线异构裁判重判核心编排器：
 * 1. 读取 `<report-dir>/raw/*.json`，提取共享唯一问题池；
 * 2. 按 `category × conversation` 执行确定性二维分层抽样（或全量 `all`）；
 * 3. 若为 `--dry-run`，仅输出抽样分布与缓存命中计划即返回（零 API 调用）；
 * 4. 严格复用 `STANDARD_JUDGE_SYSTEM_PROMPT` 与 `ADVERSARIAL_JUDGE_SYSTEM_PROMPT` 并发重判，
 *    支持 `--resume` JSONL 逐条落盘断点续判；
 * 5. 计算主裁判 vs 异构裁判准确率对照、Cohen's kappa、配对 McNemar's Test（含按 `recallTriggered` 拆分）
 *    以及最多 15 题代表性分歧案例，并写出 `<report-dir>/rejudge-report.{json,md}`。
 */
export async function runOfflineRejudge(
  options: RunOfflineRejudgeOptions,
): Promise<RunOfflineRejudgeResult> {
  const loaded = loadReportDirectoryArtifacts(options.reportDir);
  const targetRuns = options.runs !== undefined && options.runs.length > 0
    ? RUN_ORDER.filter((id) => options.runs!.includes(id) && loaded.availableRuns.includes(id))
    : [...loaded.availableRuns];
  if (targetRuns.length === 0) {
    throw new Error(`指定的 --runs 在 ${options.reportDir}/raw 中不存在（可用：${loaded.availableRuns.join(",")}）。`);
  }

  // 按 runId 索引全部现成 QA 记录。
  const recordsByRun = new Map<BenchmarkRunId, Map<string, QaRunRecord>>();
  const uniqueQuestionMap = new Map<string, RejudgeQuestionKey>();
  let primaryModelName = loaded.existingReport?.config.primaryJudgeModel ?? "unknown";

  for (const runId of targetRuns) {
    const runMap = new Map<string, QaRunRecord>();
    recordsByRun.set(runId, runMap);
    for (const art of loaded.artifacts) {
      if (art.runId !== runId) continue;
      for (const rec of art.records) {
        runMap.set(rec.qaId, rec);
        if (!uniqueQuestionMap.has(rec.qaId)) {
          uniqueQuestionMap.set(rec.qaId, {
            qaId: rec.qaId,
            sampleId: rec.sampleId,
            index: rec.index,
            category: rec.category,
          });
        }
        if (primaryModelName === "unknown" && rec.primaryJudge?.model) {
          primaryModelName = rec.primaryJudge.model;
        }
      }
    }
  }

  const allUniqueQuestions = [...uniqueQuestionMap.values()];
  const sampleSize = options.sampleSize ?? DEFAULT_REJUDGE_SAMPLE_SIZE;
  const seed = options.seed ?? DEFAULT_REJUDGE_SEED;
  const sampledQuestions = stratifiedSampleQuestions(allUniqueQuestions, sampleSize, seed);
  const sampledQaIds = new Set(sampledQuestions.map((q) => q.qaId));

  const byCategory = {} as Record<LocomoCategoryName, number>;
  for (const cat of LOCOMO_ALL_CATEGORIES) {
    byCategory[cat] = sampledQuestions.filter((q) => q.category === cat).length;
  }
  const byConversation: Record<string, number> = {};
  for (const q of sampledQuestions) {
    byConversation[q.sampleId] = (byConversation[q.sampleId] ?? 0) + 1;
  }

  const standardPromptHash = sha256Hex(STANDARD_JUDGE_SYSTEM_PROMPT);
  const adversarialPromptHash = sha256Hex(ADVERSARIAL_JUDGE_SYSTEM_PROMPT);
  const combinedPromptShortHash = sha256Hex(`${standardPromptHash}:${adversarialPromptHash}`).slice(0, 12);
  const cachePath = resolveRejudgeCachePath(options.reportDir, options.judgeModelName, combinedPromptShortHash);
  const cache = options.resume ? loadRejudgeCache(cachePath) : new Map<string, RejudgeCacheEntry>();

  // 组装待重判任务清单（仅包含所选 runs × 所抽 qaId）。
  const tasks: { readonly key: string; readonly runId: BenchmarkRunId; readonly record: QaRunRecord }[] = [];
  for (const runId of targetRuns) {
    const runMap = recordsByRun.get(runId)!;
    for (const q of sampledQuestions) {
      const rec = runMap.get(q.qaId);
      if (rec !== undefined && sampledQaIds.has(rec.qaId)) {
        tasks.push({ key: `${runId}:${rec.qaId}`, runId, record: rec });
      }
    }
  }

  let cacheHits = 0;
  for (const t of tasks) {
    if (cache.has(t.key)) cacheHits += 1;
  }
  const remainingLiveCalls = tasks.length - cacheHits;

  const dryRunSummary = Object.freeze({
    reportDir: options.reportDir,
    runs: Object.freeze(targetRuns),
    totalAvailableUniqueQuestions: allUniqueQuestions.length,
    sampledUniqueQuestions: sampledQuestions.length,
    totalTargetJudgments: tasks.length,
    cacheHits,
    remainingLiveCalls,
    byCategory: Object.freeze(byCategory),
    byConversation: Object.freeze(byConversation),
    standardJudgePromptSha256: standardPromptHash,
    adversarialJudgePromptSha256: adversarialPromptHash,
    cachePath,
  });

  if (options.dryRun) {
    return { dryRunSummary };
  }

  if (options.judgeClient === undefined && remainingLiveCalls > 0) {
    throw new Error("执行在线异构重判时必须提供 judgeClient（或传入 --dry-run 仅预览抽样与缓存计划）。");
  }

  const ledger = options.ledger ?? new CostLedger();
  const pricingTable = options.pricingTable ?? loadPricingTable();
  const maxOutputTokens = options.maxTokens ?? DEFAULT_REJUDGE_MAX_TOKENS;
  const disableReasoning = options.reasoningEffort === "none";
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_REJUDGE_CONCURRENCY));

  if (options.resume) {
    mkdirSync(path.dirname(cachePath), { recursive: true });
  }

  const heteroVerdicts = new Map<string, JudgeVerdictRecord>();
  let observedModelFromCache: string | undefined;
  for (const t of tasks) {
    const hit = cache.get(t.key);
    if (hit !== undefined) {
      heteroVerdicts.set(
        t.key,
        Object.freeze({
          verdict: hit.verdict,
          reason: hit.reason,
          model: hit.observedModel ?? hit.model,
          latencyMs: hit.latencyMs,
        }),
      );
      if (hit.observedModel) observedModelFromCache = hit.observedModel;
    }
  }

  const pendingTasks = tasks.filter((t) => !heteroVerdicts.has(t.key));
  let completedLive = 0;
  const stageBefore = ledger.snapshotStageTotals("judge_secondary");

  if (pendingTasks.length > 0) {
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (true) {
        const idx = cursor;
        cursor += 1;
        if (idx >= pendingTasks.length) return;
        const task = pendingTasks[idx]!;
        const verdict = await withRetry(() =>
          judgeSingleRecord({
            record: task.record,
            judgeClient: options.judgeClient!,
            judgeModelName: options.judgeModelName,
            ledger,
            stage: "judge_secondary",
            maxOutputTokens,
            disableReasoning,
          }),
        );
        const observedModel = ledger.getObservedModel("judge_secondary");
        const finalVerdict: JudgeVerdictRecord = Object.freeze({
          ...verdict,
          model: observedModel ?? verdict.model,
        });
        heteroVerdicts.set(task.key, finalVerdict);
        if (options.resume) {
          const cacheEntry: RejudgeCacheEntry = {
            key: task.key,
            runId: task.runId,
            qaId: task.record.qaId,
            sampleId: task.record.sampleId,
            verdict: finalVerdict.verdict,
            reason: finalVerdict.reason,
            model: options.judgeModelName,
            ...(observedModel !== undefined ? { observedModel } : {}),
            latencyMs: finalVerdict.latencyMs,
            cachedAt: new Date().toISOString(),
          };
          appendFileSync(cachePath, `${JSON.stringify(cacheEntry)}\n`, "utf8");
        }
        completedLive += 1;
        options.onProgress?.(cacheHits + completedLive, tasks.length, cacheHits);
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, pendingTasks.length) }, () => worker());
    await Promise.all(workers);
  }

  const stageAfter = ledger.snapshotStageTotals("judge_secondary");
  const promptTokens = stageAfter.promptTokens - stageBefore.promptTokens;
  const completionTokens = stageAfter.completionTokens - stageBefore.completionTokens;
  const observedHeteroModel =
    ledger.getObservedModel("judge_secondary")
    ?? observedModelFromCache
    ?? options.judgeModelName;
  const estimatedUsd = round6(
    calculateUsdCost(promptTokens, completionTokens, observedHeteroModel, pricingTable),
  );

  // 1. 汇总主裁判 vs 异构裁判准确率对照表（分 Run 与 5 类别）。
  const accuracyComparison: RunRejudgeAccuracySummary[] = [];
  const interRaterAgreement: InterRaterAgreementEntry[] = [];
  const pooledPairs: { readonly primary: "CORRECT" | "WRONG"; readonly secondary: "CORRECT" | "WRONG" }[] = [];
  const allDisagreements: DisagreementCase[] = [];

  for (const runId of targetRuns) {
    const runTasks = tasks.filter((t) => t.runId === runId);
    const std4Tasks = runTasks.filter((t) => t.record.categoryId !== 5);

    const calcRate = (
      items: readonly (typeof runTasks)[number][],
      pick: (t: (typeof runTasks)[number]) => "CORRECT" | "WRONG" | undefined,
    ): number | undefined => {
      const judged = items.map(pick).filter((v): v is "CORRECT" | "WRONG" => v !== undefined);
      if (judged.length === 0) return undefined;
      return round4(judged.filter((v) => v === "CORRECT").length / judged.length);
    };

    const primaryStd4 = calcRate(std4Tasks, (t) => t.record.primaryJudge?.verdict);
    const heteroStd4 = calcRate(std4Tasks, (t) => heteroVerdicts.get(t.key)?.verdict) ?? 0;
    const primaryAll5 = calcRate(runTasks, (t) => t.record.primaryJudge?.verdict);
    const heteroAll5 = calcRate(runTasks, (t) => heteroVerdicts.get(t.key)?.verdict) ?? 0;

    const catBreakdown = LOCOMO_ALL_CATEGORIES.map((category) => {
      const catTasks = runTasks.filter((t) => t.record.category === category);
      const pAcc = calcRate(catTasks, (t) => t.record.primaryJudge?.verdict);
      const hAcc = calcRate(catTasks, (t) => heteroVerdicts.get(t.key)?.verdict) ?? 0;
      return Object.freeze({
        category,
        count: catTasks.length,
        ...(pAcc !== undefined ? { primaryAcc: pAcc } : {}),
        heteroAcc: hAcc,
        ...(pAcc !== undefined ? { deltaAcc: round4(hAcc - pAcc) } : {}),
      });
    });

    accuracyComparison.push(Object.freeze({
      runId,
      sampledTotal: runTasks.length,
      sampledStandard4: std4Tasks.length,
      ...(primaryStd4 !== undefined ? { primaryStandard4Acc: primaryStd4, deltaStandard4Acc: round4(heteroStd4 - primaryStd4) } : {}),
      heteroStandard4Acc: heteroStd4,
      ...(primaryAll5 !== undefined ? { primaryAll5Acc: primaryAll5, deltaAll5Acc: round4(heteroAll5 - primaryAll5) } : {}),
      heteroAll5Acc: heteroAll5,
      byCategory: Object.freeze(catBreakdown),
    }));

    // 2. 分 Run 计算裁判间一致率与 Cohen's kappa，并收集分歧案例。
    const runPairs: { readonly primary: "CORRECT" | "WRONG"; readonly secondary: "CORRECT" | "WRONG" }[] = [];
    for (const t of runTasks) {
      const primary = t.record.primaryJudge;
      const hetero = heteroVerdicts.get(t.key);
      if (primary === undefined || hetero === undefined) continue;
      const pair = { primary: primary.verdict, secondary: hetero.verdict };
      runPairs.push(pair);
      pooledPairs.push(pair);

      if (primary.verdict !== hetero.verdict) {
        allDisagreements.push(Object.freeze({
          runId,
          qaId: t.record.qaId,
          sampleId: t.record.sampleId,
          category: t.record.category,
          recallTriggered: t.record.recallTriggered,
          question: t.record.question,
          ...(t.record.referenceAnswer !== undefined ? { referenceAnswer: t.record.referenceAnswer } : {}),
          ...(t.record.adversarialAnswer !== undefined ? { adversarialAnswer: t.record.adversarialAnswer } : {}),
          modelAnswer: t.record.modelAnswer,
          primaryVerdict: primary.verdict,
          primaryReason: primary.reason,
          heteroVerdict: hetero.verdict,
          heteroReason: hetero.reason,
        }));
      }
    }

    const runKappa = computeCohensKappa(runPairs);
    interRaterAgreement.push(Object.freeze({
      scope: runId,
      sampleSize: runKappa.sampleSize,
      rawAgreementRate: runKappa.rawAgreementRate,
      cohensKappa: runKappa.cohensKappa,
      bothCorrect: runKappa.bothCorrect,
      bothWrong: runKappa.bothWrong,
      primaryOnlyCorrect: runKappa.primaryOnlyCorrect,
      heteroOnlyCorrect: runKappa.secondaryOnlyCorrect,
    }));
  }

  const pooledKappa = computeCohensKappa(pooledPairs);
  interRaterAgreement.push(Object.freeze({
    scope: "ALL",
    sampleSize: pooledKappa.sampleSize,
    rawAgreementRate: pooledKappa.rawAgreementRate,
    cohensKappa: pooledKappa.cohensKappa,
    bothCorrect: pooledKappa.bothCorrect,
    bothWrong: pooledKappa.bothWrong,
    primaryOnlyCorrect: pooledKappa.primaryOnlyCorrect,
    heteroOnlyCorrect: pooledKappa.secondaryOnlyCorrect,
  }));

  // 3. 配对 McNemar's Test（Run B vs Run A）：同时统计总体 4类/5类 及按 Run B recallTriggered 拆分。
  let pairedMcNemar: RejudgeReport["pairedMcNemar"];
  if (targetRuns.includes("A") && targetRuns.includes("B")) {
    const mapA = recordsByRun.get("A")!;
    const mapB = recordsByRun.get("B")!;
    const buildMcNemarBundle = (mode: "hetero" | "primary") => {
      const pairsAll5: { bCorrect: boolean; aCorrect: boolean; isStd4: boolean; recallTriggered: boolean }[] = [];
      for (const q of sampledQuestions) {
        const recA = mapA.get(q.qaId);
        const recB = mapB.get(q.qaId);
        if (recA === undefined || recB === undefined) continue;
        const vA = mode === "hetero" ? heteroVerdicts.get(`A:${q.qaId}`)?.verdict : recA.primaryJudge?.verdict;
        const vB = mode === "hetero" ? heteroVerdicts.get(`B:${q.qaId}`)?.verdict : recB.primaryJudge?.verdict;
        if (vA === undefined || vB === undefined) continue;
        pairsAll5.push({
          aCorrect: vA === "CORRECT",
          bCorrect: vB === "CORRECT",
          isStd4: recB.categoryId !== 5,
          recallTriggered: recB.recallTriggered,
        });
      }
      if (pairsAll5.length === 0) return undefined;
      const std4 = pairsAll5.filter((p) => p.isStd4);
      return Object.freeze({
        standard4: computeMcNemarTest(std4),
        all5: computeMcNemarTest(pairsAll5),
        recallTriggeredTrueAll5: computeMcNemarTest(pairsAll5.filter((p) => p.recallTriggered)),
        recallTriggeredFalseAll5: computeMcNemarTest(pairsAll5.filter((p) => !p.recallTriggered)),
        recallTriggeredTrueStandard4: computeMcNemarTest(std4.filter((p) => p.recallTriggered)),
        recallTriggeredFalseStandard4: computeMcNemarTest(std4.filter((p) => !p.recallTriggered)),
      });
    };

    const heteroBundle = buildMcNemarBundle("hetero");
    const primaryBundle = buildMcNemarBundle("primary");
    if (heteroBundle !== undefined) {
      pairedMcNemar = Object.freeze({
        hetero: heteroBundle,
        ...(primaryBundle !== undefined ? { primary: primaryBundle } : {}),
      });
    }
  }

  const primaryCorrectHeteroWrong = allDisagreements.filter((d) => d.primaryVerdict === "CORRECT").length;
  const primaryWrongHeteroCorrect = allDisagreements.filter((d) => d.heteroVerdict === "CORRECT").length;
  const sampledCases = selectRepresentativeDisagreements(
    allDisagreements,
    DEFAULT_DISAGREEMENT_SAMPLE_LIMIT,
    seed,
  );

  const report: RejudgeReport = Object.freeze({
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    reportDir: options.reportDir,
    runs: Object.freeze(targetRuns),
    sampling: Object.freeze({
      requestedSampleSize: sampleSize,
      actualUniqueQuestions: sampledQuestions.length,
      totalAvailableUniqueQuestions: allUniqueQuestions.length,
      seed,
      byCategory: Object.freeze(byCategory),
      byConversation: Object.freeze(byConversation),
    }),
    judges: Object.freeze({
      primaryModel: primaryModelName,
      configuredHeteroModel: options.judgeModelName,
      observedHeteroModel,
      standardJudgePromptSha256: standardPromptHash,
      adversarialJudgePromptSha256: adversarialPromptHash,
      maxTokens: maxOutputTokens,
      ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(options.thinking !== undefined ? { thinking: options.thinking } : {}),
    }),
    execution: Object.freeze({
      totalJudgments: tasks.length,
      cacheHits,
      liveCalls: pendingTasks.length,
      promptTokens,
      completionTokens,
      estimatedUsd,
      ...(options.resume ? { cachePath } : {}),
    }),
    accuracyComparison: Object.freeze(accuracyComparison),
    interRaterAgreement: Object.freeze(interRaterAgreement),
    ...(pairedMcNemar !== undefined ? { pairedMcNemar } : {}),
    disagreementSummary: Object.freeze({
      totalDisagreements: allDisagreements.length,
      primaryCorrectHeteroWrong,
      primaryWrongHeteroCorrect,
      sampledCases,
    }),
  });

  const outPrefix = options.outPrefix ?? "rejudge-report";
  const reportJsonPath = path.join(options.reportDir, `${outPrefix}.json`);
  const reportMdPath = path.join(options.reportDir, `${outPrefix}.md`);
  writeFileSync(reportJsonPath, JSON.stringify(report, null, 2), "utf8");
  writeFileSync(reportMdPath, formatRejudgeReportMarkdown(report), "utf8");

  return {
    report,
    reportJsonPath,
    reportMdPath,
    dryRunSummary,
  };
}

/** 渲染离线异构重判 Markdown 报告。 */
export function formatRejudgeReportMarkdown(report: RejudgeReport): string {
  const lines: string[] = [];
  lines.push(`# LoCoMo 离线异构裁判重判报告`);
  lines.push("");
  lines.push("## 1. 审计元数据");
  lines.push("");
  lines.push(`- 生成时间：\`${report.generatedAt}\``);
  lines.push(`- 源评测目录：\`${report.reportDir}\``);
  lines.push(`- 重判对照组：\`${report.runs.map((r) => `Run ${r}`).join(" / ")}\``);
  lines.push(
    `- 抽样规模：\`${report.sampling.actualUniqueQuestions} / ${report.sampling.totalAvailableUniqueQuestions}\` 唯一题目（请求 \`${String(report.sampling.requestedSampleSize)}\`，seed \`${report.sampling.seed}\`）`,
  );
  lines.push(`- 主裁判模型：\`${report.judges.primaryModel}\``);
  lines.push(
    `- 异构裁判模型：配置 \`${report.judges.configuredHeteroModel}\` ｜ 实际返回版本 \`${report.judges.observedHeteroModel}\``,
  );
  lines.push(
    `- 输出控制：\`maxTokens=${report.judges.maxTokens}\`${report.judges.reasoningEffort ? ` ｜ \`reasoning_effort=${report.judges.reasoningEffort}\`` : ""}${report.judges.thinking ? ` ｜ \`thinking=${report.judges.thinking}\`` : ""}`,
  );
  lines.push(`- Prompt SHA-256（与主裁判 100% 同口径）：`);
  lines.push(`  - Standard Judge Prompt (Cat 1–4): \`${report.judges.standardJudgePromptSha256}\``);
  lines.push(`  - Adversarial Judge Prompt (Cat 5): \`${report.judges.adversarialJudgePromptSha256}\``);
  lines.push(
    `- 执行账单：总判定 \`${report.execution.totalJudgments}\`（缓存命中 \`${report.execution.cacheHits}\`，实调 \`${report.execution.liveCalls}\`），Token \`${report.execution.promptTokens} in / ${report.execution.completionTokens} out\`，估算费用 \`$${report.execution.estimatedUsd.toFixed(4)}\``,
  );
  lines.push("");

  // 表 1：主裁判 vs 异构裁判准确率对照
  lines.push("## 2. 主裁判 vs. 异构裁判准确率对照表");
  lines.push("");
  lines.push("| 对照组 | 抽样题数 (4类/5类) | 4类 主裁判 | 4类 异构裁判 | 4类 Δ | **5类 主裁判** | **5类 异构裁判** | **5类 Δ** |");
  lines.push("| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |");
  for (const row of report.accuracyComparison) {
    lines.push(
      `| Run ${row.runId} | ${row.sampledStandard4} / ${row.sampledTotal} | ${pct(row.primaryStandard4Acc)} | ${pct(row.heteroStandard4Acc)} | ${signedPct(row.deltaStandard4Acc)} | **${pct(row.primaryAll5Acc)}** | **${pct(row.heteroAll5Acc)}** | **${signedPct(row.deltaAll5Acc)}** |`,
    );
  }
  lines.push("");

  lines.push("### 2.1 Category 1–5 明细（主裁判 / 异构裁判）");
  lines.push("");
  lines.push(`| 类别 | ${report.accuracyComparison.map((r) => `Run ${r.runId} (主 / 异构 / Δ)`).join(" | ")} |`);
  lines.push(`| :--- | ${report.accuracyComparison.map(() => ":---:").join(" | ")} |`);
  for (const cat of LOCOMO_ALL_CATEGORIES) {
    const cells = report.accuracyComparison.map((r) => {
      const c = r.byCategory.find((x) => x.category === cat);
      if (c === undefined) return "N/A";
      return `${pct(c.primaryAcc)} / ${pct(c.heteroAcc)} (${signedPct(c.deltaAcc)}, n=${c.count})`;
    });
    lines.push(`| \`${cat}\` | ${cells.join(" | ")} |`);
  }
  lines.push("");

  // 表 2：裁判间一致性
  lines.push("## 3. 裁判间一致性指标（Agreement % & Cohen's κ）");
  lines.push("");
  lines.push("| 范围 | 配对题数 | 原始一致率 (Agreement) | **Cohen's κ** | 双对 | 双错 | 仅主判对 | 仅异构判对 |");
  lines.push("| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |");
  for (const row of report.interRaterAgreement) {
    const label = row.scope === "ALL" ? "**总计 (Pooled)**" : `Run ${row.scope}`;
    lines.push(
      `| ${label} | ${row.sampleSize} | ${pct(row.rawAgreementRate)} | **${row.cohensKappa.toFixed(4)}** | ${row.bothCorrect} | ${row.bothWrong} | ${row.primaryOnlyCorrect} | ${row.heteroOnlyCorrect} |`,
    );
  }
  lines.push("");

  // 表 3：配对 McNemar's Test
  if (report.pairedMcNemar !== undefined) {
    lines.push("## 4. 异构裁判下的配对 McNemar's Test（Run B vs. Run A）");
    lines.push("");
    lines.push("| 切片 | 配对题数 n | Run A | Run B | Δ (B-A) | onlyB | onlyA | 校正 χ² | **Exact p-value** |");
    lines.push("| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |");
    const rows: readonly [string, McNemarTestResult][] = [
      ["总体 4 类 (Cat 1–4)", report.pairedMcNemar.hetero.standard4],
      ["**总体 5 类 (All Cat 1–5)**", report.pairedMcNemar.hetero.all5],
      ["`recallTriggered = true` (5类)", report.pairedMcNemar.hetero.recallTriggeredTrueAll5],
      ["`recallTriggered = false` (5类)", report.pairedMcNemar.hetero.recallTriggeredFalseAll5],
      ["`recallTriggered = true` (4类)", report.pairedMcNemar.hetero.recallTriggeredTrueStandard4],
      ["`recallTriggered = false` (4类)", report.pairedMcNemar.hetero.recallTriggeredFalseStandard4],
    ];
    for (const [label, stats] of rows) {
      lines.push(
        `| ${label} | ${stats.n} | ${pct(stats.rateA)} | ${pct(stats.rateB)} | ${signedPct(stats.deltaBMinusA)} | ${stats.onlyB} | ${stats.onlyA} | ${stats.chiSquareCorrected.toFixed(4)} | **${stats.exactPValue.toFixed(6)}** |`,
      );
    }
    lines.push("");

    if (report.pairedMcNemar.primary !== undefined) {
      lines.push("### 4.1 同期同样本主裁判配对 McNemar 对照");
      lines.push("");
      lines.push("| 切片 | 配对题数 n | Run A | Run B | onlyB | onlyA | Exact p-value |");
      lines.push("| :--- | :---: | :---: | :---: | :---: | :---: | :---: |");
      const pRows: readonly [string, McNemarTestResult][] = [
        ["总体 4 类 (Cat 1–4)", report.pairedMcNemar.primary.standard4],
        ["总体 5 类 (All Cat 1–5)", report.pairedMcNemar.primary.all5],
        ["`recallTriggered = true` (5类)", report.pairedMcNemar.primary.recallTriggeredTrueAll5],
        ["`recallTriggered = false` (5类)", report.pairedMcNemar.primary.recallTriggeredFalseAll5],
      ];
      for (const [label, stats] of pRows) {
        lines.push(
          `| ${label} | ${stats.n} | ${pct(stats.rateA)} | ${pct(stats.rateB)} | ${stats.onlyB} | ${stats.onlyA} | ${stats.exactPValue.toFixed(6)} |`,
        );
      }
      lines.push("");
    }
  }

  // 4. 分歧抽样剖析
  lines.push(`## 5. 分歧抽样剖析（共 ${report.disagreementSummary.totalDisagreements} 题分歧，展示 ${report.disagreementSummary.sampledCases.length} 题）`);
  lines.push("");
  lines.push(
    `- 方向统计：主裁判 CORRECT / 异构裁判 WRONG = **${report.disagreementSummary.primaryCorrectHeteroWrong}** 题；主裁判 WRONG / 异构裁判 CORRECT = **${report.disagreementSummary.primaryWrongHeteroCorrect}** 题。`,
  );
  lines.push("");
  if (report.disagreementSummary.sampledCases.length === 0) {
    lines.push("（两裁判在抽样集上 100% 一致，无分歧案例。）");
  } else {
    for (let i = 0; i < report.disagreementSummary.sampledCases.length; i += 1) {
      const c = report.disagreementSummary.sampledCases[i]!;
      lines.push(`### ${i + 1}. [Run ${c.runId}] \`${c.qaId}\` (\`${c.sampleId}\` / \`${c.category}\` / recall=${c.recallTriggered})`);
      lines.push(`- **Question:** ${c.question}`);
      if (c.category === "adversarial") {
        lines.push(`- **Adversarial Distractor:** ${c.adversarialAnswer ?? "(none)"}`);
      } else {
        lines.push(`- **Gold Reference:** ${c.referenceAnswer ?? "(none)"}`);
      }
      lines.push(`- **Model Answer:** ${c.modelAnswer}`);
      lines.push(`- **Primary Judge (${c.primaryVerdict}):** ${c.primaryReason}`);
      lines.push(`- **Hetero Judge (${c.heteroVerdict}):** ${c.heteroReason}`);
      lines.push("");
    }
  }

  return lines.join("\n");
}

function pct(value: number | undefined): string {
  if (value === undefined) return "N/A";
  return `${(value * 100).toFixed(2)}%`;
}

function signedPct(value: number | undefined): string {
  if (value === undefined) return "N/A";
  const sign = value > 0 ? "+" : "";
  return `${sign}${(value * 100).toFixed(2)}%`;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function createLiveHeteroJudgeClient(
  args: RejudgeCliArgs,
  ledger: CostLedger,
): { readonly client: LlmClient; readonly modelName: string } {
  const modelName =
    args.judgeModel
    ?? process.env["LOCOMO_REJUDGE_MODEL"]?.trim()
    ?? process.env["LOCOMO_SECONDARY_JUDGE_MODEL"]?.trim();
  if (!modelName) {
    throw new Error(
      "未指定异构裁判模型：请传入 --judge-model <model> 或设置 LOCOMO_REJUDGE_MODEL / LOCOMO_SECONDARY_JUDGE_MODEL。",
    );
  }

  const provider =
    args.judgeProvider
    ?? process.env["LOCOMO_REJUDGE_PROVIDER"]?.trim()
    ?? process.env["LOCOMO_SECONDARY_JUDGE_PROVIDER"]?.trim()
    ?? "openai_compatible";

  const baseUrl =
    args.judgeBaseUrl
    ?? process.env["LOCOMO_REJUDGE_BASE_URL"]?.trim()
    ?? process.env["LOCOMO_SECONDARY_JUDGE_BASE_URL"]?.trim();

  const apiKey = args.judgeApiKeyEnv !== undefined
    ? process.env[args.judgeApiKeyEnv]?.trim()
    : (
      process.env["LOCOMO_REJUDGE_API_KEY"]?.trim()
      ?? process.env["LOCOMO_SECONDARY_JUDGE_API_KEY"]?.trim()
    );
  if (!apiKey) {
    const expectedEnv = args.judgeApiKeyEnv ?? "LOCOMO_REJUDGE_API_KEY (或 LOCOMO_SECONDARY_JUDGE_API_KEY)";
    throw new Error(`未找到异构裁判 API Key：请先在环境或 .env 中配置 ${expectedEnv}。`);
  }

  const providerOptions: Record<string, unknown> = {};
  if (args.reasoningEffort !== undefined && args.reasoningEffort !== "none") {
    providerOptions["reasoning_effort"] = args.reasoningEffort;
  }
  if (args.thinking !== undefined) {
    providerOptions["thinking"] = { type: args.thinking };
  }

  const interceptedFetch = ledger.createFetchInterceptor(globalThis.fetch);
  const router = new ModelRouter()
    .registerProvider("openai", openAIProvider)
    .registerProvider("openai_compatible", openAICompatibleProvider)
    .registerProvider("anthropic", anthropicProvider)
    .registerProvider("gemini", geminiProvider);

  router.registerProfile("slow_planner", {
    provider,
    model: modelName,
    apiKey,
    ...(baseUrl ? { baseUrl } : {}),
    ...(Object.keys(providerOptions).length > 0 ? { providerOptions } : {}),
    fetch: interceptedFetch,
  });

  return {
    client: new CostTrackingLlmClient(router, ledger),
    modelName,
  };
}

async function main(): Promise<void> {
  const envPath = path.resolve(repoRoot, ".env");
  if (existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }
  const args = parseRejudgeCliArgs(process.argv.slice(2));
  const ledger = new CostLedger();
  const pricingTable = loadPricingTable(args.pricingPath);

  if (args.dryRun) {
    const modelName =
      args.judgeModel
      ?? process.env["LOCOMO_REJUDGE_MODEL"]?.trim()
      ?? process.env["LOCOMO_SECONDARY_JUDGE_MODEL"]?.trim()
      ?? "dry-run-judge";
    const result = await runOfflineRejudge({
      reportDir: args.reportDir,
      ...(args.runs !== undefined ? { runs: args.runs } : {}),
      sampleSize: args.sampleSize,
      seed: args.seed,
      judgeModelName: modelName,
      maxTokens: args.maxTokens,
      ...(args.reasoningEffort !== undefined ? { reasoningEffort: args.reasoningEffort } : {}),
      ...(args.thinking !== undefined ? { thinking: args.thinking } : {}),
      concurrency: args.concurrency,
      resume: args.resume,
      dryRun: true,
      ledger,
      pricingTable,
      outPrefix: args.outPrefix,
    });
    const s = result.dryRunSummary;
    console.log([
      "[rejudge][dry-run] 离线异构重判抽样与缓存计划校验通过（零 API 调用）：",
      `  - reportDir: ${s.reportDir}`,
      `  - runs: ${s.runs.join(",")}`,
      `  - sampledUniqueQuestions: ${s.sampledUniqueQuestions} / ${s.totalAvailableUniqueQuestions}`,
      `  - totalTargetJudgments: ${s.totalTargetJudgments} (cacheHits=${s.cacheHits}, remainingLiveCalls=${s.remainingLiveCalls})`,
      `  - byCategory: ${LOCOMO_ALL_CATEGORIES.map((c) => `${c}=${s.byCategory[c]}`).join(", ")}`,
      `  - byConversation: ${Object.entries(s.byConversation).map(([k, v]) => `${k}=${v}`).join(", ")}`,
      `  - standardJudgePromptSha256: ${s.standardJudgePromptSha256}`,
      `  - adversarialJudgePromptSha256: ${s.adversarialJudgePromptSha256}`,
      `  - cachePath: ${s.cachePath}`,
    ].join("\n"));
    return;
  }

  const liveJudge = createLiveHeteroJudgeClient(args, ledger);
  const result = await runOfflineRejudge({
    reportDir: args.reportDir,
    ...(args.runs !== undefined ? { runs: args.runs } : {}),
    sampleSize: args.sampleSize,
    seed: args.seed,
    judgeClient: liveJudge.client,
    judgeModelName: liveJudge.modelName,
    maxTokens: args.maxTokens,
    ...(args.reasoningEffort !== undefined ? { reasoningEffort: args.reasoningEffort } : {}),
    ...(args.thinking !== undefined ? { thinking: args.thinking } : {}),
    concurrency: args.concurrency,
    resume: args.resume,
    dryRun: false,
    ledger,
    pricingTable,
    outPrefix: args.outPrefix,
    onProgress: (completed, total, fromCache) => {
      if (completed % 25 === 0 || completed === total) {
        console.log(`[rejudge] progress: ${completed}/${total} (cacheHits=${fromCache})`);
      }
    },
  });

  if (result.report !== undefined) {
    console.log("\n" + formatRejudgeReportMarkdown(result.report));
    console.log(`\n[rejudge] 工件已落盘：\n  - ${result.reportMdPath}\n  - ${result.reportJsonPath}`);
  }
}

const isDirectExecution = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((error) => {
    console.error("LOCOMO_REJUDGE_FAILED:", error);
    process.exit(1);
  });
}

// Re-export standard category list for downstream test assertions.
export { LOCOMO_STANDARD_CATEGORIES };
