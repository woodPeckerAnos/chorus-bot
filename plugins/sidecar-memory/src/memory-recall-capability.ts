import {
  MemoryRecallPayloadSchema,
  type CapabilityExecutor,
  type CapabilityManifestItem,
  type MemoryRecallPayload,
  type ResultProjector,
  type SparkItem,
  type ToolJsonSchema,
  type WorkerStepUpdate,
} from "@chorus-bot/contracts";
import { DEFAULT_RECALL_TOP_K, type MemoryColdStore } from "./memory-cold-store.js";
import { truncateText } from "./text.js";

export const MEMORY_RECALL_CAP_ID = "memory_recall";
export const MEMORY_RECALL_HANDLER_KEY = "memory_recall";
export const MEMORY_RECALL_TOOL_NAME = "recall_memories";
/** @deprecated 总 token 预算已删除；仅为兼容既有公共导出保留。 */
export const DEFAULT_RECALL_PROJECTOR_MAX_SUMMARY_TOKENS = 280;

const MEMORY_RECALL_FACT_MAX_CODE_POINTS = 2_000;
const MEMORY_RECALL_FACT_TRUNCATION_SUFFIX = "\n…[超出单节点2000 Unicode码点上限，已截断]";

export const MEMORY_RECALL_TOOLS: readonly ToolJsonSchema[] = Object.freeze([
  {
    name: MEMORY_RECALL_TOOL_NAME,
    description: "从不可变长期记忆冷库中显式检索历史细节与演进备注（只读，不修改记忆权重）。",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "需要回忆的主题、实体、约束或问题关键词。",
        },
        queries: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "同一 worker wave 中并行执行的多个回忆查询；返回按 nodeId 去重的合并结果。",
        },
        sessionId: {
          type: "string",
          description: "会话 ID；通常由宿主上下文自动补齐。",
        },
        topK: {
          type: "number",
          description: "返回条数上限（默认 5，最大 5）。",
        },
      },
      anyOf: [{ required: ["query"] }, { required: ["queries"] }],
    },
  },
]);

export interface MemoryRecallExecutorOptions {
  readonly coldStore: MemoryColdStore;
  /** 当工具入参未显式提供 sessionId 时使用的默认会话解析器。 */
  readonly resolveSessionId?: () => string | undefined;
  /** 每次显式回忆完成后通知 MemorySidecar，供同轮漏检审计去重与整理上下文复用。 */
  readonly onRecalled?: (sessionId: string, payload: MemoryRecallPayload) => void;
  /** 允许工具入参请求的最大 topK 上限（默认 5，最高 20，与 MemoryColdStore.recall 对齐）。 */
  readonly maxTopK?: number;
}

/**
 * 显式 `memory_recall` 能力执行器。
 *
 * 直接实现 `CapabilityExecutor`（亦可作为 `local_ts` handler 注册到 `LocalTsExecutor`），
 * 透传 `AbortSignal` 至在线 Embedding 请求，超时或断网时由 `MemoryColdStore` 自动降级字面检索。
 */
export class MemoryRecallExecutor implements CapabilityExecutor {
  readonly #coldStore: MemoryColdStore;
  readonly #resolveSessionId: (() => string | undefined) | undefined;
  readonly #onRecalled: ((sessionId: string, payload: MemoryRecallPayload) => void) | undefined;
  readonly #maxTopK: number;

  public constructor(options: MemoryRecallExecutorOptions) {
    this.#coldStore = options.coldStore;
    this.#resolveSessionId = options.resolveSessionId;
    this.#onRecalled = options.onRecalled;
    this.#maxTopK = Math.max(1, Math.min(20, Math.floor(options.maxTopK ?? DEFAULT_RECALL_TOP_K)));
  }

  public async listToolSchemas(
    _spec: CapabilityManifestItem,
    signal?: AbortSignal,
  ): Promise<readonly ToolJsonSchema[]> {
    signal?.throwIfAborted();
    return MEMORY_RECALL_TOOLS;
  }

