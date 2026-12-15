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
import type { MemoryColdStore } from "./memory-cold-store.js";
import { truncateText } from "./text.js";

export const MEMORY_RECALL_CAP_ID = "memory_recall";
export const MEMORY_RECALL_HANDLER_KEY = "memory_recall";
export const MEMORY_RECALL_TOOL_NAME = "recall_memories";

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
          description: "返回条数上限（默认 3，最大 5）。",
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

  public constructor(options: MemoryRecallExecutorOptions) {
    this.#coldStore = options.coldStore;
    this.#resolveSessionId = options.resolveSessionId;
    this.#onRecalled = options.onRecalled;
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
    const sessionId = typeof rawSessionId === "string" && rawSessionId.trim().length > 0
      ? rawSessionId.trim()
      : (this.#resolveSessionId?.() ?? "");
    const rawTopK = input.args["topK"];
    const topK = typeof rawTopK === "number" && Number.isFinite(rawTopK)
      ? Math.max(1, Math.min(5, Math.floor(rawTopK)))
      : 3;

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

    const summary = payload.nodes.length === 0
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
 * 显式 `memory_recall` 结果投影器。
 *
 * 将 Top 3 召回节点（附带 `eventTime`、独立证据数与按 `createdSeq` 排序的全部自由备注）
 * 格式化为紧凑的 `verifiedFacts` 文本块注入本轮 `MindState`。
 */
export class MemoryRecallProjector implements ResultProjector {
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

    const facts = payload.nodes.slice(0, 3).map((node) => {
      const metaParts = [
        `node=${node.nodeId}`,
        `证据=${node.evidenceCount}次`,
        ...(node.eventTime !== undefined ? [`时间=${node.eventTime}`] : []),
      ];
      const base = `[冷库回忆][${metaParts.join(" | ")}] ${node.content}`;
      if (node.annotations.length === 0) {
        return truncateText(base, 360);
      }
      const notes = node.annotations
        .map((ann, idx) => `备注${idx + 1}(seq=${ann.createdSeq}): ${ann.note}`)
        .join("；");
      return truncateText(`${base}｜演进备注：${notes}`, 480);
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
