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
export const DEFAULT_RECALL_PROJECTOR_MAX_SUMMARY_TOKENS = 280;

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
        sessionId: {
          type: "string",
          description: "会话 ID；通常由宿主上下文自动补齐。",
        },
        topK: {
          type: "number",
          description: "返回条数上限（默认 5，最大 5）。",
        },
      },
      required: ["query"],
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
    const rawQuery = input.args["query"];
    const query = typeof rawQuery === "string" ? rawQuery.trim() : "";
    const rawSessionId = input.args["sessionId"];
    const sessionId =
      typeof rawSessionId === "string" && rawSessionId.trim().length > 0
        ? rawSessionId.trim()
        : (this.#resolveSessionId?.() ?? "");
    const rawTopK = input.args["topK"];
    const topK =
      typeof rawTopK === "number" && Number.isFinite(rawTopK)
        ? Math.max(1, Math.min(this.#maxTopK, Math.floor(rawTopK)))
        : DEFAULT_RECALL_TOP_K;

    if (query.length === 0 || sessionId.length === 0) {
      const emptyPayload: MemoryRecallPayload = {
        query,
        mode: "literal_fallback",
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

    const payload = await this.#coldStore.recall({
      sessionId,
      query,
      topK,
      signal: input.signal,
    });
    input.signal.throwIfAborted();
    this.#onRecalled?.(sessionId, payload);

    const summary =
      payload.nodes.length === 0
        ? `冷库未找到关于“${truncateText(query, 32)}”的历史细节。`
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

/**
 * 零依赖保守 token 估算（以 1/4 token 为单位）：
 * ASCII 码点计 1 单位（约 0.25 token），非 ASCII（中文等）计 4 单位（约 1 token）。
 * 与 `packages/capabilities` 中 `limitSummary` 的预算尺度保持一致。
 */
function estimateQuarterTokens(text: string): number {
  let total = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    total += cp <= 0x7f ? 1 : 4;
  }
  return total;
}

/** 按 1/4 token 预算从头部安全截断，不在代理对中间切开。 */
function truncateByQuarterTokens(text: string, maxQuarterTokens: number): string {
  const budget = Math.max(4, Math.floor(maxQuarterTokens));
  if (estimateQuarterTokens(text) <= budget) return text;
  // 预留 1 个中文宽度（4 单位）给省略号。
  let remaining = Math.max(1, budget - 4);
  let end = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    const cost = cp <= 0x7f ? 1 : 4;
    if (cost > remaining) break;
    remaining -= cost;
    end += ch.length;
  }
  return `${text.slice(0, end)}…`;
}

export interface MemoryRecallProjectorOptions {
  /** 最多投影的召回节点数（默认 5，与默认 topK 对齐）。 */
  readonly maxNodes?: number;
  /** 本次投影允许占用的总摘要 token 上限（默认 280）。 */
  readonly maxSummaryTokens?: number;
}

/**
 * 显式 `memory_recall` 结果投影器。
 *
 * 将 Top 5 召回节点（附带 `eventTime`、独立证据数与按 `createdSeq` 排序的全部自由备注）
 * 在 `maxSummaryTokens`（默认 280）有界预算内按排位顺序格式化为紧凑的 `verifiedFacts` 文本块：
 * 优先完整保留排位靠前的节点及其全部 `annotations`，超出总预算的靠后节点按序截断丢弃，
 * 避免 5 条召回撑爆下轮 Talker 的上下文预算。
 */
export class MemoryRecallProjector implements ResultProjector {
  readonly #maxNodes: number;
  readonly #maxSummaryTokens: number;

  public constructor(options: MemoryRecallProjectorOptions = {}) {
    this.#maxNodes = Math.max(1, Math.floor(options.maxNodes ?? DEFAULT_RECALL_TOP_K));
    this.#maxSummaryTokens = Math.max(
      1,
      Math.floor(options.maxSummaryTokens ?? DEFAULT_RECALL_PROJECTOR_MAX_SUMMARY_TOKENS),
    );
  }

  public projectToFacts(update: WorkerStepUpdate): {
    facts: readonly string[];
    passthroughSlots: Readonly<Record<string, string>>;
  } {
    const raw = update.rawPayload?.["memoryRecall"];
    const parsed = MemoryRecallPayloadSchema.safeParse(raw);
    if (!parsed.success) {
      return {
        facts: update.summary.trim().length > 0 ? [update.summary.trim()] : [],
        passthroughSlots: {},
      };
    }

    const payload = parsed.data;
    if (payload.nodes.length === 0) {
      return {
        facts: [`[冷库回忆] 未命中与“${truncateText(payload.query, 40)}”相关的历史细节。`],
        passthroughSlots: {},
      };
    }

    const facts: string[] = [];
    let remainingQuarterTokens = this.#maxSummaryTokens * 4;

    for (const node of payload.nodes.slice(0, this.#maxNodes)) {
      const metaParts = [
        `node=${node.nodeId}`,
        `证据=${node.evidenceCount}次`,
        ...(node.eventTime !== undefined ? [`时间=${node.eventTime}`] : []),
      ];
      const base = `[冷库回忆][${metaParts.join(" | ")}] ${node.content}`;
      const formatted =
        node.annotations.length === 0
          ? truncateText(base, 360)
          : truncateText(
              `${base}｜演进备注：${node.annotations
                .map((ann, idx) => `备注${idx + 1}(seq=${ann.createdSeq}): ${ann.note}`)
                .join("；")}`,
              480,
            );

      const cost = estimateQuarterTokens(formatted);
      if (cost <= remainingQuarterTokens) {
        facts.push(formatted);
        remainingQuarterTokens -= cost;
        continue;
      }

      if (facts.length === 0) {
        // 即使第 1 条单节点超出总预算，也要优先保留完整 annotations，再对主干正文做截断。
        if (node.annotations.length > 0) {
          const notesSuffix = `｜演进备注：${node.annotations
            .map((ann, idx) => `备注${idx + 1}(seq=${ann.createdSeq}): ${ann.note}`)
            .join("；")}`;
          const suffixCost = estimateQuarterTokens(notesSuffix);
          if (suffixCost + 32 <= remainingQuarterTokens) {
            const fittedBase = truncateByQuarterTokens(base, remainingQuarterTokens - suffixCost);
            facts.push(`${fittedBase}${notesSuffix}`);
          } else {
            facts.push(truncateByQuarterTokens(formatted, remainingQuarterTokens));
          }
        } else {
          facts.push(truncateByQuarterTokens(formatted, remainingQuarterTokens));
        }
      }
      // 剩余预算不足以完整容纳当前排位靠后节点时，停止追加以保证高位节点与备注完整性。
      break;
    }

    return {
      facts: Object.freeze(facts),
      passthroughSlots: {},
    };
  }

  public projectToSpark(_update: WorkerStepUpdate, _artifactUrl?: string): SparkItem | null {
    return null;
  }
}