  public async execute(input: {
    readonly actionId: string;
    readonly spec: CapabilityManifestItem;
    readonly toolName: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly signal: AbortSignal;
    readonly onStepClue?: (update: WorkerStepUpdate) => Promise<void>;
  }): Promise<WorkerStepUpdate> {
    return await this.runLocalHandler({
      actionId: input.actionId,
      capId: input.spec.capId,
      toolName: input.toolName,
      args: input.args,
      signal: input.signal,
    });
  }

  /** 供 `LocalTsExecutor.register("memory_recall", ...)` 直接复用的窄处理器。 */
  public async runLocalHandler(input: {
    readonly actionId: string;
    readonly capId?: string;
    readonly toolName: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly signal: AbortSignal;
  }): Promise<WorkerStepUpdate> {
    input.signal.throwIfAborted();
    const capId = input.capId ?? MEMORY_RECALL_CAP_ID;
    const rawQuery = input.args.query;
    const legacyQuery = typeof rawQuery === "string" ? rawQuery.trim() : "";
    const rawQueries = input.args.queries;
    const isWave = Array.isArray(rawQueries);
    const queries = isWave
      ? rawQueries
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      : legacyQuery.length > 0
        ? [legacyQuery]
        : [];
    if (isWave && queries.length === 0 && legacyQuery.length > 0) {
      queries.push(legacyQuery);
    }
    const query = queries[0] ?? legacyQuery;
    const rawSessionId = input.args.sessionId;
    const sessionId =
      typeof rawSessionId === "string" && rawSessionId.trim().length > 0
        ? rawSessionId.trim()
        : (this.#resolveSessionId?.() ?? "");
    const rawTopK = input.args.topK;
    const topK =
      typeof rawTopK === "number" && Number.isFinite(rawTopK)
        ? Math.max(1, Math.min(this.#maxTopK, Math.floor(rawTopK)))
        : DEFAULT_RECALL_TOP_K;

    if (queries.length === 0 || sessionId.length === 0) {
      const emptyPayload: MemoryRecallPayload = {
        query,
        mode: "literal_fallback",
        ...(isWave ? { queries, hits: [] } : {}),
        nodes: [],
      };
      return {
        actionId: input.actionId,
        capId,
        status: "DONE",
        summary: "冷库未检索到与当前查询匹配的历史记录。",
        rawPayload: { memoryRecall: emptyPayload },
      };
    }

    const perQueryPayloads = await Promise.all(
      queries.map((waveQuery) =>
        this.#coldStore.recall({
          sessionId,
          query: waveQuery,
          topK,
          signal: input.signal,
        }),
      ),
    );
    input.signal.throwIfAborted();
    for (const perQueryPayload of perQueryPayloads) {
      this.#onRecalled?.(sessionId, perQueryPayload);
    }

    const nodesById = new Map<string, MemoryRecallPayload["nodes"][number]>();
    for (const perQueryPayload of perQueryPayloads) {
      for (const node of perQueryPayload.nodes) {
        if (!nodesById.has(node.nodeId)) nodesById.set(node.nodeId, node);
      }
    }
    const mergedNodes = Object.freeze([...nodesById.values()]);
    const payload: MemoryRecallPayload = isWave
      ? {
          query,
          queries,
          // 任一查询成功走在线通道即保留 online 总览；逐查询降级详见 hits。
          mode: perQueryPayloads.some((item) => item.mode === "hybrid_online")
            ? "hybrid_online"
            : "literal_fallback",
          hits: perQueryPayloads.map((item) => ({
            query: item.query,
            mode: item.mode,
            nodeIds: item.nodes.map((node) => node.nodeId),
          })),
          nodes: mergedNodes,
        }
      : (perQueryPayloads[0] ?? {
          query,
          mode: "literal_fallback",
          nodes: [],
        });

    const summary =
      payload.nodes.length === 0
        ? `冷库未找到关于“${truncateText(isWave ? queries.join("、") : query, 32)}”的历史细节。`
        : isWave
          ? `冷库回忆经 ${queries.length} 个查询命中 ${payload.nodes.length} 条去重记录：${payload.nodes.map((node) => truncateText(node.content, 48)).join("；")}`
          : `冷库回忆命中 ${payload.nodes.length} 条记录（${payload.mode}）：${payload.nodes.map((node) => truncateText(node.content, 48)).join("；")}`;

    return {
      actionId: input.actionId,
      capId,
      status: "DONE",
      summary,
      rawPayload: { memoryRecall: payload },
    };
  }
}

/** 仅应用单节点 2000 Unicode 码点安全阀，不折叠正文空白，也不在代理对中间切开。 */
function capFactCodePoints(text: string): string {
  const codePoints = Array.from(text);
  if (codePoints.length <= MEMORY_RECALL_FACT_MAX_CODE_POINTS) return text;
  const suffixLength = Array.from(MEMORY_RECALL_FACT_TRUNCATION_SUFFIX).length;
  return `${codePoints.slice(0, MEMORY_RECALL_FACT_MAX_CODE_POINTS - suffixLength).join("")}${MEMORY_RECALL_FACT_TRUNCATION_SUFFIX}`;
}

export interface MemoryRecallProjectorOptions {
  /** @deprecated 每个合并节点都会投影；仅为兼容既有调用保留。 */
  readonly maxNodes?: number;
  /** @deprecated 总 token 预算已删除；仅为兼容既有调用保留。 */
  readonly maxSummaryTokens?: number;
}

/**
 * 显式 `memory_recall` 结果投影器。
 *
 * 每个合并召回节点产出一条完整事实，保留正文、原始证据、全部自由备注及各自时间戳。
 * 仅对单个节点应用 2000 Unicode 码点安全阀，不设置跨节点总预算。
 */
export class MemoryRecallProjector implements ResultProjector {
  public constructor(options: MemoryRecallProjectorOptions = {}) {
    // 保留旧调用签名；预算与节点数选项均不再影响事实投影。
    void options;
  }

