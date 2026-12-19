import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeLlmClient } from "@chorus-bot/llm";
import {
  ADVERSARIAL_JUDGE_SYSTEM_PROMPT,
  computeCohensKappa,
  STANDARD_JUDGE_SYSTEM_PROMPT,
} from "../evaluator.js";
import {
  computeMcNemarTest,
  formatRejudgeReportMarkdown,
  parseRejudgeCliArgs,
  runOfflineRejudge,
  stratifiedSampleQuestions,
  type RejudgeQuestionKey,
} from "../rejudge.js";
import { sha256Hex } from "../runners.js";
import {
  LOCOMO_ALL_CATEGORIES,
  LOCOMO_CATEGORY_MAP,
  type BenchmarkRunId,
  type ConversationRunArtifact,
  type LocomoCategoryId,
  type QaRunRecord,
} from "../types.js";

const tempDirs: string[] = [];

function createTempReportDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "locomo-rejudge-test-"));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, "raw"), { recursive: true });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function buildSyntheticRawFixtures(reportDir: string): {
  readonly runARecords: readonly QaRunRecord[];
  readonly runBRecords: readonly QaRunRecord[];
} {
  // 2 段对话 × 5 类别 × 2 题 = 20 道唯一题（覆盖 Cat 1–5 与 recallTriggered = true/false）
  const sampleIds = ["conv-1", "conv-2"] as const;
  const catIds: readonly LocomoCategoryId[] = [1, 2, 3, 4, 5];
  const runARecords: QaRunRecord[] = [];
  const runBRecords: QaRunRecord[] = [];

  for (const sampleId of sampleIds) {
    const convA: QaRunRecord[] = [];
    const convB: QaRunRecord[] = [];
    let index = 0;

    for (const catId of catIds) {
      const category = LOCOMO_CATEGORY_MAP[catId];
      for (let sub = 0; sub < 2; sub += 1) {
        const qaId = `${sampleId}#${index}`;
        const isAdv = catId === 5;
        // 设定 Run B 的 recallTriggered 分布：sub === 0 触发检索，sub === 1 未触发检索。
        const bRecall = sub === 0;
        // 主裁判预设结果：Run B 稍高，且制造部分分歧供 Cohen's kappa 与分歧抽样校验。
        const primaryA: "CORRECT" | "WRONG" = index % 2 === 0 ? "CORRECT" : "WRONG";
        const primaryB: "CORRECT" | "WRONG" = bRecall
          ? "CORRECT"
          : index % 3 === 0
            ? "CORRECT"
            : "WRONG";

        const makeRecord = (
          runId: BenchmarkRunId,
          recallTriggered: boolean,
          primaryVerdict: "CORRECT" | "WRONG",
        ): QaRunRecord => ({
          qaId,
          sampleId,
          index,
          runId,
          categoryId: catId,
          category,
          question: `Question ${qaId} (${category})`,
          ...(isAdv
            ? { adversarialAnswer: `Distractor for ${qaId}` }
            : { referenceAnswer: `Gold answer for ${qaId}` }),
          evidenceDiaIds: [`D1:${index + 1}`],
          modelAnswer: `Model ${runId} answer for ${qaId}`,
          latencyMs: 120,
          promptTokens: 500,
          completionTokens: 20,
          step0PromptTokens: runId === "B" ? 300 : 0,
          step0CompletionTokens: runId === "B" ? 15 : 0,
          recallEmbedTokens: recallTriggered ? 10 : 0,
          recallTriggered,
          recallHops: recallTriggered ? 1 : 0,
          recallTotalLatencyMs: recallTriggered ? 50 : 0,
          literalFallbackCount: 0,
          recalledDiaIds: recallTriggered ? [`D1:${index + 1}`] : [],
          recallTraces: [],
          primaryJudge: {
            verdict: primaryVerdict,
            reason: `Primary judge marked ${primaryVerdict} on ${runId}:${qaId}`,
            model: "deepseek-flash",
            latencyMs: 80,
          },
        });

        const recA = makeRecord("A", true, primaryA);
        const recB = makeRecord("B", bRecall, primaryB);
        convA.push(recA);
        convB.push(recB);
        runARecords.push(recA);
        runBRecords.push(recB);
        index += 1;
      }
    }

    const writeArt = (runId: BenchmarkRunId, records: readonly QaRunRecord[]): void => {
      const artifact: ConversationRunArtifact = {
        schemaVersion: 1,
        sampleId,
        runId,
        runTag: "synthetic-test",
        createdAt: "2026-12-19T00:00:00.000Z",
        qaModel: "deepseek-flash",
        embedModel: "doubao-embedding-vision-251215",
        temperature: 0,
        qaPromptSha256: "qa-hash",
        records,
        stageCosts: [],
      };
      writeFileSync(
        path.join(reportDir, "raw", `${sampleId}.run-${runId}.json`),
        JSON.stringify(artifact, null, 2),
        "utf8",
      );
    };

    writeArt("A", convA);
    writeArt("B", convB);
  }

  return { runARecords, runBRecords };
}

