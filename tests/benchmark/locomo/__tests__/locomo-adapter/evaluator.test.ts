import { describe, expect, it } from "vitest";
import { FakeLlmClient } from "@chorus-bot/llm";
import { calculateUsdCost, CostLedger, DEFAULT_PRICING_TABLE } from "../../cost-ledger.js";
import {
  computeCohensKappa,
  computeRetrievalProbeMetrics,
  computeTokenF1,
  judgeSingleRecord,
} from "../../evaluator.js";

describe("LoCoMo evaluator metrics (Token F1, adversarial judge, kappa, retrieval probes, cost)", () => {
  it("computes Token F1, Category 5 adversarial judge, Cohen's kappa, Evidence Recall@K, and cost ledger accurately", async () => {
    // 1) Token F1 精确校验（忽略大小写、冠词、标点）
    expect(computeTokenF1("A blue ceramic mug!", "the blue ceramic mug")).toBeCloseTo(1.0, 5);
    expect(computeTokenF1("blue mug", "a blue ceramic mug")).toBeCloseTo(
      (2 * 1 * (2 / 3)) / (1 + 2 / 3),
      5,
    );
    expect(computeTokenF1("completely wrong", "Milo")).toBe(0);

    // 2) Cohen's kappa 精确校验
    // 10 题：6 双对，2 双错，1 仅主对，1 仅次对 -> po = 0.8, p1 = 0.7, p2 = 0.7, pe = 0.49 + 0.09 = 0.58 -> kappa = (0.8 - 0.58)/0.42 = 0.5238
    const kappaStats = computeCohensKappa([
      { primary: "CORRECT", secondary: "CORRECT" },
      { primary: "CORRECT", secondary: "CORRECT" },
      { primary: "CORRECT", secondary: "CORRECT" },
      { primary: "CORRECT", secondary: "CORRECT" },
      { primary: "CORRECT", secondary: "CORRECT" },
      { primary: "CORRECT", secondary: "CORRECT" },
      { primary: "WRONG", secondary: "WRONG" },
      { primary: "WRONG", secondary: "WRONG" },
      { primary: "CORRECT", secondary: "WRONG" },
      { primary: "WRONG", secondary: "CORRECT" },
    ]);
    expect(kappaStats.rawAgreementRate).toBe(0.8);
    expect(kappaStats.cohensKappa).toBeCloseTo(0.5238, 4);

    // 3) Category 5 裁判正确识别拒答与前提错误
    const judgeFake = new FakeLlmClient({
      onStructured: (req) => {
        expect(req.schemaName).toBe("locomo_judge_adversarial");
        const payload = JSON.parse(req.messages[0]!.content) as {
          adversarial_answer: string;
          model_answer: string;
        };
        const lower = payload.model_answer.toLowerCase();
        const adoptedTrap = lower.includes(payload.adversarial_answer.toLowerCase());
        const abstained = lower.includes("not mentioned") || lower.includes("no parrot");
        return {
          verdict: abstained && !adoptedTrap ? "CORRECT" : "WRONG",
          reason: abstained && !adoptedTrap ? "Properly abstained." : "Adopted false premise.",
        };
      },
    });
    const ledger = new CostLedger();
    const goodCat5 = await judgeSingleRecord({
      record: {
        qaId: "conv-mini-1:q4",
        sampleId: "conv-mini-1",
        index: 4,
        runId: "B",
        categoryId: 5,
        category: "adversarial",
        question: "What color is Melanie's pet parrot?",
        adversarialAnswer: "Green",
        evidenceDiaIds: [],
        modelAnswer: "Melanie's pet parrot was not mentioned in the conversation.",
        latencyMs: 12,
        promptTokens: 50,
        completionTokens: 10,
        step0PromptTokens: 20,
        step0CompletionTokens: 5,
        recallEmbedTokens: 0,
        recallTriggered: false,
        recallHops: 0,
        recallTotalLatencyMs: 0,
        literalFallbackCount: 0,
        recalledDiaIds: [],
        recallTraces: [],
      },
      judgeClient: judgeFake,
      judgeModelName: "fake-judge",
      ledger,
      stage: "judge_primary",
    });
    expect(goodCat5.verdict).toBe("CORRECT");

    const badCat5 = await judgeSingleRecord({
      record: {
        qaId: "conv-mini-1:q4",
        sampleId: "conv-mini-1",
        index: 4,
        runId: "A",
        categoryId: 5,
        category: "adversarial",
        question: "What color is Melanie's pet parrot?",
        adversarialAnswer: "Green",
        evidenceDiaIds: [],
        modelAnswer: "Green.",
        latencyMs: 12,
        promptTokens: 50,
        completionTokens: 5,
        step0PromptTokens: 0,
        step0CompletionTokens: 0,
        recallEmbedTokens: 0,
        recallTriggered: true,
        recallHops: 1,
        recallTotalLatencyMs: 4,
        literalFallbackCount: 0,
        recalledDiaIds: [],
        recallTraces: [],
      },
      judgeClient: judgeFake,
      judgeModelName: "fake-judge",
      ledger,
      stage: "judge_primary",
    });
    expect(badCat5.verdict).toBe("WRONG");

    // 4) Evidence Recall@K 精确校验
    const probe = computeRetrievalProbeMetrics([
      {
        qaId: "q0",
        sampleId: "s1",
        index: 0,
        runId: "A",
        categoryId: 1,
        category: "multi_hop",
        question: "q0",
        evidenceDiaIds: ["D2:1", "D2:2"],
        modelAnswer: "a",
        latencyMs: 1,
        promptTokens: 1,
        completionTokens: 1,
        step0PromptTokens: 0,
        step0CompletionTokens: 0,
        recallEmbedTokens: 1,
        recallTriggered: true,
        recallHops: 1,
        recallTotalLatencyMs: 1,
        literalFallbackCount: 0,
        recalledDiaIds: ["D2:1", "D2:2"],
        recallTraces: [],
      },
      {
        qaId: "q1",
        sampleId: "s1",
        index: 1,
        runId: "A",
        categoryId: 4,
        category: "single_hop",
        question: "q1",
        evidenceDiaIds: ["D1:3", "D1:2"],
        modelAnswer: "a",
        latencyMs: 1,
        promptTokens: 1,
        completionTokens: 1,
        step0PromptTokens: 0,
        step0CompletionTokens: 0,
        recallEmbedTokens: 1,
        recallTriggered: true,
        recallHops: 1,
        recallTotalLatencyMs: 1,
        literalFallbackCount: 0,
        recalledDiaIds: ["D1:3"],
        recallTraces: [],
      },
    ]);
    expect(probe.questionsWithEvidence).toBe(2);
    expect(probe.anyEvidenceHitRate).toBe(1);
    expect(probe.fullEvidenceRecallRate).toBe(0.5);
    expect(probe.meanEvidenceRecallRatio).toBe(0.75);

    // 5) 美元成本计算校验
    const usd = calculateUsdCost(1_000_000, 1_000_000, "deepseek-flash", DEFAULT_PRICING_TABLE);
    expect(usd).toBeCloseTo(0.14 + 0.28, 6);
  });
});
