import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { MemoryRecallPayload, RecalledMemoryNode } from "@chorus-bot/contracts";
import type { LlmClient } from "@chorus-bot/llm";
import {
  MemoryColdStore,
  MemoryDatabase,
  MemoryRecallExecutor,
  MemoryRecallProjector,
  PriorityRuleStore,
  WorkingCanvasManager,
} from "@chorus-bot/plugin-memory";
import { CostLedger, estimateTokensFromText } from "./cost-ledger.js";
import {
  extractDiaIdsFromContextBrief,
  formatFullConversationTranscript,
} from "./ingestion-adapter.js";
import type {
  BenchmarkRunId,
  ConversationIngestionSummary,
  ConversationRunArtifact,
  LocomoConversationSample,
  LocomoQaItem,
  QaRunRecord,
  RecallTraceEntry,
} from "./types.js";

export const DEFAULT_RUN_A_TOP_K = 8;
export const DEFAULT_RUN_B_TOP_K = 8;

/** Run B Priority 层唯一注入的独立 SYSTEM 护栏规则（保持简洁客观，不引入机械拒答偏置）。 */
export const RUN_B_SYSTEM_PRIORITY_RULE =
  "Ground your answers in the working memory and recalled records; never fabricate unmentioned facts, and clearly point out unmentioned topics or false premises.";

/**
 * 三组对照（Run 0 / Run A / Run B）共享的统一 QA 系统提示词（V2.2a 与生产 Talker 语义同构）。
 * 保证唯一变量是上下文获取架构，而非回答格式或拒答策略差异：
 * - 阐明双维度存储客观物理分工（时间维以更新时间戳证据为准；保真维以无损原文核实细节，画布未提及不代表未发生）；
 * - 保留“绝不凭空编造未出现过的具体事实”的诚实底线；
 * - 允许基于对话中已有事实进行合理的常识综合与审慎推断，避免在 open_domain 题上机械拒答。
 */
export const QA_SYSTEM_PROMPT = [
  "You are a factual QA assistant answering questions based on the provided conversation memory/context.",
  "Memory storage architecture (two orthogonal dimensions):",
  "- `Working Canvas` and `Archived Chapters` are lossy compressed navigation views recording the latest evolving states and macro timeline; the underlying cold store (recalled via `memory_recall`) preserves lossless verbatim transcripts, complete event lists, exact timestamps, and speaker attribution.",
  "- Time dimension: if a latest evolving state conflicts with an earlier verbatim quote due to a state change, trust the more recently timestamped evidence.",
  "- Fidelity dimension: omission of an early detail from `Working Canvas` or `Archived Chapters` does NOT mean the event never happened; rely on verbatim cold-store records when available to verify exact dates, proper nouns, speaker attribution, specific details, or complete cross-time lists rather than asserting hastily from lossy summaries alone.",
  "Guidelines:",
  "1. Answer concisely and directly with accurate facts (names, dates, places, numbers, or short phrases) supported by the provided context.",
  "2. Resolve relative dates (e.g., 'yesterday', 'last week', 'next month') into explicit dates using the session date headers when available.",
  "3. Reasonable commonsense synthesis and careful inference grounded in the facts present in the conversation are allowed when the question asks for a general judgment or open-domain conclusion.",
  "4. Never fabricate specific facts, events, or attributes not supported by the context. If the question asks about something never mentioned or contains a false premise (such as attributing one speaker's experience to the other), explicitly state that it was not mentioned or correct the false premise.",
  '5. Output strictly valid JSON: {"answer": "<your concise answer>"}.',
].join("\n");

/**
 * Run B Step 0 控制决策提示词（V2.2a：严格零规则清单，与生产 `DefaultStep0Router` 语义同构）。
 * 如实说明“时间最新性 vs. 原文保真度”双维度物理存储分工，由模型自主判断是否触发 `memory_recall`（严禁 Always-Recall）。
 */
export const RUN_B_ROUTER_SYSTEM_PROMPT = [
  "You are the Step 0 Memory Router for Chorus Bot V2.",
  "Physical storage architecture (two orthogonal dimensions):",
  "- `workingCanvas` and `Archived Chapters` are lossy compressed navigation views recording the latest evolving states and macro timeline (size metadata in `workingCanvasMeta`).",
  "- The immutable cold store (searchable via `memory_recall`, holding `coldStoreRecordCount` records) preserves lossless verbatim transcripts, complete event lists, exact timestamps, and speaker attribution.",
  "- Time dimension: if a latest evolving state conflicts with an earlier verbatim quote due to a state change, newer-timestamped evidence prevails.",
  "- Fidelity dimension: omission of an early detail from `workingCanvas` or `Archived Chapters` does NOT mean the event never happened. When verifying exact dates, proper nouns, speaker attribution, specific details, or complete cross-time lists, prioritize `action='RECALL'` to consult cold-store transcripts rather than asserting or answering hastily from lossy summaries alone.",
  "Autonomously judge whether the exact answer is already explicitly and reliably present in `workingCanvas` (`action='DIRECT'`), or whether you should query the cold store (`action='RECALL'`) with a focused search query to verify or retrieve the underlying record.",
  'Output strictly valid JSON: {"action": "DIRECT" | "RECALL", "query": "<search query if RECALL, else empty string>", "reason": "<short reason>"}.',
].join("\n");

