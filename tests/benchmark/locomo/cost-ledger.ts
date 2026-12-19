/**
 * LoCoMo 成本账本模块入口。
 *
 * 导出 `CostLedger`、`CostTrackingLlmClient` 及费用估算函数，按阶段统计 token 与美元成本。
 * 模型价目表与 token/百分位辅助位于 `./cost-ledger/pricing.ts`，并发上下文与作用域记账
 * 位于 `./cost-ledger/scope.ts`。
 */
import { performance } from "node:perf_hooks";
import type {
  EmbedRequest,
  EmbedResponse,
  LlmClient,
  ModelProfile,
  StreamChatRequest,
  ToolPlanRequest,
  ToolPlanResponse,
} from "@chorus-bot/llm";
import { computePercentile, estimateTokensFromText } from "./cost-ledger/pricing.js";
import {
  type ActiveScopeFrame,
  type MutableScopedTotals,
  type ScopedStageTotals,
  type ScopedUsageSnapshot,
  type StageAccumulator,
  scopeStorage,
  stageStorage,
} from "./cost-ledger/scope.js";
import type { CostStage, StageCostSummary } from "./types.js";

export {
  calculateUsdCost,
  computePercentile,
  DEFAULT_PRICING_TABLE,
  estimateTokensFromText,
  loadPricingTable,
  lookupModelPricing,
} from "./cost-ledger/pricing.js";
export type { ScopedStageTotals, ScopedUsageSnapshot } from "./cost-ledger/scope.js";

/**
 * 全链路成本与延迟账单累加器。
 *
 * 主链路设计：
 * - 通过 `withStage(stage, fn)` 借助 `AsyncLocalStorage` 将深层嵌套在 `MemorySidecar` /
 *   `MemoryColdStore` 内部的 LLM 与 Embedding 请求准确归账到对应的实验环节；
 * - 支持挂载 `createFetchInterceptor()` 在不修改 `packages/llm` 生产代码的前提下，
 *   捕获真实 OpenAI-compatible 响应 JSON 中的精确 `usage` 与精确返回模型名。
 */
export class CostLedger {
  readonly #stages = new Map<CostStage, StageAccumulator>();
  readonly #observedModels = new Map<CostStage, string>();
  #observedEmbedModel: string | undefined;

  public async withStage<T>(stage: CostStage, fn: () => Promise<T>): Promise<T> {
    return await stageStorage.run({ stage }, fn);
  }

  /**
   * 在独立异步作用域内执行 `fn`，精确捕获该异步调用树内产生的所有模型与 Embedding 消耗。
   * 即使多道 QA 并发执行，各作用域之间完全隔离，保证单题累加之和与底层 `LlmClient` 真实 `usage` 严格 1:1 相等。
   */
  public async runInScope<T>(
    fn: () => Promise<T>,
  ): Promise<{ readonly result: T; readonly usage: ScopedUsageSnapshot }> {
    const parent = scopeStorage.getStore();
    const frame: ActiveScopeFrame = {
      ledger: this,
      stages: new Map<CostStage, MutableScopedTotals>(),
      ...(parent !== undefined ? { parent } : {}),
    };
    const result = await scopeStorage.run(frame, fn);
    const usage: ScopedUsageSnapshot = {
      get: (stage: CostStage): ScopedStageTotals => {
        const acc = frame.stages.get(stage);
        return {
          calls: acc?.calls ?? 0,
          promptTokens: acc?.promptTokens ?? 0,
          cachedPromptTokens: acc?.cachedPromptTokens ?? 0,
          completionTokens: acc?.completionTokens ?? 0,
          totalTokens: acc?.totalTokens ?? 0,
        };
      },
      summarize: (): readonly StageCostSummary[] => {
        const summaries: StageCostSummary[] = [];
        for (const [stage, acc] of frame.stages.entries()) {
          const totalLatencyMs = acc.latenciesMs.reduce((sum, v) => sum + v, 0);
          summaries.push(
            Object.freeze({
              stage,
              calls: acc.calls,
              promptTokens: acc.promptTokens,
              ...(acc.cachedPromptTokens > 0 ? { cachedPromptTokens: acc.cachedPromptTokens } : {}),
              completionTokens: acc.completionTokens,
              totalTokens: acc.totalTokens,
              exactUsageCalls: acc.exactUsageCalls,
              estimatedUsageCalls: acc.estimatedUsageCalls,
              latencyP50Ms: computePercentile(acc.latenciesMs, 50),
              latencyP95Ms: computePercentile(acc.latenciesMs, 95),
              totalLatencyMs: Math.round(totalLatencyMs * 100) / 100,
            }),
          );
        }
        return Object.freeze(summaries);
      },
    };
    return { result, usage };
  }

