/**
 * OpenAI 兼容 provider 模块入口。
 *
 * 实现 chat completion、流式响应、工具调用、embedding 与 `openAICompatibleProvider`
 * 工厂。wire 消息/工具转换和响应解析位于 `./openai-compatible/wire.ts`，SSE 解码与
 * 流式读取支持位于 `./openai-compatible/stream.ts`。
 */
import { throwIfAborted } from "../abort.js";
import { l2Normalize } from "../embedding.js";
import { LlmContentSafetyError, LlmProviderError } from "../errors.js";
import { recordDroppedReasoning } from "../trace.js";
import type {
  EmbedRequest,
  EmbedResponse,
  LlmCompletionRequest,
  LlmCompletionResponse,
  LlmCompletionStreamEvent,
  LlmFinishReason,
  LlmProviderFactory,
  LlmUsage,
  ModelProfileConfiguration,
} from "../types.js";
import { BaseLlmClient } from "./base.js";
import { decodeSseData, InlineThinkTagSplitter, parseSseJson } from "./openai-compatible/stream.js";
import type { PendingToolCall } from "./openai-compatible/stream.js";
import {
  asObject,
  numberProperty,
  parseArguments,
  parseCompletion,
  parseContent,
  parseFinishReason,
  parseUsage,
  stringProperty,
  toOpenAIWireMessages,
  toOpenAIWireTools,
} from "./openai-compatible/wire.js";
import type { JsonObject } from "./openai-compatible/wire.js";

export {
  computeCacheHitRate,
  parseUsage,
  toOpenAIWireMessages,
  toOpenAIWireTools,
} from "./openai-compatible/wire.js";
export { decodeSseData, InlineThinkTagSplitter } from "./openai-compatible/stream.js";

export type OpenAICompatibleClientOptions = Omit<ModelProfileConfiguration, "provider"> & {
  readonly provider?: string;
};

export class OpenAICompatibleClient extends BaseLlmClient {
  protected readonly configuration: OpenAICompatibleClientOptions;
  private readonly fetchImplementation: typeof globalThis.fetch;

  public constructor(configuration: OpenAICompatibleClientOptions) {
    super();
    this.configuration = configuration;
    const fetchImplementation = configuration.fetch ?? globalThis.fetch;
    if (typeof fetchImplementation !== "function") {
      throw new LlmProviderError(
        "No fetch implementation is available for OpenAICompatibleClient.",
      );
    }
    this.fetchImplementation = fetchImplementation;
  }

  private requestPayload(request: LlmCompletionRequest, stream: boolean): JsonObject {
    const temperature = request.temperature ?? this.configuration.temperature;
    const maxOutputTokens = request.maxOutputTokens ?? this.configuration.maxOutputTokens;
    const disableReasoning = request.disableReasoning ?? this.configuration.disableReasoning;
    const maxTokensParameter = this.configuration.maxTokensParameter ?? "max_tokens";

    const wireMessages = toOpenAIWireMessages(request);
    const wireTools = toOpenAIWireTools(request.tools);

    return {
      ...this.configuration.providerOptions,
      model: this.configuration.model,
      messages: wireMessages,
      stream,
      ...(stream ? { stream_options: { include_usage: true } } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(maxOutputTokens !== undefined ? { [maxTokensParameter]: maxOutputTokens } : {}),
      ...(request.structuredOutput !== undefined
        ? { response_format: { type: "json_object" } }
        : {}),
      ...(wireTools.length > 0
        ? {
            tools: wireTools,
            tool_choice: "auto",
          }
        : {}),
      ...(disableReasoning === true ? { reasoning_effort: "none" } : {}),
    };
  }

  private async requestCompletion(
    request: LlmCompletionRequest,
    stream: boolean,
  ): Promise<Response> {
    throwIfAborted(request.signal);
    const baseUrl = (this.configuration.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    const sessionCacheKey = request.promptCacheKey ?? request.sessionId;
    const sessionAffinityId = request.sessionId ?? request.promptCacheKey;
    const cacheRoutingHeaders: Record<string, string> = {};
    if (sessionAffinityId !== undefined && sessionAffinityId.trim().length > 0) {
      // 对齐 Freehand 缓存亲和头：session_id（OpenAI/代理网关）+ x-session-id（OpenRouter 等兼容端点）。
      cacheRoutingHeaders["session_id"] = sessionAffinityId.trim();
      cacheRoutingHeaders["x-session-id"] = sessionAffinityId.trim();
    }
    if (sessionCacheKey !== undefined && sessionCacheKey.trim().length > 0) {
      cacheRoutingHeaders["prompt_cache_key"] = sessionCacheKey.trim();
    }

    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(stream ? { accept: "text/event-stream" } : {}),
      ...(this.configuration.apiKey !== undefined
        ? { authorization: `Bearer ${this.configuration.apiKey}` }
        : {}),
      ...cacheRoutingHeaders,
      ...this.configuration.headers,
    };

    const payload = this.requestPayload(request, stream);
    const bodyJson = JSON.stringify(payload);
    if (this.configuration.onRawRequestPayload !== undefined) {
      try {
        const sanitizedHeaders: Record<string, string> = {};
        for (const [key, value] of Object.entries(headers)) {
          const lower = key.toLowerCase();
          if (lower === "authorization" || lower === "x-api-key" || lower === "api-key") continue;
          sanitizedHeaders[lower] = value;
        }
        const effectiveDisableReasoning =
          request.disableReasoning ?? this.configuration.disableReasoning;
        this.configuration.onRawRequestPayload({
          profile: request.profile,
          provider: this.configuration.provider ?? "openai-compatible",
          model: this.configuration.model,
          stream,
          messages: Array.isArray(payload.messages) ? (payload.messages as JsonObject[]) : [],
          tools: Array.isArray(payload.tools) ? (payload.tools as JsonObject[]) : [],
          bodyJson,
          headers: sanitizedHeaders,
          ...(request.promptCacheKey !== undefined
            ? { promptCacheKey: request.promptCacheKey }
            : {}),
          ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
          ...(effectiveDisableReasoning !== undefined
            ? { disableReasoning: effectiveDisableReasoning }
            : {}),
          ...(typeof payload.tool_choice === "string" ? { toolChoice: payload.tool_choice } : {}),
        });
      } catch {
        // 只读观察钩子绝不阻断生产请求。
      }
    }

    // Node 全局 fetch（undici）默认通过内置连接池复用 Keep-Alive 连接；
    // 无需引入自定义 Agent，也不应设置 Connection: close。
    const response = await this.fetchImplementation(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: bodyJson,
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    });
    throwIfAborted(request.signal);
    if (!response.ok) {
      const responseBody = await response.text();
      throw new LlmProviderError(
        `OpenAI-compatible request failed with HTTP ${response.status} ${response.statusText}.`,
        { status: response.status, responseBody },
      );
    }
    return response;
  }