/** Run B 第二跳显式回忆决策提示词（阅读首跳召回投影摘要后自主决定作答或二次追查）。 */
export const RUN_B_HOP2_SYSTEM_PROMPT = [
  "You are the Hop-2 Memory Controller for Chorus Bot V2.",
  "You are given the bounded `workingCanvas`, the user question, the Hop-1 query, and the compact Hop-1 recalled summary from the immutable cold store.",
  "Autonomously decide whether the gathered evidence is now sufficient to answer (`action='ANSWER'`), or whether one more cold-store search (`action='RECALL'`) with a distinct, refined query is worthwhile.",
  'Output strictly valid JSON: {"action": "ANSWER" | "RECALL", "query": "<refined query if RECALL, else empty string>", "reason": "<short reason>"}.',
].join("\n");

type StructuredSchemaArg = Parameters<LlmClient["generateStructured"]>[0]["schema"];

/** 零外部依赖的结构化校验器适配层（兼容 @chorus-bot/llm 的 parseStructuredOutputAsync 与 FakeLlmClient）。 */
export function createRuntimeJsonSchema<T>(
  validate: (raw: unknown) => T,
): StructuredSchemaArg & { readonly _output: T } {
  const safeParse = (raw: unknown): { success: true; data: T } | { success: false; error: Error } => {
    try {
      return { success: true, data: validate(raw) };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error : new Error(String(error)) };
    }
  };
  return {
    parse: (raw: unknown): T => validate(raw),
    parseAsync: async (raw: unknown): Promise<T> => validate(raw),
    safeParse,
    safeParseAsync: async (raw: unknown) => safeParse(raw),
  } as unknown as StructuredSchemaArg & { readonly _output: T };
}

function asObjectRecord(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Expected JSON object.");
  }
  return raw as Record<string, unknown>;
}

const QaAnswerSchema = createRuntimeJsonSchema<{ readonly answer: string }>((raw) => {
  const obj = asObjectRecord(raw);
  if (typeof obj["answer"] !== "string") {
    throw new Error("Expected string field 'answer'.");
  }
  return { answer: obj["answer"] };
});

const RunBHop1DecisionSchema = createRuntimeJsonSchema<{
  readonly action: "DIRECT" | "RECALL";
  readonly query: string;
  readonly reason: string;
}>((raw) => {
  const obj = asObjectRecord(raw);
  const action = obj["action"];
  if (action !== "DIRECT" && action !== "RECALL") {
    throw new Error("Expected action to be 'DIRECT' or 'RECALL'.");
  }
  return {
    action,
    query: typeof obj["query"] === "string" ? obj["query"] : "",
    reason: typeof obj["reason"] === "string" ? obj["reason"] : "",
  };
});

const RunBHop2DecisionSchema = createRuntimeJsonSchema<{
  readonly action: "ANSWER" | "RECALL";
  readonly query: string;
  readonly reason: string;
}>((raw) => {
  const obj = asObjectRecord(raw);
  const action = obj["action"];
  if (action !== "ANSWER" && action !== "RECALL") {
    throw new Error("Expected action to be 'ANSWER' or 'RECALL'.");
  }
  return {
    action,
    query: typeof obj["query"] === "string" ? obj["query"] : "",
    reason: typeof obj["reason"] === "string" ? obj["reason"] : "",
  };
});

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function formatRecalledNodesForContext(nodes: readonly RecalledMemoryNode[]): string {
  if (nodes.length === 0) {
    return "(No matching records found in cold store.)";
  }
  return nodes
    .map((node, idx) => {
      const meta = [
        `#${idx + 1}`,
        `node=${node.nodeId}`,
        ...(node.eventTime !== undefined ? [`event_time=${node.eventTime}`] : []),
        ...(node.contextBrief !== undefined ? [`brief=${node.contextBrief}`] : []),
      ].join(" | ");
      const annotationsText = node.annotations.length > 0
        ? `\nAnnotations:\n${node.annotations.map((a) => `  - [seq=${a.createdSeq}] ${a.note}`).join("\n")}`
        : "";
      return `[${meta}]\n${node.content}${annotationsText}`;
    })
    .join("\n\n---\n\n");
}

function collectDiaIdsFromNodes(nodes: readonly RecalledMemoryNode[]): readonly string[] {
  const ids = new Set<string>();
  for (const node of nodes) {
    for (const id of extractDiaIdsFromContextBrief(node.contextBrief, node.content)) {
      ids.add(id);
    }
  }
  return Object.freeze([...ids]);
}

async function withRetry<T>(fn: () => Promise<T>, maxAttempts = 2): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
      }
    }
  }
  throw lastError;
}