  public get currentStage(): CostStage | undefined {
    return stageStorage.getStore()?.stage;
  }

  public get observedEmbedModel(): string | undefined {
    return this.#observedEmbedModel;
  }

  public getObservedModel(stage: CostStage): string | undefined {
    return this.#observedModels.get(stage);
  }

  public recordEmbedModel(model: string): void {
    const trimmed = model.trim();
    if (trimmed.length > 0) {
      this.#observedEmbedModel = trimmed;
    }
  }

  public recordCall(input: {
    readonly stage: CostStage;
    readonly promptTokens: number;
    readonly cachedPromptTokens?: number;
    readonly completionTokens: number;
    readonly latencyMs: number;
    readonly exact: boolean;
    readonly model?: string;
  }): void {
    let acc = this.#stages.get(input.stage);
    if (acc === undefined) {
      acc = {
        calls: 0,
        promptTokens: 0,
        cachedPromptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        exactUsageCalls: 0,
        estimatedUsageCalls: 0,
        latenciesMs: [],
      };
      this.#stages.set(input.stage, acc);
    }
    const prompt = Math.max(0, Math.round(input.promptTokens));
    const cachedPrompt = Math.max(0, Math.round(input.cachedPromptTokens ?? 0));
    const completion = Math.max(0, Math.round(input.completionTokens));
    acc.calls += 1;
    acc.promptTokens += prompt;
    acc.cachedPromptTokens += cachedPrompt;
    acc.completionTokens += completion;
    acc.totalTokens += prompt + completion;
    if (input.exact) {
      acc.exactUsageCalls += 1;
    } else {
      acc.estimatedUsageCalls += 1;
    }
    acc.latenciesMs.push(Math.max(0, input.latencyMs));
    if (input.model !== undefined && input.model.trim().length > 0) {
      this.#observedModels.set(input.stage, input.model.trim());
    }

    // 同步写入当前异步调用链上的全部嵌套作用域帧（仅归属于同一 CostLedger 实例），保证并发单题记账零串读。
    let frame = scopeStorage.getStore();
    while (frame !== undefined) {
      if (frame.ledger === this) {
        let scoped = frame.stages.get(input.stage);
        if (scoped === undefined) {
          scoped = {
            calls: 0,
            promptTokens: 0,
            cachedPromptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            exactUsageCalls: 0,
            estimatedUsageCalls: 0,
            latenciesMs: [],
          };
          frame.stages.set(input.stage, scoped);
        }
        scoped.calls += 1;
        scoped.promptTokens += prompt;
        scoped.cachedPromptTokens += cachedPrompt;
        scoped.completionTokens += completion;
        scoped.totalTokens += prompt + completion;
        if (input.exact) {
          scoped.exactUsageCalls += 1;
        } else {
          scoped.estimatedUsageCalls += 1;
        }
        scoped.latenciesMs.push(Math.max(0, input.latencyMs));
      }
      frame = frame.parent;
    }
  }

