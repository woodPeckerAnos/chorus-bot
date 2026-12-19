import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { MemoryRecallPayload, RecalledMemoryNode } from "@chorus-bot/contracts";
import type { LlmClient } from "@chorus-bot/llm";
import type { MemoryRecallExecutor, MemoryRecallProjector } from "@chorus-bot/plugin-memory";
import type { CostLedger } from "../cost-ledger.js";
import { extractDiaIdsFromContextBrief } from "../ingestion-adapter.js";
import type { BenchmarkRunId, LocomoQaItem, QaRunRecord, RecallTraceEntry } from "../types.js";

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

export type StructuredSchemaArg = Parameters<LlmClient["generateStructured"]>[0]["schema"];

/** 零外部依赖的结构化校验器适配层（兼容 @chorus-bot/llm 的 parseStructuredOutputAsync 与 FakeLlmClient）。 */
export function createRuntimeJsonSchema<T>(
  validate: (raw: unknown) => T,
): StructuredSchemaArg & { readonly _output: T } {
  const safeParse = (
    raw: unknown,
  ): { success: true; data: T } | { success: false; error: Error } => {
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

export function asObjectRecord(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Expected JSON object.");
  }
  return raw as Record<string, unknown>;
}

export const QaAnswerSchema = createRuntimeJsonSchema<{ readonly answer: string }>((raw) => {
  const obj = asObjectRecord(raw);
  if (typeof obj["answer"] !== "string") {
    throw new Error("Expected string field 'answer'.");
  }
  return { answer: obj["answer"] };
});

export const RunBHop1DecisionSchema = createRuntimeJsonSchema<{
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

export const RunBHop2DecisionSchema = createRuntimeJsonSchema<{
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

export function formatRecalledNodesForContext(nodes: readonly RecalledMemoryNode[]): string {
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
      const annotationsText =
        node.annotations.length > 0
          ? `\nAnnotations:\n${node.annotations.map((a) => `  - [seq=${a.createdSeq}] ${a.note}`).join("\n")}`
          : "";
      return `[${meta}]\n${node.content}${annotationsText}`;
    })
    .join("\n\n---\n\n");
}

export function collectDiaIdsFromNodes(nodes: readonly RecalledMemoryNode[]): readonly string[] {
  const ids = new Set<string>();
  for (const node of nodes) {
    for (const id of extractDiaIdsFromContextBrief(node.contextBrief, node.content)) {
      ids.add(id);
    }
  }
  return Object.freeze([...ids]);
}

export async function withRetry<T>(fn: () => Promise<T>, maxAttempts = 2): Promise<T> {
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
export async function mapWithConcurrency<T, R>(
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

export async function executeRecallHop(input: {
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

export function buildQaRunRecord(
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