/** 固定并发池执行器，保持返回顺序与输入一致。 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<readonly R[]> {
  const limit = Math.max(1, Math.floor(concurrency));
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function next(): Promise<void> {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]!, idx);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => next());
  await Promise.all(workers);
  return results;
}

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
  const routerPromptSha256 = runId === "B"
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
                messages: [{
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
                }],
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
                messages: [{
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
                }],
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
  if (!existingRules.some((r) => r.source === "SYSTEM" && r.ruleText === RUN_B_SYSTEM_PRIORITY_RULE)) {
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
  const coldCountRow = options.db.prepare(
    "SELECT COUNT(*) AS cnt FROM memory_nodes WHERE session_id = ?",
  ).get(sessionId) as { cnt?: number } | undefined;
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
              messages: [{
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
              }],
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
          const hop1Query = hop1Decision.query.trim().length > 0 ? hop1Decision.query.trim() : qa.question;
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
                messages: [{
                  role: "user",
                  content: JSON.stringify({
                    participants: [sample.speakerA, sample.speakerB],
                    latestConversationDate: sample.finalSessionIsoDate,
                    question: qa.question,
                    workingCanvas: workingCanvasSnapshot ?? "",
                    hop1Query,
                    hop1ProjectedSummary: hop1Result.projectedFacts,
                  }),
                }],
              }),
            ),
          );

          if (
            hop2Decision.action === "RECALL"
            && hop2Decision.query.trim().length > 0
            && hop2Decision.query.trim().toLowerCase() !== hop1Query.toLowerCase()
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
              messages: [{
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
                    ? [
                        "",
                        "=== Projected Recall Summary ===",
                        projectedFacts.join("\n"),
                      ]
                    : []),
                  "",
                  `Question: ${qa.question}`,
                ].join("\n"),
              }],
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
        ...(genUsage.cachedPromptTokens > 0 ? { cachedPromptTokens: genUsage.cachedPromptTokens } : {}),
        completionTokens: genUsage.completionTokens,
        step0PromptTokens: step0Usage.promptTokens,
        ...(step0Usage.cachedPromptTokens > 0 ? { step0CachedPromptTokens: step0Usage.cachedPromptTokens } : {}),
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

async function executeRecallHop(input: {
  readonly executor: MemoryRecallExecutor;
  readonly projector: MemoryRecallProjector;
  readonly ledger: CostLedger;
  readonly actionId: string;
  readonly sessionId: string;
  readonly query: string;
  readonly topK: number;
  readonly hop: number;
}): Promise<{
  readonly nodes: readonly RecalledMemoryNode[];
  readonly projectedFacts: readonly string[];
  readonly trace: RecallTraceEntry;
}> {
  const controller = new AbortController();
  const tStart = performance.now();
  const update = await input.ledger.withStage("qa_recall_embed", () =>
    input.executor.runLocalHandler({
      actionId: input.actionId,
      toolName: "recall_memories",
      args: {
        query: input.query,
        sessionId: input.sessionId,
        topK: input.topK,
      },
      signal: controller.signal,
    }),
  );
  const latencyMs = Math.round((performance.now() - tStart) * 100) / 100;
  const payload = update.rawPayload?.["memoryRecall"] as MemoryRecallPayload | undefined;
  const nodes = payload?.nodes ?? [];
  const mode = payload?.mode ?? "literal_fallback";
  const projected = input.projector.projectToFacts(update);
  const recalledDiaIds = collectDiaIdsFromNodes(nodes);

  return {
    nodes,
    projectedFacts: projected.facts,
    trace: Object.freeze({
      hop: input.hop,
      query: input.query,
      mode,
      latencyMs,
      nodeIds: Object.freeze(nodes.map((n) => n.nodeId)),
      recalledDiaIds,
      recalledCount: nodes.length,
    }),
  };
}

function buildQaRunRecord(
  qa: LocomoQaItem,
  runId: BenchmarkRunId,
  modelAnswer: string,
  stats: {
    readonly latencyMs: number;
    readonly promptTokens: number;
    readonly cachedPromptTokens?: number;
    readonly completionTokens: number;
    readonly step0PromptTokens: number;
    readonly step0CachedPromptTokens?: number;
    readonly step0CompletionTokens: number;
    readonly recallEmbedTokens: number;
    readonly recallTriggered: boolean;
    readonly recallHops: number;
    readonly recallTotalLatencyMs: number;
    readonly literalFallbackCount: number;
    readonly recalledDiaIds: readonly string[];
    readonly recallTraces: readonly RecallTraceEntry[];
  },
): QaRunRecord {
  return Object.freeze({
    qaId: qa.qaId,
    sampleId: qa.sampleId,
    index: qa.index,
    runId,
    categoryId: qa.categoryId,
    category: qa.category,
    question: qa.question,
    ...(qa.answer !== undefined ? { referenceAnswer: qa.answer } : {}),
    ...(qa.adversarialAnswer !== undefined ? { adversarialAnswer: qa.adversarialAnswer } : {}),
    evidenceDiaIds: qa.evidence,
    modelAnswer,
    ...stats,
    recalledDiaIds: Object.freeze([...stats.recalledDiaIds]),
    recallTraces: Object.freeze([...stats.recallTraces]),
  });
}