  /**
   * 包装 `globalThis.fetch`：只读克隆非流式 JSON 响应，提取精确 `usage` 与 `model` 写入当前 ALS 上下文，
   * 绝不改变上游请求或响应语义。
   */
  public createFetchInterceptor(
    baseFetch: typeof globalThis.fetch = globalThis.fetch,
  ): typeof globalThis.fetch {
    const self = this;
    return async function interceptedFetch(
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ): Promise<Response> {
      const response = await baseFetch(input, init);
      const store = stageStorage.getStore();
      if (store === undefined || !response.ok) {
        return response;
      }
      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) {
        try {
          const cloned = response.clone();
          const body = (await cloned.json()) as Record<string, unknown>;
          const usage = body["usage"] as Record<string, unknown> | undefined;
          const model = typeof body["model"] === "string" ? body["model"] : undefined;
          if (
            model !== undefined &&
            (store.stage === "ingest_embed" || store.stage === "qa_recall_embed")
          ) {
            self.recordEmbedModel(model);
          }
          if (usage !== undefined && typeof usage === "object") {
            const promptTokens = Number(usage["prompt_tokens"] ?? 0);
            const completionTokens = Number(usage["completion_tokens"] ?? 0);
            const totalTokens = Number(usage["total_tokens"] ?? promptTokens + completionTokens);
            const details = usage["prompt_tokens_details"] as Record<string, unknown> | undefined;
            const rawCached = usage["prompt_cache_hit_tokens"] ?? details?.["cached_tokens"] ?? 0;
            const cachedPromptTokens = Number.isFinite(Number(rawCached))
              ? Math.max(0, Number(rawCached))
              : 0;
            if (Number.isFinite(promptTokens) && Number.isFinite(completionTokens)) {
              store.httpUsage = {
                promptTokens,
                cachedPromptTokens,
                completionTokens,
                totalTokens: Number.isFinite(totalTokens)
                  ? totalTokens
                  : promptTokens + completionTokens,
                ...(model !== undefined ? { model } : {}),
              };
            }
          }
        } catch {
          // 响应解析失败不影响主链路。
        }
      }
      return response;
    };
  }

  public summarize(): readonly StageCostSummary[] {
    const summaries: StageCostSummary[] = [];
    for (const [stage, acc] of this.#stages.entries()) {
      const totalLatencyMs = acc.latenciesMs.reduce((sum, v) => sum + v, 0);
      summaries.push(
        Object.freeze({
          stage,
          calls: acc.calls,
          promptTokens: acc.promptTokens,
          ...(acc.cachedPromptTokens > 0 ? { cachedPromptTokens: acc.cachedPromptTokens } : {}),
          completionTokens: acc.completionTokens,
          totalTokens: acc.totalTokens,
          exactUsageCalls: acc.exactUsageCalls,
          estimatedUsageCalls: acc.estimatedUsageCalls,
          latencyP50Ms: computePercentile(acc.latenciesMs, 50),
          latencyP95Ms: computePercentile(acc.latenciesMs, 95),
          totalLatencyMs: Math.round(totalLatencyMs * 100) / 100,
        }),
      );
    }
    return Object.freeze(summaries);
  }

  public getStageSummary(stage: CostStage): StageCostSummary {
    const found = this.summarize().find((item) => item.stage === stage);
    if (found !== undefined) return found;
    return Object.freeze({
      stage,
      calls: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      exactUsageCalls: 0,
      estimatedUsageCalls: 0,
      latencyP50Ms: 0,
      latencyP95Ms: 0,
      totalLatencyMs: 0,
    });
  }

  public snapshotStageTotals(stage: CostStage): {
    readonly calls: number;
    readonly promptTokens: number;
    readonly cachedPromptTokens: number;
    readonly completionTokens: number;
    readonly totalTokens: number;
  } {
    const acc = this.#stages.get(stage);
    return {
      calls: acc?.calls ?? 0,
      promptTokens: acc?.promptTokens ?? 0,
      cachedPromptTokens: acc?.cachedPromptTokens ?? 0,
      completionTokens: acc?.completionTokens ?? 0,
      totalTokens: acc?.totalTokens ?? 0,
    };
  }
}

function inferDefaultStage(profile: ModelProfile): CostStage {
  switch (profile) {
    case "memory_embed":
      return "qa_recall_embed";
    case "sidecar_extract":
      return "ingest_sidecar";
    case "step0_fast":
      return "qa_step0";
    default:
      return "qa_generate";
  }
}

/**
 * 带成本账单拦截的 `LlmClient` 代理装饰器。
 *
 * 透明兼容真实 `ModelRouter` 与测试 `FakeLlmClient`：
 * - 优先采纳真实 HTTP 响应或 `EmbedResponse.usage` 返回的精确 Token 数；
 * - 若底层客户端（如 FakeLlmClient 或流式未回传 usage）未返回 usage，则回退至保守字符估算。
 */
export class CostTrackingLlmClient implements LlmClient {
  readonly #inner: LlmClient;
  readonly #ledger: CostLedger;

  public constructor(inner: LlmClient, ledger: CostLedger) {
    this.#inner = inner;
    this.#ledger = ledger;
  }

  public get ledger(): CostLedger {
    return this.#ledger;
  }

  public isEmbeddingConfigured(): boolean {
    return this.#inner.isEmbeddingConfigured?.() ?? this.#inner.embed !== undefined;
  }