describe("tests/benchmark/locomo/rejudge.ts (离线异构裁判重判工具)", () => {
  it("分层抽样具有严格确定性，且按 5 类别 × 各对话比例平衡", () => {
    // 构造 100 题（2 段对话，不均衡类别分布：single_hop 40, adversarial 20, temporal 16, multi_hop 14, open_domain 10）
    const countsByCat: Record<(typeof LOCOMO_ALL_CATEGORIES)[number], number> = {
      single_hop: 40,
      adversarial: 20,
      temporal: 16,
      multi_hop: 14,
      open_domain: 10,
    };
    const pool: RejudgeQuestionKey[] = [];
    let globalIdx = 0;
    for (const category of LOCOMO_ALL_CATEGORIES) {
      const n = countsByCat[category];
      for (let i = 0; i < n; i += 1) {
        const sampleId = i % 2 === 0 ? "conv-A" : "conv-B";
        pool.push({
          qaId: `${sampleId}#${globalIdx}`,
          sampleId,
          index: globalIdx,
          category,
        });
        globalIdx += 1;
      }
    }

    // 同一 seed 多次抽样（即使打乱输入顺序）输出必须 100% 字节一致
    const sample1 = stratifiedSampleQuestions(pool, 30, 20261216);
    const sample2 = stratifiedSampleQuestions([...pool].reverse(), 30, 20261216);
    expect(sample1.map((q) => q.qaId)).toEqual(sample2.map((q) => q.qaId));
    expect(sample1).toHaveLength(30);

    // 验证各类别严格按比例分配：40%->12, 20%->6, 16%->5, 14%->4, 10%->3 (和=30)
    const sampledCatCounts = Object.fromEntries(
      LOCOMO_ALL_CATEGORIES.map((cat) => [cat, sample1.filter((q) => q.category === cat).length]),
    );
    expect(sampledCatCounts).toEqual({
      single_hop: 12,
      adversarial: 6,
      temporal: 5,
      multi_hop: 4,
      open_domain: 3,
    });

    // 验证两段对话数量均衡（各约 15 题，差值 <= 2）
    const convACount = sample1.filter((q) => q.sampleId === "conv-A").length;
    const convBCount = sample1.filter((q) => q.sampleId === "conv-B").length;
    expect(convACount + convBCount).toBe(30);
    expect(Math.abs(convACount - convBCount)).toBeLessThanOrEqual(2);

    // sampleSize = "all" 返回全量 100 题
    const allSample = stratifiedSampleQuestions(pool, "all", 20261216);
    expect(allSample).toHaveLength(100);
  });

  it("Cohen's kappa 与精确 McNemar's Test 计算精确无误差", () => {
    // Cohen's kappa 手算校验：
    // bothCorrect=40, bothWrong=30, primaryOnly=10, secondaryOnly=20 (N=100)
    // po = 0.70, pP_yes = 0.50, pS_yes = 0.60 => pe = 0.5*0.6 + 0.5*0.4 = 0.50
    // kappa = (0.70 - 0.50) / (1 - 0.50) = 0.4000
    const kappaPairs: { primary: "CORRECT" | "WRONG"; secondary: "CORRECT" | "WRONG" }[] = [
      ...Array.from({ length: 40 }, () => ({
        primary: "CORRECT" as const,
        secondary: "CORRECT" as const,
      })),
      ...Array.from({ length: 30 }, () => ({
        primary: "WRONG" as const,
        secondary: "WRONG" as const,
      })),
      ...Array.from({ length: 10 }, () => ({
        primary: "CORRECT" as const,
        secondary: "WRONG" as const,
      })),
      ...Array.from({ length: 20 }, () => ({
        primary: "WRONG" as const,
        secondary: "CORRECT" as const,
      })),
    ];
    const kappa = computeCohensKappa(kappaPairs);
    expect(kappa.rawAgreementRate).toBe(0.7);
    expect(kappa.cohensKappa).toBe(0.4);

    // 精确双侧 McNemar 检验手算校验：
    // onlyB = 10, onlyA = 2 (m = 12, k = 2)
    // P(X <= 2 | Bin(12, 0.5)) = (C(12,0) + C(12,1) + C(12,2)) / 2^12 = (1 + 12 + 66) / 4096 = 79 / 4096
    // two-sided p = 2 * 79 / 4096 = 158 / 4096 = 0.03857421875 -> 0.038574
    // chi2_corrected = (|10 - 2| - 1)^2 / 12 = 49 / 12 = 4.0833
    const mcPairs = [
      ...Array.from({ length: 50 }, () => ({ bCorrect: true, aCorrect: true })),
      ...Array.from({ length: 10 }, () => ({ bCorrect: false, aCorrect: false })),
      ...Array.from({ length: 10 }, () => ({ bCorrect: true, aCorrect: false })),
      ...Array.from({ length: 2 }, () => ({ bCorrect: false, aCorrect: true })),
    ];
    const mc = computeMcNemarTest(mcPairs);
    expect(mc.n).toBe(72);
    expect(mc.onlyB).toBe(10);
    expect(mc.onlyA).toBe(2);
    expect(mc.discordant).toBe(12);
    expect(mc.chiSquareCorrected).toBeCloseTo(4.0833, 4);
    expect(mc.exactPValue).toBeCloseTo(158 / 4096, 6);

    // 无分歧时 p = 1, chi2 = 0
    const tied = computeMcNemarTest([
      { bCorrect: true, aCorrect: true },
      { bCorrect: false, aCorrect: false },
    ]);
    expect(tied.exactPValue).toBe(1);
    expect(tied.chiSquareCorrected).toBe(0);
  });

  it("使用 FakeLlmClient 完成离线重判、输出完整统计报告并验证 --resume 断点零重复调用与 --dry-run", async () => {
    const reportDir = createTempReportDir();
    buildSyntheticRawFixtures(reportDir);

    // 1. 先校验 --dry-run：零 API 调用
    const dryRes = await runOfflineRejudge({
      reportDir,
      runs: ["A", "B"],
      sampleSize: 10,
      seed: 20261216,
      judgeModelName: "kimi-k2-fake",
      resume: true,
      dryRun: true,
    });
    expect(dryRes.report).toBeUndefined();
    expect(dryRes.dryRunSummary.sampledUniqueQuestions).toBe(10);
    expect(dryRes.dryRunSummary.totalTargetJudgments).toBe(20);
    expect(dryRes.dryRunSummary.cacheHits).toBe(0);
    expect(dryRes.dryRunSummary.remainingLiveCalls).toBe(20);
    expect(dryRes.dryRunSummary.standardJudgePromptSha256).toBe(
      sha256Hex(STANDARD_JUDGE_SYSTEM_PROMPT),
    );
    expect(dryRes.dryRunSummary.adversarialJudgePromptSha256).toBe(
      sha256Hex(ADVERSARIAL_JUDGE_SYSTEM_PROMPT),
    );

    // 2. 首次执行在线重判（带 --resume 写盘缓存）：
    // 让异构裁判对 Run B 全判 CORRECT，对 Run A 仅对偶数题判 CORRECT（与主裁判形成可控分歧与显著 McNemar 差异）
    let firstRunCalls = 0;
    const seenPrompts = new Set<string>();
    const fakeJudge1 = new FakeLlmClient({
      onStructured: (req) => {
        firstRunCalls += 1;
        seenPrompts.add(req.systemPrompt ?? "");
        const payload = JSON.parse(req.messages[0]!.content) as { model_answer: string };
        const isRunB = payload.model_answer.startsWith("Model B");
        const isEven = /#[02468]\b/.test(payload.model_answer);
        const verdict = isRunB ? "CORRECT" : isEven ? "CORRECT" : "WRONG";
        return {
          verdict,
          reason: `Hetero judge evaluated ${payload.model_answer} as ${verdict}`,
        };
      },
    });

    const firstRes = await runOfflineRejudge({
      reportDir,
      runs: ["A", "B"],
      sampleSize: 10,
      seed: 20261216,
      judgeClient: fakeJudge1,
      judgeModelName: "kimi-k2-fake",
      maxTokens: 192,
      concurrency: 2,
      resume: true,
    });

    expect(firstRunCalls).toBe(20);
    // 确认严格复用了现有 Standard 与 Adversarial 两套 Judge Prompt
    expect(seenPrompts.has(STANDARD_JUDGE_SYSTEM_PROMPT)).toBe(true);
    expect(seenPrompts.has(ADVERSARIAL_JUDGE_SYSTEM_PROMPT)).toBe(true);

    expect(firstRes.report).toBeDefined();
    expect(firstRes.reportJsonPath && existsSync(firstRes.reportJsonPath)).toBe(true);
    expect(firstRes.reportMdPath && existsSync(firstRes.reportMdPath)).toBe(true);

    const rep = firstRes.report!;
    expect(rep.execution.totalJudgments).toBe(20);
    expect(rep.execution.cacheHits).toBe(0);
    expect(rep.execution.liveCalls).toBe(20);
    expect(rep.accuracyComparison).toHaveLength(2);
    expect(rep.interRaterAgreement.map((e) => e.scope)).toEqual(["A", "B", "ALL"]);
    expect(rep.pairedMcNemar).toBeDefined();
    expect(rep.pairedMcNemar!.hetero.all5.n).toBe(10);
    expect(
      rep.pairedMcNemar!.hetero.recallTriggeredTrueAll5.n +
        rep.pairedMcNemar!.hetero.recallTriggeredFalseAll5.n,
    ).toBe(10);
    expect(rep.disagreementSummary.totalDisagreements).toBeGreaterThan(0);
    expect(rep.disagreementSummary.sampledCases.length).toBeGreaterThan(0);

    const md = readFileSync(firstRes.reportMdPath!, "utf8");
    expect(md).toContain("主裁判 vs. 异构裁判准确率对照表");
    expect(md).toContain("Cohen's κ");
    expect(md).toContain("配对 McNemar's Test");
    expect(md).toContain("`recallTriggered = true`");
    expect(md).toContain("`recallTriggered = false`");
    expect(formatRejudgeReportMarkdown(rep)).toBe(md);

    // 3. 第二次带 --resume 重跑：应 100% 命中断点缓存，零 LLM 调用！
    let secondRunCalls = 0;
    const fakeJudge2 = new FakeLlmClient({
      onStructured: () => {
        secondRunCalls += 1;
        return { verdict: "WRONG", reason: "should never be called" };
      },
    });

    const resumedRes = await runOfflineRejudge({
      reportDir,
      runs: ["A", "B"],
      sampleSize: 10,
      seed: 20261216,
      judgeClient: fakeJudge2,
      judgeModelName: "kimi-k2-fake",
      resume: true,
    });

    expect(secondRunCalls).toBe(0);
    expect(resumedRes.report!.execution.cacheHits).toBe(20);
    expect(resumedRes.report!.execution.liveCalls).toBe(0);
    expect(resumedRes.report!.accuracyComparison).toEqual(rep.accuracyComparison);
    expect(resumedRes.report!.pairedMcNemar).toEqual(rep.pairedMcNemar);
  });

  it("parseRejudgeCliArgs 正确解析 CLI 参数（含 all、reasoning-effort、thinking、dry-run）", () => {
    const parsed = parseRejudgeCliArgs([
      "--report-dir",
      "reports/locomo-full-v2-1-3a",
      "--runs",
      "A,B",
      "--sample-size",
      "all",
      "--seed",
      "42",
      "--judge-model",
      "kimi-k2",
      "--judge-base-url",
      "https://api.moonshot.cn/v1",
      "--judge-api-key-env",
      "MOONSHOT_API_KEY",
      "--max-tokens",
      "128",
      "--reasoning-effort",
      "low",
      "--thinking",
      "disabled",
      "--resume",
      "--dry-run",
    ]);

    expect(parsed.runs).toEqual(["A", "B"]);
    expect(parsed.sampleSize).toBe("all");
    expect(parsed.seed).toBe(42);
    expect(parsed.judgeModel).toBe("kimi-k2");
    expect(parsed.judgeBaseUrl).toBe("https://api.moonshot.cn/v1");
    expect(parsed.judgeApiKeyEnv).toBe("MOONSHOT_API_KEY");
    expect(parsed.maxTokens).toBe(128);
    expect(parsed.reasoningEffort).toBe("low");
    expect(parsed.thinking).toBe("disabled");
    expect(parsed.resume).toBe(true);
    expect(parsed.dryRun).toBe(true);
  });
});
