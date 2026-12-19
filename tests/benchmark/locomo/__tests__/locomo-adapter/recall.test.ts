import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeLlmClient } from "@chorus-bot/llm";
import { CostLedger, CostTrackingLlmClient } from "../../cost-ledger.js";
import { ADVERSARIAL_JUDGE_SYSTEM_PROMPT } from "../../evaluator.js";
import { ingestLocomoConversation } from "../../ingestion-adapter.js";
import { loadLocomoDataset } from "../../loader.js";
import { runConversationExperiment } from "../../runners.js";
import { cleanupTempDirs, createTempDir } from "./test-helpers.js";

afterEach(cleanupTempDirs);

describe("LoCoMo Run B recall (topK alignment and empty recalled_dia_ids)", () => {
  it("aligns Run B recall topK=8 with Run A and eliminates empty recalled_dia_ids nodes", async () => {
    const dir = createTempDir();
    // 构造 10 个独立 Session，确保冷库共有 10 个带 dia_ids 的无损窗口节点。
    const multiSessionConv: Record<string, unknown> = {
      speaker_a: "Alice",
      speaker_b: "Bob",
    };
    for (let s = 1; s <= 10; s += 1) {
      multiSessionConv[`session_${s}_date_time`] = `1:00 pm on ${s} May, 2023`;
      multiSessionConv[`session_${s}`] = [
        {
          dia_id: `D${s}:1`,
          speaker: "Alice",
          text: `Session ${s}: I trained for the marathon race today.`,
        },
        {
          dia_id: `D${s}:2`,
          speaker: "Bob",
          text: `Session ${s}: Great marathon running progress!`,
        },
      ];
    }
    const fixturePath = path.join(dir, "locomo-topk8.json");
    writeFileSync(
      fixturePath,
      JSON.stringify([
        {
          sample_id: "conv-topk8",
          conversation: multiSessionConv,
          qa: [
            {
              question: "What race did Alice train for?",
              answer: "Marathon",
              evidence: ["D1:1"],
              category: 4,
            },
          ],
        },
      ]),
      "utf8",
    );

    const sample = loadLocomoDataset(fixturePath).samples[0]!;
    const fake = new FakeLlmClient({
      embedModel: "embed-topk8",
      onEmbed: (req) => {
        const inputs = typeof req.input === "string" ? [req.input] : [...req.input];
        return inputs.map(() => [1, 0, 0]);
      },
      onStructured: (req) => {
        if (req.schemaName === "chorus_autonomous_memory_plan") {
          return {
            canvasEdits: [{ op: "rewrite", content: "- Alice trains for a marathon." }],
            referencedNodeIdsToAdd: [],
            archiveNodes: [
              { content: "No dia_id summary", evidenceQuote: "trained for the marathon" },
            ],
            annotateNodes: [],
          };
        }
        if (req.schemaName === "locomo_run_b_step0") {
          const payload = JSON.parse(req.messages[0]!.content) as {
            workingCanvasMeta?: {
              currentTokens: number;
              hardLimitTokens: number;
              currentChars: number;
              hardLimitChars: number;
            };
            coldStoreRecordCount?: number;
          };
          expect(payload.coldStoreRecordCount).toBe(10);
          expect(payload.workingCanvasMeta?.currentChars).toBeGreaterThan(0);
          expect(payload.workingCanvasMeta?.currentTokens).toBeGreaterThan(0);
          expect(payload.workingCanvasMeta?.hardLimitTokens).toBe(2000);
          return {
            action: "RECALL",
            query: "Alice marathon race training",
            reason: "Verify cold store.",
          };
        }
        if (req.schemaName === "locomo_run_b_hop2") {
          return { action: "ANSWER", query: "", reason: "Sufficient." };
        }
        return { answer: "Marathon" };
      },
    });

    const ledger = new CostLedger();
    const tracked = new CostTrackingLlmClient(fake, ledger);
    const ingested = await ingestLocomoConversation({
      sample,
      dbPath: path.join(dir, "topk8.db"),
      llmClient: tracked,
      ledger,
      llmModelName: "deepseek-flash",
      fallbackEmbedModelName: "embed-topk8",
      buildWorkingCanvas: true,
      consolidateMode: "session",
      resume: false,
    });

    // 确认冷库严格只有 10 个无损原始窗口，无双写副本，且触发了 COMPACT 统计。
    const nodeCount = ingested.db
      .prepare("SELECT COUNT(*) AS cnt FROM memory_nodes WHERE session_id = ?")
      .get(ingested.summary.sessionId) as { cnt: number };
    expect(Number(nodeCount.cnt)).toBe(10);
    expect(ingested.summary.v2CanvasStats?.archivedBySidecarCount).toBe(0);
    expect(ingested.summary.v2CanvasStats?.compactCount).toBeGreaterThan(0);

    const runB = await runConversationExperiment({
      runId: "B",
      runTag: "topk8-test",
      sample,
      llmClient: tracked,
      ledger,
      qaModelName: "deepseek-flash",
      embedModelName: "embed-topk8",
      db: ingested.db,
      ingestion: ingested.summary,
      topK: 8,
      qaConcurrency: 1,
    });
    ingested.db.close();

    const trace = runB.records[0]!.recallTraces[0]!;
    expect(trace.recalledCount).toBe(8);
    expect(trace.recalledDiaIds.length).toBeGreaterThanOrEqual(16);

    // 验证 Cat 5 裁判提示词明确校准“主体张冠李戴纠偏”场景（如 conv-30:q100）。
    expect(ADVERSARIAL_JUDGE_SYSTEM_PROMPT).toContain("entity-swap");
    expect(ADVERSARIAL_JUDGE_SYSTEM_PROMPT).toContain("judge CORRECT");
  });
});
