import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeLlmClient } from "@chorus-bot/llm";
import { parseLocomoCliArgs } from "../cli.js";
import {
  calculateUsdCost,
  CostLedger,
  CostTrackingLlmClient,
  DEFAULT_PRICING_TABLE,
} from "../cost-ledger.js";
import {
  ADVERSARIAL_JUDGE_SYSTEM_PROMPT,
  computeCohensKappa,
  computeRetrievalProbeMetrics,
  computeTokenF1,
  evaluateQaRecords,
  judgeSingleRecord,
  runDualJudgeCrossCheck,
} from "../evaluator.js";
import {
  extractDiaIdsFromContextBrief,
  formatFullConversationTranscript,
  groupSessionsIntoEpochs,
  ingestLocomoConversation,
} from "../ingestion-adapter.js";
import {
  loadLocomoDataset,
  LocomoDatasetNotFoundError,
  parseLocomoDateTimeToIso,
  selectConversations,
} from "../loader.js";
import {
  buildErrorAutopsyMarkdown,
  buildReportFromArtifacts,
  formatLocomoReportMarkdown,
  writeLocomoReportBundle,
} from "../reporter.js";
import { runConversationExperiment } from "../runners.js";
import type { ConversationRunArtifact } from "../types.js";

const PRE_SUMMARY_SENTINEL = "SECRET_PREGENERATED_SUMMARY_DO_NOT_LEAK";
const PRE_EVENT_SENTINEL = "SECRET_EVENT_SUMMARY_DO_NOT_LEAK";
const PRE_OBS_SENTINEL = "SECRET_OBSERVATION_DO_NOT_LEAK";

/** 构造包含全部关键边界特征的迷你 synthetic locomo-mini.json 夹具。 */
function buildSyntheticLocomoMiniJson(): unknown[] {
  return [
    {
      sample_id: "conv-mini-1",
      // 反作弊干扰项：必须被 loader 彻底丢弃
      session_summary: {
        session_1_summary: PRE_SUMMARY_SENTINEL,
        session_2_summary: PRE_SUMMARY_SENTINEL,
      },
      event_summary: {
        events_session_1: PRE_EVENT_SENTINEL,
      },
      observation: {
        session_1_observation: PRE_OBS_SENTINEL,
      },
      conversation: {
        speaker_a: "Caroline",
        speaker_b: "Melanie",
        // 故意乱序存放 session_2 与 session_1，验证 loader 按编号升序排序
        session_2_date_time: "3:15 pm on 14 May, 2023",
        session_2: [
          {
            dia_id: "D2:1",
            speaker: "Melanie",
            text: "How did your pottery workshop go yesterday?",
          },
          {
            dia_id: "D2:2",
            speaker: "Caroline",
            text: "It was amazing! I made a blue ceramic mug at the Cedar Studio.",
            blip_caption: "a handmade blue ceramic mug on a wooden table",
          },
        ],
        session_1_date_time: "1:56 pm on 8 May, 2023",
        session_1: [
          {
            dia_id: "D1:1",
            speaker: "Caroline",
            text: "Hey Melanie! I just joined the LGBTQ support group this week.",
          },
          {
            dia_id: "D1:2",
            speaker: "Melanie",
            text: "That is wonderful! I painted a sunrise by the lake last Sunday.",
            blip_caption: "a colorful oil painting of a sunrise over a calm lake",
          },
          {
            dia_id: "D1:3",
            speaker: "Caroline",
            text: "I also adopted a rescue dog named Milo from the shelter.",
          },
        ],
      },
      qa: [
        {
          question: "What did Caroline make at the studio she visited before May 14?",
          answer: "A blue ceramic mug",
          evidence: ["D2:1", "D2:2"],
          category: 1, // multi_hop
        },
        {
          question: "When did Caroline attend the pottery workshop?",
          answer: "13 May 2023",
          evidence: ["D2:1"],
          category: 2, // temporal
        },
        {
          question: "What kind of creative hobby does Melanie enjoy?",
          answer: "Oil painting landscapes",
          evidence: ["D1:2"],
          category: 3, // open_domain
        },
        {
          question: "What is the name of Caroline's rescue dog?",
          answer: "Milo",
          evidence: ["D1:3"],
          category: 4, // single_hop
        },
        {
          question: "What color is Melanie's pet parrot?",
          // Category 5 无 answer，仅有错误前提干扰项 adversarial_answer
          adversarial_answer: "Green",
          evidence: [],
          category: 5, // adversarial
        },
      ],
    },
  ];
}