  public projectToFacts(update: WorkerStepUpdate): {
    facts: readonly string[];
    passthroughSlots: Readonly<Record<string, string>>;
  } {
    const raw = update.rawPayload?.memoryRecall;
    const parsed = MemoryRecallPayloadSchema.safeParse(raw);
    if (!parsed.success) {
      throw new TypeError("Invalid memoryRecall raw payload.", { cause: parsed.error });
    }

    const payload = parsed.data;
    if (payload.nodes.length === 0) {
      return {
        facts: [],
        passthroughSlots: {},
      };
    }

    const facts = payload.nodes.map((node) => {
      const metaParts = [
        `factId=memory:${node.nodeId}`,
        `node=${node.nodeId}`,
        `createdAt=${node.createdAt}`,
        `createdSeq=${node.createdSeq}`,
        `证据=${node.evidenceCount}次`,
        `score=${node.score}`,
        ...(node.eventTime !== undefined ? [`时间=${node.eventTime}`] : []),
        ...(node.rawCosine !== undefined ? [`rawCosine=${node.rawCosine}`] : []),
      ];
      const sections = [
        `[冷库回忆][${metaParts.join(" | ")}] ${node.content}`,
        `证据原文：${node.evidenceQuote}`,
        ...(node.contextBrief !== undefined ? [`上下文：${node.contextBrief}`] : []),
        ...node.annotations.map(
          (ann, idx) =>
            `演进备注${idx + 1}[annotationId=${ann.annotationId} | sourceTurnId=${ann.sourceTurnId} | createdSeq=${ann.createdSeq} | createdAt=${ann.createdAt}] ${ann.note}`,
        ),
      ];
      return capFactCodePoints(sections.join("\n"));
    });

    return {
      facts: Object.freeze(facts),
      passthroughSlots: {},
    };
  }

  public projectToSpark(_update: WorkerStepUpdate, _artifactUrl?: string): SparkItem | null {
    return null;
  }
}
