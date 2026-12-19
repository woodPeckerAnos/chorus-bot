import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeLlmClient } from "@chorus-bot/llm";
import { parseLocomoCliArgs } from "../../cli.js";
import { CostLedger, CostTrackingLlmClient } from "../../cost-ledger.js";
import { groupSessionsIntoEpochs, ingestLocomoConversation } from "../../ingestion-adapter.js";
import { loadLocomoDataset } from "../../loader.js";
import { buildSyntheticLocomoMiniJson, cleanupTempDirs, createTempDir } from "./test-helpers.js";

afterEach(cleanupTempDirs);

describe("LoCoMo epoch_fork consolidation (cachedPromptTokens tracking)", () => {
  it("supports --consolidate epoch_fork mode using CacheSafeForkConsolidator with cachedPromptTokens tracking", async () => {
    const parsed = parseLocomoCliArgs([
      "--data",
      "data/locomo10.json",
      "--runs",
      "B",
      "--sample-ids",
      "conv-42,conv-47",
      "--consolidate",
      "epoch_fork",
      "--out",
      "reports/locomo-v2-2-epoch-fork-42-47",
    ]);
    expect(parsed.consolidateMode).toBe("epoch_fork");
    expect(parsed.runs).toEqual(["B"]);
    expect(parsed.sampleIds).toBe("conv-42,conv-47");

    const dir = createTempDir();
    const miniPath = path.join(dir, "locomo-epoch-fork.json");
    writeFileSync(miniPath, JSON.stringify(buildSyntheticLocomoMiniJson()), "utf8");
    const sample = loadLocomoDataset(miniPath).samples[0]!;
    expect(groupSessionsIntoEpochs(sample.sessions).length).toBe(1);

    const dbPath = path.join(dir, "epoch-fork.db");
    const fake = new FakeLlmClient({
      usageResolver: () => ({
        inputTokens: 1200,
        outputTokens: 150,
        totalTokens: 1350,
        cachedPromptTokens: 800,
      }),
      onStreamChat: () => [
        '```json\n{"canvasEdits":[{"op":"append","newText":"- 2023-05-08: Caroline adopted Milo.\\n- 2023-05-14: Made blue ceramic mug."}],"referencedNodeIdsToAdd":[],"archiveNodes":[],"annotateNodes":[]}\n```',
      ],
      onStructured: (req) => {
        if (req.schemaName === "locomo_run_b_step0") {
          return { action: "DIRECT", query: "", reason: "Already in canvas." };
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
      consolidateMode: "epoch_fork",
      resume: false,
    });
    expect(ingested.summary.consolidateMode).toBe("epoch_fork");
    expect(ingested.summary.v2CanvasStats?.totalConsolidations).toBe(1);
    expect(ingested.summary.v2CanvasStats?.appliedCount).toBe(1);
    expect(ingested.summary.sidecarTokens.promptTokens).toBe(1200);
    expect(ingested.summary.sidecarTokens.cachedPromptTokens).toBe(800);
    ingested.db.close();
  });
});