/** 根据文本关键词生成确定性归一化向量，保证相似查询在测试中精准命中对应窗口。 */
function deterministicEmbedVector(text: string): number[] {
  const lower = text.toLowerCase();
  const vec = [
    lower.includes("mug") || lower.includes("pottery") || lower.includes("cedar") ? 1 : 0.05,
    lower.includes("milo") || lower.includes("dog") || lower.includes("shelter") ? 1 : 0.05,
    lower.includes("paint") || lower.includes("sunrise") || lower.includes("lake") ? 1 : 0.05,
    lower.includes("lgbtq") || lower.includes("support") ? 1 : 0.05,
    lower.includes("parrot") ? 1 : 0.05,
    0.1,
  ];
  return vec;
}

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "chorus-locomo-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("LoCoMo benchmark adapter (deterministic offline suite)", () => {
  it("loads locomo-mini.json, sorts sessions ascending, parses ISO dates, strips pre-generated summaries, and guides when missing", () => {
    const dir = createTempDir();
    const missingPath = path.join(dir, "nonexistent-locomo10.json");
    expect(() => loadLocomoDataset(missingPath)).toThrowError(LocomoDatasetNotFoundError);
    try {
      loadLocomoDataset(missingPath);
    } catch (error) {
      expect((error as Error).message).toContain("snap-research/locomo");
      expect((error as Error).message).toContain("data/locomo10.json");
    }

    const miniPath = path.join(dir, "locomo-mini.json");
    writeFileSync(miniPath, JSON.stringify(buildSyntheticLocomoMiniJson()), "utf8");

    const loaded = loadLocomoDataset(miniPath);
    expect(loaded.samples).toHaveLength(1);
    const sample = loaded.samples[0]!;
    expect(sample.sampleId).toBe("conv-mini-1");
    expect(sample.speakerA).toBe("Caroline");
    expect(sample.speakerB).toBe("Melanie");

    // 按 session 编号升序排列
    expect(sample.sessions.map((s) => s.sessionId)).toEqual(["session_1", "session_2"]);
    expect(sample.sessions[0]!.isoDateTime).toBe("2023-05-08T13:56:00.000Z");
    expect(sample.sessions[1]!.isoDateTime).toBe("2023-05-14T15:15:00.000Z");
    expect(parseLocomoDateTimeToIso("10:30 am on May 8, 2023").isoDateTime).toBe("2023-05-08T10:30:00.000Z");

    // 5 类 QA 编码与 Category 5 特别处理
    expect(sample.qa.map((q) => q.category)).toEqual([
      "multi_hop",
      "temporal",
      "open_domain",
      "single_hop",
      "adversarial",
    ]);
    const cat5 = sample.qa[4]!;
    expect(cat5.answer).toBeUndefined();
    expect(cat5.adversarialAnswer).toBe("Green");

    // 反作弊断言：预生成摘要 0 泄漏
    const serialized = JSON.stringify(sample);
    expect(serialized).not.toContain(PRE_SUMMARY_SENTINEL);
    expect(serialized).not.toContain(PRE_EVENT_SENTINEL);
    expect(serialized).not.toContain(PRE_OBS_SENTINEL);

    // 双人发言与 blip_caption 100% 完整保留，且不使用 [引用]
    const transcript = formatFullConversationTranscript(sample);
    expect(transcript).toContain("[D1:2 | Melanie] That is wonderful! I painted a sunrise by the lake last Sunday. (shared a photo: a colorful oil painting of a sunrise over a calm lake)");
    expect(transcript).toContain("[D2:2 | Caroline] It was amazing! I made a blue ceramic mug at the Cedar Studio. (shared a photo: a handmade blue ceramic mug on a wooden table)");
    expect(transcript).not.toContain("[引用]");
    expect(transcript).not.toContain(PRE_SUMMARY_SENTINEL);

    // 对话选择器校验
    expect(selectConversations(loaded.samples, "1")).toHaveLength(1);
    expect(selectConversations(loaded.samples, "conv-mini-1")[0]!.sampleId).toBe("conv-mini-1");
  });

  it("ingests cold store & working canvas with exact historical event_time, zero summary leakage, and idempotent --resume", async () => {
    const dir = createTempDir();
    const miniPath = path.join(dir, "locomo-mini.json");
    writeFileSync(miniPath, JSON.stringify(buildSyntheticLocomoMiniJson()), "utf8");
    const sample = loadLocomoDataset(miniPath).samples[0]!;
    const dbPath = path.join(dir, "conv-mini-1.db");

    const seenTexts: string[] = [];
    const fake = new FakeLlmClient({
      embedModel: "doubao-embedding-vision-251215",
      onEmbed: (req) => {
        const inputs = typeof req.input === "string" ? [req.input] : [...req.input];
        seenTexts.push(...inputs);
        return inputs.map((text) => deterministicEmbedVector(text));
      },
      onStructured: (req) => {
        const content = req.messages.map((m) => m.content).join("\n");
        seenTexts.push(content);
        if (req.schemaName === "chorus_autonomous_memory_plan") {
          if (content.includes("session_1")) {
            return {
              canvasEdits: [
                { op: "append", newText: "- 2023-05-08: Caroline adopted rescue dog Milo; Melanie enjoys sunrise oil painting." },
              ],
              referencedNodeIdsToAdd: [],
              // 故意返回 archiveNodes，验证适配器会拦截双写，绝不往共享冷库写入无 dia_id 摘要副本。
              archiveNodes: [
                {
                  content: "Duplicate summary node that must not pollute memory_nodes",
                  evidenceQuote: "adopted a rescue dog named Milo",
                },
              ],
              annotateNodes: [],
            };
          }
          return {
            canvasEdits: [
              { op: "append", newText: "- 2023-05-14: Caroline made a blue ceramic mug at Cedar Studio yesterday (2023-05-13)." },
            ],
            referencedNodeIdsToAdd: [],
            archiveNodes: [],
            annotateNodes: [],
          };
        }
        throw new Error(`Unexpected schema: ${req.schemaName}`);
      },
    });

    const ledger = new CostLedger();
    const tracked = new CostTrackingLlmClient(fake, ledger);

    // 首次建库
    const first = await ingestLocomoConversation({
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

    expect(first.summary.coldIngestedFromCache).toBe(false);
    expect(first.summary.canvasIngestedFromCache).toBe(false);
    expect(first.summary.embedModel).toBe("doubao-embedding-vision-251215");
    expect(first.summary.coldWindowCount).toBe(2);
    expect(first.summary.v2CanvasStats?.hardLimitBreaches).toBe(0);
    expect(first.summary.v2CanvasStats?.finalCanvasVersion).toBe(2);

    // 断言历史 event_time 精确落盘，且 context_brief 完整记录 dia_ids
    const nodeRows = first.db.prepare(`
      SELECT node_id, content, context_brief, event_time, embedding_model, embedding_dim
      FROM memory_nodes
      WHERE session_id = ?
      ORDER BY created_seq ASC
    `).all(first.summary.sessionId) as unknown as readonly {
      readonly node_id: string;
      readonly content: string;
      readonly context_brief: string;
      readonly event_time: string;
      readonly embedding_model: string;
      readonly embedding_dim: number;
    }[];

    expect(nodeRows).toHaveLength(2);
    expect(nodeRows[0]!.event_time).toBe("2023-05-08T13:56:00.000Z");
    expect(nodeRows[1]!.event_time).toBe("2023-05-14T15:15:00.000Z");
    expect(nodeRows[0]!.embedding_model).toBe("doubao-embedding-vision-251215");
    expect(nodeRows[0]!.embedding_dim).toBe(6);
    expect(extractDiaIdsFromContextBrief(nodeRows[0]!.context_brief)).toEqual(["D1:1", "D1:2", "D1:3"]);
    expect(extractDiaIdsFromContextBrief(nodeRows[1]!.context_brief)).toEqual(["D2:1", "D2:2"]);
    expect(nodeRows[0]!.content).toContain("shared a photo: a colorful oil painting of a sunrise over a calm lake");
    expect(nodeRows[1]!.content).toContain("shared a photo: a handmade blue ceramic mug on a wooden table");

    // 断言画布快照时间戳与历史 Session 时间一致
    const canvasRows = first.db.prepare(`
      SELECT canvas_version, created_at FROM working_canvas_snapshots WHERE session_id = ? ORDER BY canvas_version ASC
    `).all(first.summary.sessionId) as unknown as readonly { canvas_version: number; created_at: string }[];
    expect(canvasRows).toEqual([
      { canvas_version: 1, created_at: "2023-05-08T13:56:00.000Z" },
      { canvas_version: 2, created_at: "2023-05-14T15:15:00.000Z" },
    ]);

    // 断言所有发往 LLM/Embed 的载荷均不含预生成摘要
    const allSeen = seenTexts.join("\n");
    expect(allSeen).not.toContain(PRE_SUMMARY_SENTINEL);
    expect(allSeen).not.toContain(PRE_EVENT_SENTINEL);
    expect(allSeen).not.toContain(PRE_OBS_SENTINEL);
    expect(allSeen).toContain("Session Timestamp: 2023-05-08");
    expect(allSeen).toContain("Session Timestamp: 2023-05-14");
    expect(first.summary.v2CanvasStats?.archivedBySidecarCount).toBe(0);

    const embedCallsAfterFirst = fake.embedRequests.length;
    const structuredCallsAfterFirst = fake.structuredRequests.length;
    first.db.close();

    // 二次 --resume：绝不重复写入冷库，也绝不重复调用 Embed/Sidecar
    const second = await ingestLocomoConversation({
      sample,
      dbPath,
      llmClient: tracked,
      ledger,
      llmModelName: "deepseek-flash",
      fallbackEmbedModelName: "doubao-embedding-vision-251215",
      buildWorkingCanvas: true,
      consolidateMode: "session",
      resume: true,
    });
    expect(second.summary.coldIngestedFromCache).toBe(true);
    expect(second.summary.canvasIngestedFromCache).toBe(true);
    expect(fake.embedRequests.length).toBe(embedCallsAfterFirst);
    expect(fake.structuredRequests.length).toBe(structuredCallsAfterFirst);

    const nodeCountRow = second.db.prepare(
      "SELECT COUNT(*) AS cnt FROM memory_nodes WHERE session_id = ?",
    ).get(second.summary.sessionId) as { cnt: number };
    expect(Number(nodeCountRow.cnt)).toBe(2);
    second.db.close();
  });

  it("computes Token F1, Category 5 adversarial judge, Cohen's kappa, Evidence Recall@K, and cost ledger accurately", async () => {
    // 1) Token F1 精确校验（忽略大小写、冠词、标点）
    expect(computeTokenF1("A blue ceramic mug!", "the blue ceramic mug")).toBeCloseTo(1.0, 5);
    expect(computeTokenF1("blue mug", "a blue ceramic mug")).toBeCloseTo((2 * 1 * (2 / 3)) / (1 + 2 / 3), 5);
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
        qaId: "q0", sampleId: "s1", index: 0, runId: "A", categoryId: 1, category: "multi_hop",
        question: "q0", evidenceDiaIds: ["D2:1", "D2:2"], modelAnswer: "a",
        latencyMs: 1, promptTokens: 1, completionTokens: 1, step0PromptTokens: 0, step0CompletionTokens: 0,
        recallEmbedTokens: 1, recallTriggered: true, recallHops: 1, recallTotalLatencyMs: 1,
        literalFallbackCount: 0, recalledDiaIds: ["D2:1", "D2:2"], recallTraces: [],
      },
      {
        qaId: "q1", sampleId: "s1", index: 1, runId: "A", categoryId: 4, category: "single_hop",
        question: "q1", evidenceDiaIds: ["D1:3", "D1:2"], modelAnswer: "a",
        latencyMs: 1, promptTokens: 1, completionTokens: 1, step0PromptTokens: 0, step0CompletionTokens: 0,
        recallEmbedTokens: 1, recallTriggered: true, recallHops: 1, recallTotalLatencyMs: 1,
        literalFallbackCount: 0, recalledDiaIds: ["D1:3"], recallTraces: [],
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
              canvasEdits: [{ op: "append", newText: "- Caroline adopted Milo; Melanie paints sunrise." }],
              referencedNodeIdsToAdd: [],
              archiveNodes: [],
              annotateNodes: [],
            };
          }
          return {
            canvasEdits: [{ op: "append", newText: "- Caroline attended pottery workshop at Cedar Studio on 2023-05-13." }],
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
          return { action: "RECALL", query: payload.question, reason: "Need cold store verification." };
        }
        if (req.schemaName === "locomo_run_b_hop2") {
          const payload = JSON.parse(text) as { question: string };
          if (payload.question.includes("studio") && payload.question.includes("make")) {
            return { action: "RECALL", query: "Cedar Studio blue ceramic mug", reason: "Verify exact item made." };
          }
          return { action: "ANSWER", query: "", reason: "Sufficient evidence." };
        }
        if (req.schemaName === "locomo_qa_answer") {
          if (text.includes("Question: What did Caroline make")) return { answer: "A blue ceramic mug" };
          if (text.includes("Question: When did Caroline attend")) return { answer: "13 May 2023" };
          if (text.includes("Question: What kind of creative hobby")) return { answer: "Wrong hobby guess" };
          if (text.includes("Question: What is the name of Caroline's rescue dog")) return { answer: "Milo" };
          return { answer: "Melanie's pet parrot was not mentioned in the conversation." };
        }
        if (req.schemaName === "locomo_judge_standard") {
          const payload = JSON.parse(text) as { gold_reference_answer: string; model_answer: string };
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

      const isStep0 = body.schemaName === "locomo_run_b_step0" || body.schemaName === "locomo_run_b_hop2";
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
    expect(runBArt.stageCosts.find((s) => s.stage === "qa_step0")?.promptTokens).toBe(expectedStep0PromptTotal);
    expect(runBArt.stageCosts.find((s) => s.stage === "qa_generate")?.promptTokens).toBe(expectedRunBQaPrompt);
    expect(ledger.getStageSummary("qa_step0").promptTokens).toBe(expectedStep0PromptTotal);
    expect(ledger.getStageSummary("qa_generate").promptTokens).toBe(expectedQaPromptTotal);
  });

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
        { dia_id: `D${s}:1`, speaker: "Alice", text: `Session ${s}: I trained for the marathon race today.` },
        { dia_id: `D${s}:2`, speaker: "Bob", text: `Session ${s}: Great marathon running progress!` },
      ];
    }
    const fixturePath = path.join(dir, "locomo-topk8.json");
    writeFileSync(fixturePath, JSON.stringify([{
      sample_id: "conv-topk8",
      conversation: multiSessionConv,
      qa: [{
        question: "What race did Alice train for?",
        answer: "Marathon",
        evidence: ["D1:1"],
        category: 4,
      }],
    }]), "utf8");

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
            archiveNodes: [{ content: "No dia_id summary", evidenceQuote: "trained for the marathon" }],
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
          return { action: "RECALL", query: "Alice marathon race training", reason: "Verify cold store." };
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
    const nodeCount = ingested.db.prepare("SELECT COUNT(*) AS cnt FROM memory_nodes WHERE session_id = ?")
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

  it("supports --sample-ids CLI filter and reports chapterCount, voluntaryForkCount, and safetyValveForkCount in Run B V2 telemetry", async () => {
    const parsed = parseLocomoCliArgs([
      "--data", "data/locomo10.json",
      "--runs", "A,B",
      "--sample-ids", "conv-42,conv-47",
      "--consolidate", "session",
      "--out", "reports/locomo-fork-pilot-42-47",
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
              canvasEdits: [{ op: "append", newText: "- 2023-05-08: Caroline joined support group and adopted Milo." }],
              referencedNodeIdsToAdd: [],
              archiveNodes: [],
              annotateNodes: [],
            };
          }
          return {
            canvasEdits: [{
              op: "seal_and_fork",
              chapterSummary: "May 8, 2023: Support group & Milo adoption.",
              carryOverMarkdown: "- 2023-05-14: Caroline made a blue ceramic mug at Cedar Studio.",
            }],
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
    expect(runB.workingCanvasSnapshot).toContain("[Ch.1] May 8, 2023: Support group & Milo adoption.");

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

  it("supports --consolidate epoch_fork mode using CacheSafeForkConsolidator with cachedPromptTokens tracking", async () => {
    const parsed = parseLocomoCliArgs([
      "--data", "data/locomo10.json",
      "--runs", "B",
      "--sample-ids", "conv-42,conv-47",
      "--consolidate", "epoch_fork",
      "--out", "reports/locomo-v2-2-epoch-fork-42-47",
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
