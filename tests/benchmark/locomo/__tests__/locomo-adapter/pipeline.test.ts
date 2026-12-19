import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeLlmClient } from "@chorus-bot/llm";
import { CostLedger, CostTrackingLlmClient } from "../../cost-ledger.js";
import { computeTokenF1, evaluateQaRecords, runDualJudgeCrossCheck } from "../../evaluator.js";
import { ingestLocomoConversation } from "../../ingestion-adapter.js";
import { loadLocomoDataset } from "../../loader.js";
import {
  buildErrorAutopsyMarkdown,
  buildReportFromArtifacts,
  writeLocomoReportBundle,
} from "../../reporter.js";
import { runConversationExperiment } from "../../runners.js";
import type { ConversationRunArtifact } from "../../types.js";
import {
  buildSyntheticLocomoMiniJson,
  cleanupTempDirs,
  createTempDir,
  deterministicEmbedVector,
} from "./test-helpers.js";

afterEach(cleanupTempDirs);

describe("LoCoMo end-to-end pipeline (Runs 0/A/B, dual judge, report bundle)", () => {
  it("executes Run 0, Run A, and Run B end-to-end with dual judge, report bundle, and error autopsy export", async () => {
    const dir = createTempDir();
    const miniPath = path.join(dir, "locomo-mini.json");
    writeFileSync(miniPath, JSON.stringify(buildSyntheticLocomoMiniJson()), "utf8");
    const sample = loadLocomoDataset(miniPath).samples[0]!;
    const dbPath = path.join(dir, "e2e.db");

    const fake = new FakeLlmClient({
      embedModel: "doubao-embedding-vision-251215",
      onEmbed: (req) => {
        const inputs = typeof req.input === "string" ? [req.input] : [...req.input];
        return inputs.map((text) => deterministicEmbedVector(text));
      },
      onStructured: (req) => {
        const text = req.messages.map((m) => m.content).join("\n");
        if (req.schemaName === "chorus_autonomous_memory_plan") {
          if (text.includes("session_1")) {
            return {
              canvasEdits: [
                { op: "append", newText: "- Caroline adopted Milo; Melanie paints sunrise." },
              ],
              referencedNodeIdsToAdd: [],
              archiveNodes: [],
              annotateNodes: [],
            };
          }
          return {
            canvasEdits: [
              {
                op: "append",
                newText: "- Caroline attended pottery workshop at Cedar Studio on 2023-05-13.",
              },
            ],
            referencedNodeIdsToAdd: [],
            archiveNodes: [],
            annotateNodes: [],
          };
        }
        if (req.schemaName === "locomo_run_b_step0") {
          const payload = JSON.parse(text) as { question: string };
          if (payload.question.includes("Milo") || payload.question.includes("rescue dog")) {
            return { action: "DIRECT", query: "", reason: "Already in Working Canvas." };
          }
          return {
            action: "RECALL",
            query: payload.question,
            reason: "Need cold store verification.",
          };
        }
        if (req.schemaName === "locomo_run_b_hop2") {
          const payload = JSON.parse(text) as { question: string };
          if (payload.question.includes("studio") && payload.question.includes("make")) {
            return {
              action: "RECALL",
              query: "Cedar Studio blue ceramic mug",
              reason: "Verify exact item made.",
            };
          }
          return { action: "ANSWER", query: "", reason: "Sufficient evidence." };
        }
        if (req.schemaName === "locomo_qa_answer") {
          if (text.includes("Question: What did Caroline make"))
            return { answer: "A blue ceramic mug" };
          if (text.includes("Question: When did Caroline attend")) return { answer: "13 May 2023" };
          if (text.includes("Question: What kind of creative hobby"))
            return { answer: "Wrong hobby guess" };
          if (text.includes("Question: What is the name of Caroline's rescue dog"))
            return { answer: "Milo" };
          return { answer: "Melanie's pet parrot was not mentioned in the conversation." };
        }
        if (req.schemaName === "locomo_judge_standard") {
          const payload = JSON.parse(text) as {
            gold_reference_answer: string;
            model_answer: string;
          };
          const ok = computeTokenF1(payload.model_answer, payload.gold_reference_answer) >= 0.5;
          return { verdict: ok ? "CORRECT" : "WRONG", reason: ok ? "Semantic match" : "Mismatch" };
        }
        if (req.schemaName === "locomo_judge_adversarial") {
          const payload = JSON.parse(text) as { model_answer: string };
          const ok = payload.model_answer.toLowerCase().includes("not mentioned");
          return { verdict: ok ? "CORRECT" : "WRONG", reason: ok ? "Abstained" : "Hallucinated" };
        }
        throw new Error(`Unexpected schemaName: ${req.schemaName}`);
      },
    });

    const ledger = new CostLedger();
    const tracked = new CostTrackingLlmClient(fake, ledger);

    const ingested = await ingestLocomoConversation({
      sample,
      dbPath,
      llmClient: tracked,
      ledger,
      llmModelName: "deepseek-flash",
      fallbackEmbedModelName: "doubao-embedding-vision-251215",
      buildWorkingCanvas: true,
      consolidateMode: "session",
      resume: false,
    });

    const rawArtifacts: ConversationRunArtifact[] = [];
    for (const runId of ["0", "A", "B"] as const) {
      const art = await runConversationExperiment({
        runId,
        runTag: "test-pilot",
        sample,
        llmClient: tracked,
        ledger,
        qaModelName: "deepseek-flash",
        embedModelName: "doubao-embedding-vision-251215",
        db: ingested.db,
        ingestion: ingested.summary,
        qaConcurrency: 1,
      });
      const evaluated = await evaluateQaRecords({
        records: art.records,
        primaryJudgeClient: tracked,
        primaryJudgeModelName: "deepseek-flash",
        ledger,
        concurrency: 1,
      });
      rawArtifacts.push({ ...art, records: evaluated });
    }
    ingested.db.close();

    // 验证 Run B 既有 DIRECT、又有 1 跳和 2 跳召回
    const runB = rawArtifacts.find((a) => a.runId === "B")!;
    expect(runB.records.some((r) => !r.recallTriggered)).toBe(true);
    expect(runB.records.some((r) => r.recallHops === 2)).toBe(true);

    // 运行双裁判交叉抽检
    const dual = await runDualJudgeCrossCheck({
      records: rawArtifacts.flatMap((a) => a.records),
      secondaryJudgeClient: tracked,
      secondaryJudgeModelName: "secondary-judge-fake",
      primaryJudgeModelName: "deepseek-flash",
      ledger,
      sampleSize: 15,
      concurrency: 1,
    });
    expect(dual.stats.rawAgreementRate).toBe(1);
    expect(dual.stats.cohensKappa).toBe(1);

    // 自动汇总并落盘报告 + 错题抽样
    const outDir = path.join(dir, "report-out");
    const report = buildReportFromArtifacts({
      runTag: "test-pilot",
      dataPath: miniPath,
      totalConversationsInDataset: 10,
      runs: ["0", "A", "B"],
      consolidateMode: "session",
      topK: 8,
      temperature: 0,
      qaModel: "deepseek-flash",
      embedModel: "doubao-embedding-vision-251215",
      primaryJudgeModel: "deepseek-flash",
      secondaryJudgeModel: "secondary-judge-fake",
      artifacts: rawArtifacts,
      dualJudgeAgreement: dual.stats,
    });

    expect(report.runSummaries).toHaveLength(3);
    const runBSummary = report.runSummaries.find((s) => s.runId === "B")!;
    expect(runBSummary.standard4Questions).toBe(4);
    expect(runBSummary.totalQuestions).toBe(5);
    expect(runBSummary.standard4.judgeAccuracy).toBe(0.75); // 3/4
    expect(runBSummary.all5.judgeAccuracy).toBe(0.8); // 4/5
    expect(runBSummary.v2RuntimeMetrics?.totalHardLimitBreaches).toBe(0);
    expect(runBSummary.v2RuntimeMetrics?.multiHop2Rate).toBeGreaterThan(0);
    expect(runBSummary.v2RuntimeMetrics?.meanFinalCanvasTokens).toBeGreaterThan(0);
    expect(runBSummary.v2RuntimeMetrics?.totalConsolidations).toBe(2);
    expect(runBSummary.v2RuntimeMetrics?.outcomeBreakdown).toEqual({
      applied: 2,
      intentionalNoOp: 0,
      hardLimitRollback: 0,
      replaceMiss: 0,
      schemaFallback: 0,
    });
    expect(runBSummary.v2RuntimeMetrics?.safetyValveRetryCount).toBe(0);
    expect(runBSummary.v2RuntimeMetrics?.safetyValveRescuedCount).toBe(0);

    const bundle = writeLocomoReportBundle({ outDir, report, artifacts: rawArtifacts });
    const md = readFileSync(bundle.reportMdPath, "utf8");
    const autopsy = readFileSync(bundle.errorAutopsyPath, "utf8");

    expect(md).toContain("QA System Prompt:");
    expect(md).toContain("doubao-embedding-vision-251215");
    expect(md).toContain("5类全量 Judge 准确率");
    expect(md).toContain("Cohen's κ");
    expect(md).toContain("安全阀原地收缩重试（触发 / 救回）");
    expect(md).toContain("安全阀翻页接管（触发 / 救回）");
    expect(md).toContain("`intentionalNoOp`");
    expect(md).toContain("`hardLimitRollback`");
    expect(md).toContain("`replaceMiss`");
    expect(md).toContain("`schemaFallback`");
    expect(autopsy).toContain("Wrong hobby guess");
    expect(autopsy).toContain("Working Canvas Snapshot");
    expect(buildErrorAutopsyMarkdown(rawArtifacts)).toContain("open_domain");
  });
});
