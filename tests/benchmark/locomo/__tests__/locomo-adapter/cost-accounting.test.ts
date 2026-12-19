import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeLlmClient } from "@chorus-bot/llm";
import { CostLedger, CostTrackingLlmClient } from "../../cost-ledger.js";
import { ingestLocomoConversation } from "../../ingestion-adapter.js";
import { loadLocomoDataset } from "../../loader.js";
import { runConversationExperiment } from "../../runners.js";
import { buildSyntheticLocomoMiniJson, cleanupTempDirs, createTempDir } from "./test-helpers.js";

afterEach(cleanupTempDirs);

describe("LoCoMo CostLedger accounting (concurrent usage without double counting)", () => {
  it("accounts CostLedger tokens 1:1 with underlying LlmClient usage with zero double-counting under concurrency=4", async () => {
    const dir = createTempDir();
    const miniPath = path.join(dir, "locomo-mini-conc.json");
    writeFileSync(miniPath, JSON.stringify(buildSyntheticLocomoMiniJson()), "utf8");
    const sample = loadLocomoDataset(miniPath).samples[0]!;

    // 模拟真实 OpenAI-compatible HTTP 响应返回精确 usage，并刻意制造交错异步延迟以触发并发竞争。
    const ledger = new CostLedger();
    let expectedQaPromptTotal = 0;
    let expectedQaCompletionTotal = 0;
    let expectedStep0PromptTotal = 0;
    let expectedStep0CompletionTotal = 0;
    let callIdx = 0;

    const interceptedFetch = ledger.createFetchInterceptor(async (_input, init) => {
      callIdx += 1;
      const myIdx = callIdx;
      const body = JSON.parse(String(init?.body ?? "{}")) as { schemaName?: string };
      // 交错延迟，确保 4 个并发 worker 的响应顺序完全重叠交错。
      await new Promise((resolve) => setTimeout(resolve, (myIdx % 4) * 12));

      const isStep0 =
        body.schemaName === "locomo_run_b_step0" || body.schemaName === "locomo_run_b_hop2";
      const promptTokens = isStep0 ? 100 + myIdx * 10 : 500 + myIdx * 10;
      const completionTokens = isStep0 ? 20 + myIdx : 30 + myIdx;
      if (isStep0) {
        expectedStep0PromptTotal += promptTokens;
        expectedStep0CompletionTotal += completionTokens;
      } else {
        expectedQaPromptTotal += promptTokens;
        expectedQaCompletionTotal += completionTokens;
      }

      const payload = isStep0
        ? { action: "DIRECT", query: "", reason: "Canvas suffices" }
        : { answer: `ans-${myIdx}` };

      return new Response(
        JSON.stringify({
          model: "deepseek-flash",
          data: payload,
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    // 通过底层 LlmClient 发起经 interceptedFetch 代理的请求，验证 HTTP usage 与 CostLedger 1:1 一致。
    const mockHttpClient = {
      isEmbeddingConfigured: () => false,
      generateStructured: async (req: { schemaName: string }) => {
        const res = await interceptedFetch("https://mock.local/v1/chat/completions", {
          method: "POST",
          body: JSON.stringify({ schemaName: req.schemaName }),
        });
        const json = (await res.json()) as { data: unknown };
        return json.data;
      },
      planToolCalls: async () => {
        throw new Error("not used");
      },
      streamChat: async function* () {
        yield "";
      },
    } as unknown as import("@chorus-bot/llm").LlmClient;

    const tracked = new CostTrackingLlmClient(mockHttpClient, ledger);

    // 1) Run 0 并发度 4：断言所有单题累加之和 === stageCosts === 底层 HTTP 返回真实 usage 之和（零双计）。
    const run0Art = await runConversationExperiment({
      runId: "0",
      runTag: "conc-audit",
      sample,
      llmClient: tracked,
      ledger,
      qaModelName: "deepseek-flash",
      embedModelName: "none",
      qaConcurrency: 4,
    });

    const sumRun0Prompt = run0Art.records.reduce((s, r) => s + r.promptTokens, 0);
    const sumRun0Completion = run0Art.records.reduce((s, r) => s + r.completionTokens, 0);
    const run0Stage = run0Art.stageCosts.find((s) => s.stage === "qa_generate")!;
    expect(sumRun0Prompt).toBe(expectedQaPromptTotal);
    expect(sumRun0Completion).toBe(expectedQaCompletionTotal);
    expect(run0Stage.promptTokens).toBe(expectedQaPromptTotal);
    expect(run0Stage.completionTokens).toBe(expectedQaCompletionTotal);
    expect(ledger.getStageSummary("qa_generate").promptTokens).toBe(expectedQaPromptTotal);

    // 2) Run B 并发度 4：断言 Step 0 与 QA Generate 均与底层真实 usage 严格 1:1 相等。
    const dbPath = path.join(dir, "conc-b.db");
    const ingested = await ingestLocomoConversation({
      sample,
      dbPath,
      llmClient: new FakeLlmClient({
        onStructured: () => ({
          canvasEdits: [{ op: "append", newText: "- concise canvas" }],
          referencedNodeIdsToAdd: [],
          archiveNodes: [],
          annotateNodes: [],
        }),
      }),
      ledger: new CostLedger(),
      llmModelName: "deepseek-flash",
      fallbackEmbedModelName: "none",
      buildWorkingCanvas: true,
      consolidateMode: "session",
      resume: false,
    });

    const qaPromptBeforeRunB = expectedQaPromptTotal;
    const qaCompletionBeforeRunB = expectedQaCompletionTotal;
    const runBArt = await runConversationExperiment({
      runId: "B",
      runTag: "conc-audit",
      sample,
      llmClient: tracked,
      ledger,
      qaModelName: "deepseek-flash",
      embedModelName: "none",
      db: ingested.db,
      ingestion: ingested.summary,
      qaConcurrency: 4,
    });
    ingested.db.close();

    const expectedRunBQaPrompt = expectedQaPromptTotal - qaPromptBeforeRunB;
    const expectedRunBQaCompletion = expectedQaCompletionTotal - qaCompletionBeforeRunB;
    const sumRunBQaPrompt = runBArt.records.reduce((s, r) => s + r.promptTokens, 0);
    const sumRunBQaCompletion = runBArt.records.reduce((s, r) => s + r.completionTokens, 0);
    const sumRunBStep0Prompt = runBArt.records.reduce((s, r) => s + r.step0PromptTokens, 0);
    const sumRunBStep0Completion = runBArt.records.reduce((s, r) => s + r.step0CompletionTokens, 0);

    expect(sumRunBQaPrompt).toBe(expectedRunBQaPrompt);
    expect(sumRunBQaCompletion).toBe(expectedRunBQaCompletion);
    expect(sumRunBStep0Prompt).toBe(expectedStep0PromptTotal);
    expect(sumRunBStep0Completion).toBe(expectedStep0CompletionTotal);
    expect(runBArt.stageCosts.find((s) => s.stage === "qa_step0")?.promptTokens).toBe(
      expectedStep0PromptTotal,
    );
    expect(runBArt.stageCosts.find((s) => s.stage === "qa_generate")?.promptTokens).toBe(
      expectedRunBQaPrompt,
    );
    expect(ledger.getStageSummary("qa_step0").promptTokens).toBe(expectedStep0PromptTotal);
    expect(ledger.getStageSummary("qa_generate").promptTokens).toBe(expectedQaPromptTotal);
  });
});
