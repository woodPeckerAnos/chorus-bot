import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { calculateUsdCost, CostLedger, loadPricingTable } from "../cost-ledger.js";
import {
  ADVERSARIAL_JUDGE_SYSTEM_PROMPT,
  judgeSingleRecord,
  STANDARD_JUDGE_SYSTEM_PROMPT,
} from "../evaluator.js";
import { loadRejudgeCache, loadReportDirectoryArtifacts, resolveRejudgeCachePath } from "./io.js";
import { formatRejudgeReportMarkdown } from "./markdown.js";
import { round6 } from "./metrics.js";
import { stratifiedSampleQuestions } from "./sampling.js";
import { buildRejudgeSummary } from "./summary.js";
import {
  DEFAULT_REJUDGE_CONCURRENCY,
  DEFAULT_REJUDGE_MAX_TOKENS,
  DEFAULT_REJUDGE_SAMPLE_SIZE,
  DEFAULT_REJUDGE_SEED,
  RUN_ORDER,
  type RejudgeCacheEntry,
  type RejudgeQuestionKey,
  type RejudgeReport,
  type RejudgeTask,
  type RunOfflineRejudgeOptions,
  type RunOfflineRejudgeResult,
} from "./types.js";
import { sha256Hex } from "../runners.js";
import {
  LOCOMO_ALL_CATEGORIES,
  type BenchmarkRunId,
  type JudgeVerdictRecord,
  type LocomoCategoryName,
  type QaRunRecord,
} from "../types.js";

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
  const targetRuns =
    options.runs !== undefined && options.runs.length > 0
      ? RUN_ORDER.filter((id) => options.runs!.includes(id) && loaded.availableRuns.includes(id))
      : [...loaded.availableRuns];
  if (targetRuns.length === 0) {
    throw new Error(
      `指定的 --runs 在 ${options.reportDir}/raw 中不存在（可用：${loaded.availableRuns.join(",")}）。`,
    );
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
  const combinedPromptShortHash = sha256Hex(`${standardPromptHash}:${adversarialPromptHash}`).slice(
    0,
    12,
  );
  const cachePath = resolveRejudgeCachePath(
    options.reportDir,
    options.judgeModelName,
    combinedPromptShortHash,
  );
  const cache = options.resume ? loadRejudgeCache(cachePath) : new Map<string, RejudgeCacheEntry>();

  // 组装待重判任务清单（仅包含所选 runs × 所抽 qaId）。
  const tasks: RejudgeTask[] = [];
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
    throw new Error(
      "执行在线异构重判时必须提供 judgeClient（或传入 --dry-run 仅预览抽样与缓存计划）。",
    );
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

    const workers = Array.from({ length: Math.min(concurrency, pendingTasks.length) }, () =>
      worker(),
    );
    await Promise.all(workers);
  }

  const stageAfter = ledger.snapshotStageTotals("judge_secondary");
  const promptTokens = stageAfter.promptTokens - stageBefore.promptTokens;
  const completionTokens = stageAfter.completionTokens - stageBefore.completionTokens;
  const observedHeteroModel =
    ledger.getObservedModel("judge_secondary") ?? observedModelFromCache ?? options.judgeModelName;
  const estimatedUsd = round6(
    calculateUsdCost(promptTokens, completionTokens, observedHeteroModel, pricingTable),
  );

  const { accuracyComparison, interRaterAgreement, pairedMcNemar, disagreementSummary } =
    buildRejudgeSummary({
      targetRuns,
      tasks,
      heteroVerdicts,
      recordsByRun,
      sampledQuestions,
      seed,
    });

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
      ...(options.reasoningEffort !== undefined
        ? { reasoningEffort: options.reasoningEffort }
        : {}),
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
    disagreementSummary,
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
