/**
 * LoCoMo Run 0 / Run A / Run B 运行器模块入口。
 *
 * `runConversationExperiment` 执行全量上下文、纯冷库检索与完整 V2 架构三组 QA 实验。
 * 提示词、schema 校验、重试/并发辅助与单题记录构造位于 `./runners/support.ts`。
 */
import { performance } from "node:perf_hooks";
import type { RecalledMemoryNode } from "@chorus-bot/contracts";
import type { LlmClient } from "@chorus-bot/llm";
import {
  MemoryColdStore,
  type MemoryDatabase,
  MemoryRecallExecutor,
  MemoryRecallProjector,
  PriorityRuleStore,
  WorkingCanvasManager,
} from "@chorus-bot/plugin-memory";
import { type CostLedger, estimateTokensFromText } from "./cost-ledger.js";
import { formatFullConversationTranscript } from "./ingestion-adapter.js";
import type {
  BenchmarkRunId,
  ConversationIngestionSummary,
  ConversationRunArtifact,
  LocomoConversationSample,
  RecallTraceEntry,
} from "./types.js";

import {
  QA_SYSTEM_PROMPT,
  QaAnswerSchema,
  RUN_B_HOP2_SYSTEM_PROMPT,
  RUN_B_ROUTER_SYSTEM_PROMPT,
  RUN_B_SYSTEM_PRIORITY_RULE,
  RunBHop1DecisionSchema,
  RunBHop2DecisionSchema,
  buildQaRunRecord,
  collectDiaIdsFromNodes,
  executeRecallHop,
  formatRecalledNodesForContext,
  mapWithConcurrency,
  sha256Hex,
  withRetry,
  DEFAULT_RUN_A_TOP_K,
  DEFAULT_RUN_B_TOP_K,
} from "./runners/support.js";
export {
  createRuntimeJsonSchema,
  QA_SYSTEM_PROMPT,
  RUN_B_HOP2_SYSTEM_PROMPT,
  RUN_B_ROUTER_SYSTEM_PROMPT,
  RUN_B_SYSTEM_PRIORITY_RULE,
  sha256Hex,
  DEFAULT_RUN_A_TOP_K,
  DEFAULT_RUN_B_TOP_K,
} from "./runners/support.js";

export interface RunConversationOptions {
  readonly runId: BenchmarkRunId;
  readonly runTag: string;
  readonly sample: LocomoConversationSample;
  readonly llmClient: LlmClient;
  readonly ledger: CostLedger;
  readonly qaModelName: string;
  readonly embedModelName: string;
  readonly temperature?: number;
  /** Run A / Run B 需要提供建库完成的 SQLite 数据库与建库摘要。 */
  readonly db?: MemoryDatabase;
  readonly ingestion?: ConversationIngestionSummary;
  /** Run A 与 Run B 均默认 topK=8，严格对齐检索候选容量。 */
  readonly topK?: number;
  readonly embedTimeoutMs?: number;
  readonly qaConcurrency?: number;
  readonly onProgress?: (completed: number, total: number) => void;
}

/**
 * 执行单段对话在指定实验组（Run 0 / Run A / Run B）下的全部 QA 题，
 * 并返回结构化可审计工件 `ConversationRunArtifact`。
 */