  public readonly generateStructured: LlmClient["generateStructured"] = async (request) => {
    const stage = this.#ledger.currentStage ?? inferDefaultStage(request.profile);
    const t0 = performance.now();
    // 每次调用建立独立子上下文，避免同阶段连续调用间串读上一次的 httpUsage。
    return await stageStorage.run({ stage }, async () => {
      const result = await this.#inner.generateStructured(request);
      const latencyMs = performance.now() - t0;
      const store = stageStorage.getStore();
      if (store?.httpUsage !== undefined) {
        this.#ledger.recordCall({
          stage,
          promptTokens: store.httpUsage.promptTokens,
          cachedPromptTokens: store.httpUsage.cachedPromptTokens,
          completionTokens: store.httpUsage.completionTokens,
          latencyMs,
          exact: true,
          ...(store.httpUsage.model !== undefined ? { model: store.httpUsage.model } : {}),
        });
      } else {
        const promptText = [request.systemPrompt, ...request.messages.map((m) => m.content)].join(
          "\n",
        );
        const completionText = JSON.stringify(result);
        this.#ledger.recordCall({
          stage,
          promptTokens: estimateTokensFromText(promptText),
          completionTokens: estimateTokensFromText(completionText),
          latencyMs,
          exact: false,
        });
      }
      return result;
    });
  };

  public async planToolCalls(request: ToolPlanRequest): Promise<ToolPlanResponse> {
    const stage = this.#ledger.currentStage ?? inferDefaultStage(request.profile);
    const t0 = performance.now();
    return await stageStorage.run({ stage }, async () => {
      const result = await this.#inner.planToolCalls(request);
      const latencyMs = performance.now() - t0;
      const store = stageStorage.getStore();
      if (store?.httpUsage !== undefined) {
        this.#ledger.recordCall({
          stage,
          promptTokens: store.httpUsage.promptTokens,
          cachedPromptTokens: store.httpUsage.cachedPromptTokens,
          completionTokens: store.httpUsage.completionTokens,
          latencyMs,
          exact: true,
          ...(store.httpUsage.model !== undefined ? { model: store.httpUsage.model } : {}),
        });
      } else {
        const promptText = [request.systemPrompt, ...request.messages.map((m) => m.content)].join(
          "\n",
        );
        this.#ledger.recordCall({
          stage,
          promptTokens: estimateTokensFromText(promptText),
          completionTokens: estimateTokensFromText(JSON.stringify(result)),
          latencyMs,
          exact: false,
        });
      }
      return result;
    });
  }

  public async *streamChat(request: StreamChatRequest): AsyncIterable<string> {
    const stage = this.#ledger.currentStage ?? inferDefaultStage(request.profile);
    const t0 = performance.now();
    let collected = "";
    let observedUsage:
      | {
          readonly inputTokens?: number;
          readonly outputTokens?: number;
          readonly cachedPromptTokens?: number;
        }
      | undefined;
    const forwardedRequest: StreamChatRequest = {
      ...request,
      onUsage: (usage) => {
        observedUsage = usage;
        request.onUsage?.(usage);
      },
    };
    for await (const chunk of this.#inner.streamChat(forwardedRequest)) {
      collected += chunk;
      yield chunk;
    }
    const latencyMs = performance.now() - t0;
    if (
      observedUsage !== undefined &&
      observedUsage.inputTokens !== undefined &&
      observedUsage.outputTokens !== undefined
    ) {
      this.#ledger.recordCall({
        stage,
        promptTokens: observedUsage.inputTokens,
        cachedPromptTokens: observedUsage.cachedPromptTokens ?? 0,
        completionTokens: observedUsage.outputTokens,
        latencyMs,
        exact: true,
      });
      return;
    }
    const promptText = [
      request.cacheableSystemPrefix,
      request.prioritySystemContext ?? "",
      request.dynamicSystemContext ?? "",
      ...request.messages.map((m) => m.content),
    ].join("\n");
    this.#ledger.recordCall({
      stage,
      promptTokens: estimateTokensFromText(promptText),
      completionTokens: estimateTokensFromText(collected),
      latencyMs,
      exact: false,
    });
  }

  public async embed(request: EmbedRequest): Promise<EmbedResponse> {
    if (this.#inner.embed === undefined) {
      throw new Error("Underlying LlmClient does not support embed().");
    }
    const stage = this.#ledger.currentStage ?? "qa_recall_embed";
    const t0 = performance.now();
    const response = await stageStorage.run({ stage }, async () => {
      return await this.#inner.embed!(request);
    });
    const latencyMs = performance.now() - t0;
    this.#ledger.recordEmbedModel(response.model);

    const exactTokens = response.usage?.inputTokens ?? response.usage?.totalTokens;
    if (exactTokens !== undefined && Number.isFinite(exactTokens)) {
      this.#ledger.recordCall({
        stage,
        promptTokens: exactTokens,
        completionTokens: 0,
        latencyMs,
        exact: true,
        model: response.model,
      });
    } else {
      const inputs = typeof request.input === "string" ? [request.input] : request.input;
      const estimated = inputs.reduce((sum, text) => sum + estimateTokensFromText(text), 0);
      this.#ledger.recordCall({
        stage,
        promptTokens: estimated,
        completionTokens: 0,
        latencyMs,
        exact: false,
        model: response.model,
      });
    }
    return response;
  }
}