  /** 向配置级与请求级只读用量观察者透传真实 usage（含 cachedPromptTokens），回调异常不阻断主链路。 */
  private emitUsage(
    request: LlmCompletionRequest,
    stream: boolean,
    usage: LlmUsage | undefined,
  ): void {
    if (usage === undefined) {
      return;
    }
    if (request.onUsage !== undefined) {
      try {
        request.onUsage(usage);
      } catch {
        // 只读用量观察者绝不阻断生产响应。
      }
    }
    if (this.configuration.onUsage !== undefined) {
      try {
        this.configuration.onUsage({
          profile: request.profile,
          provider: this.configuration.provider ?? "openai-compatible",
          model: this.configuration.model,
          stream,
          usage,
        });
      } catch {
        // 只读用量观察者绝不阻断生产响应。
      }
    }
  }

  public async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const response = await this.requestCompletion(request, false);
    let payload: unknown;
    try {
      payload = (await response.json()) as unknown;
    } catch (cause) {
      throw new LlmProviderError("OpenAI-compatible response was not valid JSON.", { cause });
    }
    throwIfAborted(request.signal);
    const completion = parseCompletion(payload);
    this.emitUsage(request, false, completion.usage);
    return completion;
  }

  public async *streamCompletion(
    request: LlmCompletionRequest,
  ): AsyncGenerator<LlmCompletionStreamEvent> {
    const response = await this.requestCompletion(request, true);
    if (response.body === null) {
      throw new LlmProviderError("OpenAI-compatible streaming response had no body.");
    }

    let content = "";
    let accumulatedReasoning = "";
    let finishReason: LlmFinishReason | undefined;
    let usage: LlmUsage | undefined;
    const pendingToolCalls = new Map<number, PendingToolCall>();
    const suppressReasoning =
      (request.disableReasoning ?? this.configuration.disableReasoning) === true;
    const thinkSplitter = new InlineThinkTagSplitter();

    for await (const data of decodeSseData(response.body, request.signal)) {
      throwIfAborted(request.signal);
      if (data.trim() === "[DONE]") {
        break;
      }
      const payload = parseSseJson(data);
      usage = parseUsage(payload.usage) ?? usage;
      const choices = payload.choices;
      // 最后的 usage-only 事件没有 choices，应保留 usage 后继续等待 [DONE]。
      if (!Array.isArray(choices) || choices.length === 0) {
        continue;
      }
      const choice = asObject(choices[0]);
      if (choice === undefined) {
        throw new LlmProviderError("OpenAI-compatible stream contained an invalid choice.");
      }
      finishReason = parseFinishReason(choice.finish_reason) ?? finishReason;
      const delta = asObject(choice.delta) ?? {};
      // 兼容 DeepSeek/Volcengine 的 `delta.reasoning_content` 与 OpenRouter/vLLM/Ollama 的 `delta.reasoning`；
      // 若网关同时回填两个镜像字段，优先取 `reasoning_content` 避免重复吐出同一段思考。
      const reasoningContent = parseContent(delta.reasoning_content);
      const reasoning =
        reasoningContent.length > 0 ? reasoningContent : parseContent(delta.reasoning);
      if (reasoning.length > 0) {
        accumulatedReasoning += reasoning;
        if (suppressReasoning) {
          recordDroppedReasoning(reasoning);
        } else {
          yield { type: "thought", text: reasoning };
        }
      }
      const text = parseContent(delta.content);
      if (text.length > 0) {
        // 兼容正文内嵌 `<think>...</think>` 标签的推理模型，跨 chunk 边界实时分轨为 thought / text。
        for (const segment of thinkSplitter.push(text)) {
          if (segment.type === "thought") {
            accumulatedReasoning += segment.text;
            if (suppressReasoning) {
              recordDroppedReasoning(segment.text);
            } else {
              yield { type: "thought", text: segment.text };
            }
          } else {
            content += segment.text;
            yield { type: "text", text: segment.text };
          }
        }
      }

      const rawToolCalls = delta.tool_calls;
      if (Array.isArray(rawToolCalls)) {
        for (let position = 0; position < rawToolCalls.length; position += 1) {
          const rawCall = asObject(rawToolCalls[position]);
          if (rawCall === undefined) {
            continue;
          }
          const index = numberProperty(rawCall, "index") ?? position;
          const previous = pendingToolCalls.get(index) ?? { id: "", name: "", argumentsText: "" };
          const fn = asObject(rawCall.function);
          const idPart = stringProperty(rawCall, "id");
          const namePart = fn === undefined ? undefined : stringProperty(fn, "name");
          const argumentsPart = fn === undefined ? undefined : fn.arguments;

          /**
           * 流式工具调用不是多次完整调用，而是同一个调用的增量补丁。必须以 index
           * 聚合：id/name 可能只在首帧出现，arguments 则按任意字符边界拆分。
           * 在所有片段到达前绝不能 JSON.parse，否则正常的半段 JSON 也会被误判。
           */
          pendingToolCalls.set(index, {
            id: idPart !== undefined && idPart.length > 0 ? idPart : previous.id,
            name: previous.name + (namePart ?? ""),
            argumentsText:
              previous.argumentsText + (typeof argumentsPart === "string" ? argumentsPart : ""),
          });
        }
      }
    }

    // 冲刷流末尾可能暂存的半截 `<think` / `</think` 缓冲，确保普通字符（如末尾 `<`）绝不丢失。
    for (const segment of thinkSplitter.flush()) {
      if (segment.type === "thought") {
        accumulatedReasoning += segment.text;
        if (suppressReasoning) {
          recordDroppedReasoning(segment.text);
        } else {
          yield { type: "thought", text: segment.text };
        }
      } else {
        content += segment.text;
        yield { type: "text", text: segment.text };
      }
    }

    // 某些服务结束时不发送 [DONE]，正常 EOF 也可作为事件边界。
    if (finishReason === "content_filter") {
      // 上游内容审核中断：按是否已有正文首包严格区分 INPUT_BLOCKED / OUTPUT_BLOCKED。
      throw new LlmContentSafetyError("OpenAI-compatible stream interrupted by content_filter.", {
        phase: content.length > 0 ? "output" : "input",
        partialText: content,
      });
    }
    const toolCalls = [...pendingToolCalls.entries()]
      .sort(([left], [right]) => left - right)
      .map(([index, pending]) => {
        const id = pending.id || `tool_call_${index}`;
        if (pending.name.length === 0) {
          throw new LlmProviderError(`Streaming tool call "${id}" has no function name.`);
        }
        return { id, name: pending.name, arguments: parseArguments(pending.argumentsText, id) };
      });
    const completion: LlmCompletionResponse = {
      content,
      toolCalls,
      ...(accumulatedReasoning.length > 0 ? { reasoningContent: accumulatedReasoning } : {}),
      ...(finishReason !== undefined ? { finishReason } : {}),
      ...(usage !== undefined ? { usage } : {}),
    };
    this.emitUsage(request, true, completion.usage);
    for (const toolCall of toolCalls) {
      yield { type: "tool_call", toolCall };
    }
    yield { type: "done", response: completion };
  }

  /** 未配置 API Key 或模型名时返回 false，供记忆层平滑降级字面模式。 */
  public override isEmbeddingConfigured(): boolean {
    return (
      this.configuration.model.trim().length > 0 &&
      this.configuration.apiKey !== undefined &&
      this.configuration.apiKey.trim().length > 0
    );
  }

  /**
   * 调用标准 OpenAI `/embeddings` 接口并对输出执行 L2 归一化。
   * 支持自定义 baseUrl、apiKey、model、dimensions、timeoutMs 与 AbortSignal；
   * 绝不在 SQLite 事务中调用，网络/超时/HTTP 异常均以结构化错误上抛。
   */
  public override async embed(request: EmbedRequest): Promise<EmbedResponse> {
    throwIfAborted(request.signal);
    const inputs = typeof request.input === "string" ? [request.input] : [...request.input];
    const requestedDimensions = request.dimensions ?? this.configuration.dimensions;
    if (inputs.length === 0) {
      return {
        embeddings: [],
        model: this.configuration.model,
        dimensions: requestedDimensions ?? 0,
      };
    }

    const baseUrl = (this.configuration.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(this.configuration.apiKey !== undefined
        ? { authorization: `Bearer ${this.configuration.apiKey}` }
        : {}),
      ...this.configuration.headers,
    };
    const payloadBody: JsonObject = {
      ...this.configuration.providerOptions,
      model: this.configuration.model,
      input: inputs,
      ...(requestedDimensions !== undefined ? { dimensions: requestedDimensions } : {}),
    };

    const timeoutMs = request.timeoutMs ?? this.configuration.timeoutMs;
    const controller = new AbortController();
    const abortFromCaller = (): void => controller.abort(request.signal?.reason);
    if (request.signal?.aborted === true) {
      abortFromCaller();
    } else {
      request.signal?.addEventListener("abort", abortFromCaller, { once: true });
    }
    const timer =
      timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            controller.abort(
              new LlmProviderError(`Embedding request timed out after ${timeoutMs}ms.`),
            );
          }, timeoutMs)
        : undefined;

    try {
      const response = await this.fetchImplementation(`${baseUrl}/embeddings`, {
        method: "POST",
        headers,
        body: JSON.stringify(payloadBody),
        signal: controller.signal,
      });
      throwIfAborted(controller.signal);
      if (!response.ok) {
        const responseBody = await response.text();
        throw new LlmProviderError(
          `OpenAI-compatible embedding request failed with HTTP ${response.status} ${response.statusText}.`,
          { status: response.status, responseBody },
        );
      }

      let payload: unknown;
      try {
        payload = (await response.json()) as unknown;
      } catch (cause) {
        throw new LlmProviderError("OpenAI-compatible embedding response was not valid JSON.", {
          cause,
        });
      }
      throwIfAborted(controller.signal);
      return parseEmbeddingResponse(payload, inputs.length, this.configuration.model);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      request.signal?.removeEventListener("abort", abortFromCaller);
    }
  }
}