export async function runConversationExperiment(
  options: RunConversationOptions,
): Promise<ConversationRunArtifact> {
  const temperature = options.temperature ?? 0;
  const concurrency = options.qaConcurrency ?? 4;
  const { sample, runId } = options;

  const qaPromptSha256 = sha256Hex(QA_SYSTEM_PROMPT);
  const routerPromptSha256 =
    runId === "B"
      ? sha256Hex(`${RUN_B_ROUTER_SYSTEM_PROMPT}\n---\n${RUN_B_HOP2_SYSTEM_PROMPT}`)
      : undefined;

  let completed = 0;
  let workingCanvasSnapshot: string | undefined;

  if (runId === "0") {
    // =========================================================================
    // Run 0：Full-Context 天花板基线（原始全量 Session 直塞，零预生成摘要）
    // =========================================================================
    const fullTranscript = formatFullConversationTranscript(sample);
    const rawTranscriptChars = fullTranscript.length;
    const rawTranscriptEstimatedTokens = estimateTokensFromText(fullTranscript);

    const { result: records, usage: runUsage } = await options.ledger.runInScope(() =>
      mapWithConcurrency(sample.qa, concurrency, async (qa) => {
        const t0 = performance.now();
        // 每道题在独立 AsyncLocalStorage 作用域内记账，杜绝并发 worker 间 Token 串读与重复累加。
        const { result: answerObj, usage } = await options.ledger.runInScope(() =>
          withRetry(() =>
            options.ledger.withStage("qa_generate", () =>
              options.llmClient.generateStructured({
                profile: "talker_chat",
                systemPrompt: QA_SYSTEM_PROMPT,
                schema: QaAnswerSchema,
                schemaName: "locomo_qa_answer",
                temperature,
                maxOutputTokens: 256,
                disableReasoning: true,
                messages: [
                  {
                    role: "user",
                    content: [
                      `Conversation Participants: ${sample.speakerA} and ${sample.speakerB}`,
                      `Latest Conversation Date: ${sample.finalSessionIsoDate}`,
                      "",
                      "=== Full Conversation Transcript ===",
                      fullTranscript,
                      "",
                      `Question: ${qa.question}`,
                    ].join("\n"),
                  },
                ],
              }),
            ),
          ),
        );

        const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
        const genUsage = usage.get("qa_generate");
        completed += 1;
        options.onProgress?.(completed, sample.qa.length);

        return buildQaRunRecord(qa, "0", answerObj.answer.trim(), {
          latencyMs,
          promptTokens: genUsage.promptTokens,
          completionTokens: genUsage.completionTokens,
          step0PromptTokens: 0,
          step0CompletionTokens: 0,
          recallEmbedTokens: 0,
          recallTriggered: false,
          recallHops: 0,
          recallTotalLatencyMs: 0,
          literalFallbackCount: 0,
          recalledDiaIds: [],
          recallTraces: [],
        });
      }),
    );

    return Object.freeze({
      schemaVersion: 1,
      sampleId: sample.sampleId,
      runId,
      runTag: options.runTag,
      createdAt: new Date().toISOString(),
      qaModel: options.qaModelName,
      embedModel: options.embedModelName,
      temperature,
      qaPromptSha256,
      rawTranscriptChars,
      rawTranscriptEstimatedTokens,
      records: Object.freeze(records),
      stageCosts: runUsage.summarize(),
    });
  }

  // Run A 与 Run B 均依赖共享冷库底表。
  if (options.db === undefined) {
    throw new Error(`Run ${runId} 必须提供已建库的 MemoryDatabase 实例。`);
  }
  const sessionId = `locomo:${sample.sampleId}`;
  const embedTimeoutMs = options.embedTimeoutMs ?? 10_000;

  if (runId === "A") {
    // =========================================================================
    // Run A：纯 Substrate 冷库检索消融基线（关闭自由画布，直接召回 Top-K）
    // =========================================================================
    const topK = options.topK ?? DEFAULT_RUN_A_TOP_K;
    const coldStore = new MemoryColdStore(options.db, {
      embedClient: options.llmClient,
      embedTimeoutMs,
      defaultTopK: topK,
    });

    const { result: records, usage: runUsage } = await options.ledger.runInScope(() =>
      mapWithConcurrency(sample.qa, concurrency, async (qa) => {
        const t0 = performance.now();
        const { result: perQa, usage } = await options.ledger.runInScope(async () => {
          const tRecallStart = performance.now();
          const recallPayload = await options.ledger.withStage("qa_recall_embed", () =>
            coldStore.recall({
              sessionId,
              query: qa.question,
              topK,
            }),
          );
          const recallLatencyMs = Math.round((performance.now() - tRecallStart) * 100) / 100;
          const recalledDiaIds = collectDiaIdsFromNodes(recallPayload.nodes);
          const traceEntry: RecallTraceEntry = Object.freeze({
            hop: 1,
            query: qa.question,
            mode: recallPayload.mode,
            latencyMs: recallLatencyMs,
            nodeIds: Object.freeze(recallPayload.nodes.map((n) => n.nodeId)),
            recalledDiaIds,
            recalledCount: recallPayload.nodes.length,
          });

          const answerObj = await withRetry(() =>
            options.ledger.withStage("qa_generate", () =>
              options.llmClient.generateStructured({
                profile: "talker_chat",
                systemPrompt: QA_SYSTEM_PROMPT,
                schema: QaAnswerSchema,
                schemaName: "locomo_qa_answer",
                temperature,
                maxOutputTokens: 256,
                disableReasoning: true,
                messages: [
                  {
                    role: "user",
                    content: [
                      `Conversation Participants: ${sample.speakerA} and ${sample.speakerB}`,
                      `Latest Conversation Date: ${sample.finalSessionIsoDate}`,
                      "",
                      "=== Recalled Cold-Store Memory Records ===",
                      formatRecalledNodesForContext(recallPayload.nodes),
                      "",
                      `Question: ${qa.question}`,
                    ].join("\n"),
                  },
                ],
              }),
            ),
          );

          return { recallPayload, recallLatencyMs, recalledDiaIds, traceEntry, answerObj };
        });

        const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
        const embedUsage = usage.get("qa_recall_embed");
        const genUsage = usage.get("qa_generate");
        completed += 1;
        options.onProgress?.(completed, sample.qa.length);

        return buildQaRunRecord(qa, "A", perQa.answerObj.answer.trim(), {
          latencyMs,
          promptTokens: genUsage.promptTokens,
          completionTokens: genUsage.completionTokens,
          step0PromptTokens: 0,
          step0CompletionTokens: 0,
          recallEmbedTokens: embedUsage.totalTokens,
          recallTriggered: true,
          recallHops: 1,
          recallTotalLatencyMs: perQa.recallLatencyMs,
          literalFallbackCount: perQa.recallPayload.mode === "literal_fallback" ? 1 : 0,
          recalledDiaIds: perQa.recalledDiaIds,
          recallTraces: [perQa.traceEntry],
        });
      }),
    );

    return Object.freeze({
      schemaVersion: 1,
      sampleId: sample.sampleId,
      runId,
      runTag: options.runTag,
      createdAt: new Date().toISOString(),
      qaModel: options.qaModelName,
      embedModel: options.ingestion?.embedModel ?? options.embedModelName,
      temperature,
      qaPromptSha256,
      ...(options.ingestion !== undefined ? { ingestion: options.ingestion } : {}),
      records: Object.freeze(records),
      stageCosts: runUsage.summarize(),
    });
  }

  // ===========================================================================
  // Run B：完整 chorus-bot V2 架构
  // PriorityRuleStore (1 条独立 SYSTEM 规则) + WorkingCanvas + Step 0 路由 +
  // MemoryRecallExecutor (最多 2 跳显式回忆，topK 与 Run A 严格对齐) + MemoryRecallProjector
  // ===========================================================================
  const topK = Math.max(1, Math.min(20, Math.floor(options.topK ?? DEFAULT_RUN_B_TOP_K)));
  const priorityStore = new PriorityRuleStore(options.db);
  const existingRules = priorityStore.listActiveDirectives(sessionId);
  if (
    !existingRules.some((r) => r.source === "SYSTEM" && r.ruleText === RUN_B_SYSTEM_PRIORITY_RULE)
  ) {
    priorityStore.addRule({
      sessionId,
      ruleText: RUN_B_SYSTEM_PRIORITY_RULE,
      source: "SYSTEM",
    });
  }
  const activeDirectives = priorityStore.listActiveDirectives(sessionId);
  const priorityBlock = activeDirectives
    .map((rule, idx) => `${idx + 1}. [${rule.source}] ${rule.ruleText}`)
    .join("\n");

  const canvasManager = new WorkingCanvasManager(options.db);
  const currentCanvas = canvasManager.getCurrentSnapshot(sessionId);
  workingCanvasSnapshot = currentCanvas?.contentMarkdown ?? "";
  const workingCanvasMeta = Object.freeze({
    currentTokens: currentCanvas?.estimatedTokens ?? 0,
    activePageTokens: currentCanvas?.activePageTokens ?? currentCanvas?.estimatedTokens ?? 0,
    archivedChapterCount: currentCanvas?.archivedChapterCount ?? 0,
    hardLimitTokens: currentCanvas?.hardLimitTokens ?? canvasManager.limits.hardLimitTokens,
    currentChars: currentCanvas?.charCount ?? 0,
    hardLimitChars: currentCanvas?.hardLimitChars ?? canvasManager.limits.hardLimitTokens * 4,
  });
  const coldCountRow = options.db
    .prepare("SELECT COUNT(*) AS cnt FROM memory_nodes WHERE session_id = ?")
    .get(sessionId) as { cnt?: number } | undefined;
  const coldStoreRecordCount = Number(coldCountRow?.cnt ?? 0);

  const coldStore = new MemoryColdStore(options.db, {
    embedClient: options.llmClient,
    embedTimeoutMs,
    defaultTopK: topK,
  });
  const recallExecutor = new MemoryRecallExecutor({
    coldStore,
    resolveSessionId: () => sessionId,
    maxTopK: topK,
  });
  // 投影预算按 topK 等比预留（默认 topK=8 -> 2400 tokens），确保 8 条原始对话窗口不被过早腰斩。
  const recallProjector = new MemoryRecallProjector({
    maxNodes: topK,
    maxSummaryTokens: Math.max(1_600, topK * 300),
  });

  const { result: records, usage: runUsage } = await options.ledger.runInScope(() =>
    mapWithConcurrency(sample.qa, concurrency, async (qa) => {
      const t0 = performance.now();
      // 每道题在独立作用域内隔离记账，保证 Step 0 / Recall Embed / QA Generate 严格 1:1 对应真实 usage。
      const { result: perQa, usage } = await options.ledger.runInScope(async () => {
        // 1) Step 0 控制决策：判断 WorkingCanvas 是否已足够直接作答（DIRECT），还是需要显式 memory_recall。
        const hop1Decision = await withRetry(() =>
          options.ledger.withStage("qa_step0", () =>
            options.llmClient.generateStructured({
              profile: "step0_fast",
              systemPrompt: RUN_B_ROUTER_SYSTEM_PROMPT,
              schema: RunBHop1DecisionSchema,
              schemaName: "locomo_run_b_step0",
              temperature: 0,
              maxOutputTokens: 200,
              disableReasoning: true,
              messages: [
                {
                  role: "user",
                  content: JSON.stringify({
                    participants: [sample.speakerA, sample.speakerB],
                    latestConversationDate: sample.finalSessionIsoDate,
                    priorityDirectives: priorityBlock,
                    workingCanvasMeta,
                    coldStoreRecordCount,
                    workingCanvas: workingCanvasSnapshot ?? "",
                    question: qa.question,
                  }),
                },
              ],
            }),
          ),
        );

        const recallTraces: RecallTraceEntry[] = [];
        const recalledNodesById = new Map<string, RecalledMemoryNode>();
        const projectedFacts: string[] = [];
        let recallTotalLatencyMs = 0;
        let literalFallbackCount = 0;

        // 2) 若触发显式 memory_recall，执行第 1 跳并在必要时执行第 2 跳多跳回忆。
        if (hop1Decision.action === "RECALL") {
          const hop1Query =
            hop1Decision.query.trim().length > 0 ? hop1Decision.query.trim() : qa.question;
          const hop1Result = await executeRecallHop({
            executor: recallExecutor,
            projector: recallProjector,
            ledger: options.ledger,
            actionId: `${qa.qaId}:hop1`,
            sessionId,
            query: hop1Query,
            topK,
            hop: 1,
          });
          recallTraces.push(hop1Result.trace);
          recallTotalLatencyMs += hop1Result.trace.latencyMs;
          if (hop1Result.trace.mode === "literal_fallback") literalFallbackCount += 1;
          for (const node of hop1Result.nodes) {
            recalledNodesById.set(node.nodeId, node);
          }
          projectedFacts.push(...hop1Result.projectedFacts);

          // 第 2 跳决策：仅消费精简的 WorkingCanvas + 问题 + 首跳召回投影摘要（避免将未截断多窗全文塞入 Router）。
          const hop2Decision = await withRetry(() =>
            options.ledger.withStage("qa_step0", () =>
              options.llmClient.generateStructured({
                profile: "step0_fast",
                systemPrompt: RUN_B_HOP2_SYSTEM_PROMPT,
                schema: RunBHop2DecisionSchema,
                schemaName: "locomo_run_b_hop2",
                temperature: 0,
                maxOutputTokens: 200,
                disableReasoning: true,
                messages: [
                  {
                    role: "user",
                    content: JSON.stringify({
                      participants: [sample.speakerA, sample.speakerB],
                      latestConversationDate: sample.finalSessionIsoDate,
                      question: qa.question,
                      workingCanvas: workingCanvasSnapshot ?? "",
                      hop1Query,
                      hop1ProjectedSummary: hop1Result.projectedFacts,
                    }),
                  },
                ],
              }),
            ),
          );

          if (
            hop2Decision.action === "RECALL" &&
            hop2Decision.query.trim().length > 0 &&
            hop2Decision.query.trim().toLowerCase() !== hop1Query.toLowerCase()
          ) {
            const hop2Query = hop2Decision.query.trim();
            const hop2Result = await executeRecallHop({
              executor: recallExecutor,
              projector: recallProjector,
              ledger: options.ledger,
              actionId: `${qa.qaId}:hop2`,
              sessionId,
              query: hop2Query,
              topK,
              hop: 2,
            });
            recallTraces.push(hop2Result.trace);
            recallTotalLatencyMs += hop2Result.trace.latencyMs;
            if (hop2Result.trace.mode === "literal_fallback") literalFallbackCount += 1;
            for (const node of hop2Result.nodes) {
              recalledNodesById.set(node.nodeId, node);
            }
            projectedFacts.push(...hop2Result.projectedFacts);
          }
        }

        const mergedRecalledNodes = [...recalledNodesById.values()];
        const allRecalledDiaIds = collectDiaIdsFromNodes(mergedRecalledNodes);

        // 3) 汇总 PriorityDirectives + WorkingCanvas + 召回的 verifiedFacts 生成最终答复。
        const answerObj = await withRetry(() =>
          options.ledger.withStage("qa_generate", () =>
            options.llmClient.generateStructured({
              profile: "talker_chat",
              systemPrompt: QA_SYSTEM_PROMPT,
              schema: QaAnswerSchema,
              schemaName: "locomo_qa_answer",
              temperature,
              maxOutputTokens: 256,
              disableReasoning: true,
              messages: [
                {
                  role: "user",
                  content: [
                    `Conversation Participants: ${sample.speakerA} and ${sample.speakerB}`,
                    `Latest Conversation Date: ${sample.finalSessionIsoDate}`,
                    "",
                    "=== Priority Directives ===",
                    priorityBlock,
                    "",
                    "=== Working Canvas (Bounded Working Memory) ===",
                    workingCanvasSnapshot && workingCanvasSnapshot.length > 0
                      ? workingCanvasSnapshot
                      : "(Empty working canvas)",
                    ...(mergedRecalledNodes.length > 0
                      ? [
                          "",
                          "=== Verified Recalled Facts (Cold Store + Annotations) ===",
                          formatRecalledNodesForContext(mergedRecalledNodes),
                        ]
                      : []),
                    ...(projectedFacts.length > 0
                      ? ["", "=== Projected Recall Summary ===", projectedFacts.join("\n")]
                      : []),
                    "",
                    `Question: ${qa.question}`,
                  ].join("\n"),
                },
              ],
            }),
          ),
        );

        return {
          answerObj,
          recallTraces,
          recallTotalLatencyMs,
          literalFallbackCount,
          allRecalledDiaIds,
        };
      });

      const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
      const step0Usage = usage.get("qa_step0");
      const embedUsage = usage.get("qa_recall_embed");
      const genUsage = usage.get("qa_generate");
      completed += 1;
      options.onProgress?.(completed, sample.qa.length);

      return buildQaRunRecord(qa, "B", perQa.answerObj.answer.trim(), {
        latencyMs,
        promptTokens: genUsage.promptTokens,
        ...(genUsage.cachedPromptTokens > 0
          ? { cachedPromptTokens: genUsage.cachedPromptTokens }
          : {}),
        completionTokens: genUsage.completionTokens,
        step0PromptTokens: step0Usage.promptTokens,
        ...(step0Usage.cachedPromptTokens > 0
          ? { step0CachedPromptTokens: step0Usage.cachedPromptTokens }
          : {}),
        step0CompletionTokens: step0Usage.completionTokens,
        recallEmbedTokens: embedUsage.totalTokens,
        recallTriggered: perQa.recallTraces.length > 0,
        recallHops: perQa.recallTraces.length,
        recallTotalLatencyMs: Math.round(perQa.recallTotalLatencyMs * 100) / 100,
        literalFallbackCount: perQa.literalFallbackCount,
        recalledDiaIds: perQa.allRecalledDiaIds,
        recallTraces: perQa.recallTraces,
      });
    }),
  );

  return Object.freeze({
    schemaVersion: 1,
    sampleId: sample.sampleId,
    runId,
    runTag: options.runTag,
    createdAt: new Date().toISOString(),
    qaModel: options.qaModelName,
    embedModel: options.ingestion?.embedModel ?? options.embedModelName,
    temperature,
    qaPromptSha256,
    ...(routerPromptSha256 !== undefined ? { routerPromptSha256 } : {}),
    ...(options.ingestion !== undefined ? { ingestion: options.ingestion } : {}),
    workingCanvasSnapshot,
    records: Object.freeze(records),
    stageCosts: runUsage.summarize(),
  });
}
