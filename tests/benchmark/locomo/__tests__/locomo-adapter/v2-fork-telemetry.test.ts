import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeLlmClient } from "@chorus-bot/llm";
import { parseLocomoCliArgs } from "../../cli.js";
import { CostLedger, CostTrackingLlmClient } from "../../cost-ledger.js";
import { ingestLocomoConversation } from "../../ingestion-adapter.js";
import { loadLocomoDataset } from "../../loader.js";
import { buildReportFromArtifacts, formatLocomoReportMarkdown } from "../../reporter.js";
import { runConversationExperiment } from "../../runners.js";
import { buildSyntheticLocomoMiniJson, cleanupTempDirs, createTempDir } from "./test-helpers.js";

afterEach(cleanupTempDirs);

describe("LoCoMo V2 fork telemetry (sample filter, chapters, voluntary and safety-valve forks)", () => {
  it("supports --sample-ids CLI filter and reports chapterCount, voluntaryForkCount, and safetyValveForkCount in Run B V2 telemetry", async () => {
    const parsed = parseLocomoCliArgs([
      "--data",
      "data/locomo10.json",
      "--runs",
      "A,B",
      "--sample-ids",
      "conv-42,conv-47",
      "--consolidate",
      "session",
      "--out",
      "reports/locomo-fork-pilot-42-47",
    ]);
    expect(parsed.sampleIds).toBe("conv-42,conv-47");
    expect(parsed.runs).toEqual(["A", "B"]);
    expect(parsed.consolidateMode).toBe("session");

    const dir = createTempDir();
    const miniPath = path.join(dir, "locomo-fork.json");
    writeFileSync(miniPath, JSON.stringify(buildSyntheticLocomoMiniJson()), "utf8");
    const sample = loadLocomoDataset(miniPath).samples[0]!;
    const dbPath = path.join(dir, "fork-report.db");

    const fake = new FakeLlmClient({
      onStructured: (req) => {
        const text = req.messages.map((m) => m.content).join("\n");
        if (req.schemaName === "chorus_autonomous_memory_plan") {
          if (text.includes("session_1")) {
            return {
              canvasEdits: [
                {
                  op: "append",
                  newText: "- 2023-05-08: Caroline joined support group and adopted Milo.",
                },
              ],
              referencedNodeIdsToAdd: [],
              archiveNodes: [],
              annotateNodes: [],
            };
          }
          return {
            canvasEdits: [
              {
                op: "seal_and_fork",
                chapterSummary: "May 8, 2023: Support group & Milo adoption.",
                carryOverMarkdown:
                  "- 2023-05-14: Caroline made a blue ceramic mug at Cedar Studio.",
              },
            ],
            referencedNodeIdsToAdd: [],
            archiveNodes: [],
            annotateNodes: [],
          };
        }
        if (req.schemaName === "locomo_run_b_step0") {
          return { action: "DIRECT", query: "", reason: "Sufficient." };
        }
        return { answer: "Milo" };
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
      fallbackEmbedModelName: "none",
      buildWorkingCanvas: true,
      consolidateMode: "session",
      resume: false,
    });
    expect(ingested.summary.v2CanvasStats?.chapterCount).toBe(1);
    expect(ingested.summary.v2CanvasStats?.voluntaryForkCount).toBe(1);
    expect(ingested.summary.v2CanvasStats?.safetyValveForkCount).toBe(0);

    const runB = await runConversationExperiment({
      runId: "B",
      runTag: "fork-telemetry-test",
      sample,
      llmClient: tracked,
      ledger,
      qaModelName: "deepseek-flash",
      embedModelName: "none",
      db: ingested.db,
      ingestion: ingested.summary,
      qaConcurrency: 1,
    });
    ingested.db.close();
    expect(runB.workingCanvasSnapshot).toContain("## Archived Chapters (Cold Store Index)");
    expect(runB.workingCanvasSnapshot).toContain(
      "[Ch.1] May 8, 2023: Support group & Milo adoption.",
    );

    const report = buildReportFromArtifacts({
      runTag: "fork-telemetry-test",
      dataPath: miniPath,
      totalConversationsInDataset: 10,
      runs: ["B"],
      consolidateMode: "session",
      topK: 8,
      temperature: 0,
      qaModel: "deepseek-flash",
      embedModel: "none",
      primaryJudgeModel: "deepseek-flash",
      artifacts: [runB],
    });
    const runBSummary = report.runSummaries[0]!;
    expect(runBSummary.v2RuntimeMetrics?.chapterCount).toBe(1);
    expect(runBSummary.v2RuntimeMetrics?.voluntaryForkCount).toBe(1);
    expect(runBSummary.v2RuntimeMetrics?.safetyValveForkCount).toBe(0);

    const md = formatLocomoReportMarkdown(report);
    expect(md).toContain("`chapterCount`");
    expect(md).toContain("`voluntaryForkCount`");
    expect(md).toContain("安全阀原地收缩重试（触发 / 救回）");
    expect(md).toContain("安全阀翻页接管（触发 / 救回）");
  });
});