function parseEmbeddingResponse(
  payload: unknown,
  expectedCount: number,
  fallbackModel: string,
): EmbedResponse {
  const root = asObject(payload);
  const rawData = root?.data;
  if (!Array.isArray(rawData) || rawData.length !== expectedCount) {
    throw new LlmProviderError(
      `OpenAI-compatible embedding response data length mismatch: expected ${expectedCount}, got ${Array.isArray(rawData) ? rawData.length : "non-array"}.`,
      { responseBody: JSON.stringify(payload) },
    );
  }

  const indexed = rawData.map((entry, position) => {
    const object = asObject(entry);
    const rawEmbedding = object?.embedding;
    if (object === undefined || !Array.isArray(rawEmbedding) || rawEmbedding.length === 0) {
      throw new LlmProviderError(`Embedding entry at position ${position} is invalid.`);
    }
    const index = numberProperty(object, "index") ?? position;
    return { index, embedding: l2Normalize(rawEmbedding as readonly number[]) };
  });
  indexed.sort((left, right) => left.index - right.index);

  const embeddings = indexed.map((item) => item.embedding);
  const dimensions = embeddings[0]?.length ?? 0;
  for (let i = 1; i < embeddings.length; i += 1) {
    if ((embeddings[i]?.length ?? 0) !== dimensions) {
      throw new LlmProviderError(
        `Inconsistent embedding dimensions in batch: expected ${dimensions}, got ${embeddings[i]?.length ?? 0}.`,
      );
    }
  }

  const model = stringProperty(root as JsonObject, "model") ?? fallbackModel;
  const usage = parseUsage(root?.usage);
  return {
    embeddings,
    model,
    dimensions,
    ...(usage !== undefined ? { usage } : {}),
  };
}

export const openAICompatibleProvider: LlmProviderFactory = (configuration) =>
  new OpenAICompatibleClient(configuration);
