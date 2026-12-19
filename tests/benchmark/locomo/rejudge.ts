/**
 * LoCoMo 离线重判模块入口（含 CLI 入口）。
 *
 * 保留原有重判公共导出，并负责加载报告、运行离线重判及输出 Markdown。`./rejudge/`
 * 下按层次拆分参数解析、抽样、McNemar/一致性统计、缓存 I/O、Markdown、live judge 客户端、
 * 汇总与执行器，具体类型位于 `./rejudge/types.ts`。
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CostLedger, loadPricingTable } from "./cost-ledger.js";
import { parseRejudgeCliArgs } from "./rejudge/args.js";
import { createLiveHeteroJudgeClient } from "./rejudge/live-client.js";
import { formatRejudgeReportMarkdown } from "./rejudge/markdown.js";
import { runOfflineRejudge } from "./rejudge/runner.js";
import { LOCOMO_ALL_CATEGORIES } from "./types.js";

export { parseRejudgeCliArgs } from "./rejudge/args.js";
export {
  loadRejudgeCache,
  loadReportDirectoryArtifacts,
  resolveRejudgeCachePath,
} from "./rejudge/io.js";
export { formatRejudgeReportMarkdown } from "./rejudge/markdown.js";
export { computeMcNemarTest } from "./rejudge/metrics.js";
export { runOfflineRejudge } from "./rejudge/runner.js";
export {
  selectRepresentativeDisagreements,
  stratifiedSampleQuestions,
} from "./rejudge/sampling.js";
export {
  DEFAULT_DISAGREEMENT_SAMPLE_LIMIT,
  DEFAULT_REJUDGE_CONCURRENCY,
  DEFAULT_REJUDGE_MAX_TOKENS,
  DEFAULT_REJUDGE_SAMPLE_SIZE,
  DEFAULT_REJUDGE_SEED,
  type DisagreementCase,
  type InterRaterAgreementEntry,
  type McNemarTestResult,
  type RejudgeCacheEntry,
  type RejudgeCliArgs,
  type RejudgeQuestionKey,
  type RejudgeReport,
  type RunOfflineRejudgeOptions,
  type RunOfflineRejudgeResult,
  type RunRejudgeAccuracySummary,
} from "./rejudge/types.js";
// Re-export standard category list for downstream test assertions.
export { LOCOMO_STANDARD_CATEGORIES } from "./types.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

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
      args.judgeModel ??
      process.env["LOCOMO_REJUDGE_MODEL"]?.trim() ??
      process.env["LOCOMO_SECONDARY_JUDGE_MODEL"]?.trim() ??
      "dry-run-judge";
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
    console.log(
      [
        "[rejudge][dry-run] 离线异构重判抽样与缓存计划校验通过（零 API 调用）：",
        `  - reportDir: ${s.reportDir}`,
        `  - runs: ${s.runs.join(",")}`,
        `  - sampledUniqueQuestions: ${s.sampledUniqueQuestions} / ${s.totalAvailableUniqueQuestions}`,
        `  - totalTargetJudgments: ${s.totalTargetJudgments} (cacheHits=${s.cacheHits}, remainingLiveCalls=${s.remainingLiveCalls})`,
        `  - byCategory: ${LOCOMO_ALL_CATEGORIES.map((c) => `${c}=${s.byCategory[c]}`).join(", ")}`,
        `  - byConversation: ${Object.entries(s.byConversation)
          .map(([k, v]) => `${k}=${v}`)
          .join(", ")}`,
        `  - standardJudgePromptSha256: ${s.standardJudgePromptSha256}`,
        `  - adversarialJudgePromptSha256: ${s.adversarialJudgePromptSha256}`,
        `  - cachePath: ${s.cachePath}`,
      ].join("\n"),
    );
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
    console.log(
      `\n[rejudge] 工件已落盘：\n  - ${result.reportMdPath}\n  - ${result.reportJsonPath}`,
    );
  }
}

const isDirectExecution =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((error) => {
    console.error("LOCOMO_REJUDGE_FAILED:", error);
    process.exit(1);
  });
}
