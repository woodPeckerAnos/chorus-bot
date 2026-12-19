import { throwIfAborted } from "../abort.js";
import { l2Normalize } from "../embedding.js";
import { LlmProviderError } from "../errors.js";
import { markLlmFirstRawSse, recordDroppedReasoning } from "../trace.js";
import type {
  EmbedRequest,
  EmbedResponse,
  LlmCompletionRequest,
  LlmCompletionResponse,
  LlmCompletionStreamEvent,
  LlmFinishReason,
  LlmMessage,
  LlmProviderFactory,
  LlmProviderMetadata,
  LlmToolCall,
  LlmToolDefinition,
  LlmUsage,
  ModelProfileConfiguration,
} from "../types.js";
import { BaseLlmClient } from "./base.js";

export type OpenAICompatibleClientOptions = Omit<ModelProfileConfiguration, "provider"> & {
  readonly provider?: string;
};

type JsonObject = Record<string, unknown>;

interface PendingToolCall {
  id: string;
  name: string;
  argumentsText: string;
}

function asObject(value: unknown): JsonObject | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function stringProperty(value: JsonObject, key: string): string | undefined {
  const property = value[key];
  return typeof property === "string" ? property : undefined;
}

function numberProperty(value: JsonObject, key: string): number | undefined {
  const property = value[key];
  return typeof property === "number" && Number.isFinite(property) ? property : undefined;
}

function parseContent(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  // 部分兼容服务把 content 返回为 [{type:"text",text:"..."}]，统一折叠为文本。
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        const object = asObject(part);
        return object === undefined ? "" : (stringProperty(object, "text") ?? "");
      })
      .join("");
  }
  return "";
}

function parseArguments(value: unknown, callId: string): Readonly<Record<string, unknown>> {
  if (value === undefined || value === null || value === "") {
    return {};
  }
  const object = asObject(value);
  if (object !== undefined) {
    return object;
  }
  if (typeof value !== "string") {
    throw new LlmProviderError(`Tool call \"${callId}\" arguments must be a JSON object.`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch (cause) {
    throw new LlmProviderError(`Tool call \"${callId}\" returned malformed JSON arguments.`, { cause });
  }
  const parsedObject = asObject(parsed);
  if (parsedObject === undefined) {
    throw new LlmProviderError(`Tool call \"${callId}\" arguments must decode to a JSON object.`);
  }
  return parsedObject;
}

function parseToolCalls(value: unknown): LlmToolCall[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new LlmProviderError("OpenAI-compatible tool_calls must be an array.");
  }

  return value.map((entry, index) => {
    const object = asObject(entry);
    const fn = object === undefined ? undefined : asObject(object.function);
    if (object === undefined || fn === undefined) {
      throw new LlmProviderError(`Tool call at index ${index} has no function payload.`);
    }
    const id = stringProperty(object, "id") ?? `tool_call_${index}`;
    const name = stringProperty(fn, "name");
    if (name === undefined || name.length === 0) {
      throw new LlmProviderError(`Tool call \"${id}\" has no function name.`);
    }
    return { id, name, arguments: parseArguments(fn.arguments, id) };
  });
}

function parseFinishReason(value: unknown): LlmFinishReason | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (value === "stop" || value === "length" || value === "tool_calls" || value === "content_filter") {
    const finishReason: LlmFinishReason = value;
    return finishReason;
  }
  return "unknown";
}

/**
 * 计算真实 Prompt Prefix-Cache 命中率（`cachedPromptTokens / inputTokens`）。
 * 当缺少有效 `inputTokens`（<= 0）或 `cachedPromptTokens` 时返回 `undefined`。
 */
export function computeCacheHitRate(usage: LlmUsage | undefined): number | undefined {
  if (
    usage === undefined
    || usage.inputTokens === undefined
    || usage.cachedPromptTokens === undefined
    || !Number.isFinite(usage.inputTokens)
    || !Number.isFinite(usage.cachedPromptTokens)
    || usage.inputTokens <= 0
  ) {
    return undefined;
  }
  return Math.max(0, Math.min(1, usage.cachedPromptTokens / usage.inputTokens));
}

/**
 * 解析 OpenAI-Compatible 上游返回的 usage 对象，兼容两类主流 Prefix-Cache 字段：
 * - DeepSeek 风格：`usage.prompt_cache_hit_tokens`
 * - OpenAI 风格：`usage.prompt_tokens_details?.cached_tokens`
 */
export function parseUsage(value: unknown): LlmUsage | undefined {
  const object = asObject(value);
  if (object === undefined) {
    return undefined;
  }
  const inputTokens = numberProperty(object, "prompt_tokens");
  const outputTokens = numberProperty(object, "completion_tokens");
  const totalTokens = numberProperty(object, "total_tokens");

  // 优先解析 DeepSeek 顶层字段，其次回退 OpenAI 嵌套 prompt_tokens_details.cached_tokens。
  const deepseekCached = numberProperty(object, "prompt_cache_hit_tokens");
  const promptDetails = asObject(object.prompt_tokens_details);
  const openAICached = promptDetails === undefined
    ? undefined
    : numberProperty(promptDetails, "cached_tokens");
  const cachedPromptTokens = deepseekCached ?? openAICached;

  if (
    inputTokens === undefined
    && outputTokens === undefined
    && totalTokens === undefined
    && cachedPromptTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cachedPromptTokens !== undefined ? { cachedPromptTokens } : {}),
  };
}

function toWireMessage(message: LlmMessage): JsonObject {
  return {
    role: message.role,
    content: message.content,
    ...(message.toolCallId !== undefined ? { tool_call_id: message.toolCallId } : {}),
  };
}

function toSystemMessage(content: string, metadata?: LlmProviderMetadata): JsonObject {
  // metadata 在前，role/content 在后，扩展点不能意外覆盖协议必需字段。
  return { ...metadata, role: "system", content };
}

export function toOpenAIWireMessages(request: LlmCompletionRequest): JsonObject[] {
  const messages: JsonObject[] = [];
  // 1. 静态 persona 前缀（永久固定，保护 KV Cache 首段）
  if (request.cacheableSystemPrefix !== undefined) {
    messages.push(toSystemMessage(request.cacheableSystemPrefix, request.cacheableSystemPrefixMetadata));
  }
  // 2. 低频 Priority 硬规则（紧随静态前缀，位于 recentTurns 之前）
  if (request.prioritySystemContext !== undefined) {
    messages.push(toSystemMessage(request.prioritySystemContext));
  }
  if (request.dynamicSystemContext !== undefined && request.dynamicContextAtTail !== true) {
    messages.push(toSystemMessage(request.dynamicSystemContext, request.dynamicSystemContextMetadata));
  }
  if (request.systemPrompt !== undefined) {
    messages.push(toSystemMessage(request.systemPrompt));
  }
  // 3. 对话历史与本轮输入
  messages.push(...request.messages.map(toWireMessage));
  // 4. 动态尾部（workingCanvas + pragmaticTelemetry + StanceFrame + verifiedFacts）
  if (request.dynamicSystemContext !== undefined && request.dynamicContextAtTail === true) {
    messages.push(toSystemMessage(request.dynamicSystemContext, request.dynamicSystemContextMetadata));
  }
  return messages;
}

export function toOpenAIWireTools(tools?: readonly LlmToolDefinition[]): JsonObject[] {
  if (tools === undefined || tools.length === 0) {
    return [];
  }
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  }));
}

function firstChoice(payload: unknown): JsonObject {
  const root = asObject(payload);
  const choices = root?.choices;
  const choice = Array.isArray(choices) ? asObject(choices[0]) : undefined;
  if (choice === undefined) {
    throw new LlmProviderError("OpenAI-compatible response did not contain choices[0].", {
      responseBody: JSON.stringify(payload),
    });
  }
  return choice;
}

function parseCompletion(payload: unknown): LlmCompletionResponse {
  const root = asObject(payload);
  const choice = firstChoice(payload);
  const message = asObject(choice.message);
  if (message === undefined) {
    throw new LlmProviderError("OpenAI-compatible choices[0].message is missing.");
  }
  const finishReason = parseFinishReason(choice.finish_reason);
  const usage = parseUsage(root?.usage);
  return {
    content: parseContent(message.content),
    toolCalls: parseToolCalls(message.tool_calls),
    ...(finishReason !== undefined ? { finishReason } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}

type StreamReadResult =
  | { readonly done: false; readonly value: Uint8Array }
  | { readonly done: true; readonly value?: Uint8Array | undefined };

/** 在有 AbortSignal 时也取消 reader，避免自定义 fetch 的挂起 read 让流永远无法退出。 */
async function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal | undefined,
): Promise<StreamReadResult> {
  throwIfAborted(signal);
  if (signal === undefined) {
    return await reader.read();
  }

  return await new Promise<StreamReadResult>((resolve, reject) => {
    const cleanup = (): void => signal.removeEventListener("abort", onAbort);
    const onAbort = (): void => {
      cleanup();
      void reader.cancel(signal.reason).catch(() => undefined);
      try {
        throwIfAborted(signal);
        reject(new DOMException("The operation was aborted.", "AbortError"));
      } catch (error) {
        reject(error);
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (result) => {
        cleanup();
        resolve(result);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * 增量 SSE 解码器。网络 chunk 与 SSE 事件没有一一对应关系：一个事件可能跨多个
 * chunk，一个 chunk 也可能包含多个事件。因此先按换行拆行，再以空行作为事件边界；
 * 同一事件的多条 data: 按 SSE 规范用换行连接。CRLF、注释行和 EOF 尾事件也要处理。
 */
export async function* decodeSseData(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];
  const readyEvents: string[] = [];

  const consumeLine = (rawLine: string): void => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      if (dataLines.length > 0) {
        readyEvents.push(dataLines.join("\n"));
        dataLines = [];
      }
      return;
    }
    if (line.startsWith(":")) {
      return;
    }
    if (line === "data" || line.startsWith("data:")) {
      dataLines.push(line === "data" ? "" : line.slice(5).replace(/^ /, ""));
    }
  };

  try {
    while (true) {
      const result = await readChunk(reader, signal);
      throwIfAborted(signal);
      if (result.done) {
        buffer += decoder.decode();
        if (buffer.length > 0) {
          consumeLine(buffer);
          buffer = "";
        }
        consumeLine("");
        while (readyEvents.length > 0) {
          markLlmFirstRawSse();
          yield readyEvents.shift() as string;
        }
        return;
      }

      buffer += decoder.decode(result.value, { stream: true });
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        consumeLine(buffer.slice(0, newlineIndex));
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");
      }
      while (readyEvents.length > 0) {
        markLlmFirstRawSse();
        yield readyEvents.shift() as string;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function parseSseJson(data: string): JsonObject {
  try {
    const parsed = asObject(JSON.parse(data) as unknown);
    if (parsed === undefined) {
      throw new Error("SSE data is not an object");
    }
    return parsed;
  } catch (cause) {
    throw new LlmProviderError("OpenAI-compatible stream contained malformed JSON.", {
      cause,
      responseBody: data,
    });
  }
}

export class OpenAICompatibleClient extends BaseLlmClient {
  protected readonly configuration: OpenAICompatibleClientOptions;
  private readonly fetchImplementation: typeof globalThis.fetch;

  public constructor(configuration: OpenAICompatibleClientOptions) {
    super();
    this.configuration = configuration;
    const fetchImplementation = configuration.fetch ?? globalThis.fetch;
    if (typeof fetchImplementation !== "function") {
      throw new LlmProviderError("No fetch implementation is available for OpenAICompatibleClient.");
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
      ...(request.structuredOutput !== undefined ? { response_format: { type: "json_object" } } : {}),
      ...(wireTools.length > 0
        ? {
            tools: wireTools,
            tool_choice: "auto",
          }
        : {}),
      ...(disableReasoning === true ? { reasoning_effort: "none" } : {}),
    };
  }

  private async requestCompletion(request: LlmCompletionRequest, stream: boolean): Promise<Response> {
    throwIfAborted(request.signal);
    const baseUrl = (this.configuration.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(stream ? { accept: "text/event-stream" } : {}),
      ...(this.configuration.apiKey !== undefined
        ? { authorization: `Bearer ${this.configuration.apiKey}` }
        : {}),
      ...this.configuration.headers,
    };

    const payload = this.requestPayload(request, stream);
    const bodyJson = JSON.stringify(payload);
    if (this.configuration.onRawRequestPayload !== undefined) {
      try {
        this.configuration.onRawRequestPayload({
          profile: request.profile,
          provider: this.configuration.provider ?? "openai-compatible",
          model: this.configuration.model,
          stream,
          messages: Array.isArray(payload.messages) ? (payload.messages as JsonObject[]) : [],
          tools: Array.isArray(payload.tools) ? (payload.tools as JsonObject[]) : [],
          bodyJson,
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
  private emitUsage(request: LlmCompletionRequest, stream: boolean, usage: LlmUsage | undefined): void {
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
    let finishReason: LlmFinishReason | undefined;
    let usage: LlmUsage | undefined;
    const pendingToolCalls = new Map<number, PendingToolCall>();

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
      recordDroppedReasoning(parseContent(delta.reasoning_content));
      const text = parseContent(delta.content);
      if (text.length > 0) {
        content += text;
        yield { type: "text", text };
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

    // 某些服务结束时不发送 [DONE]，正常 EOF 也可作为事件边界。
    const toolCalls = [...pendingToolCalls.entries()]
      .sort(([left], [right]) => left - right)
      .map(([index, pending]) => {
        const id = pending.id || `tool_call_${index}`;
        if (pending.name.length === 0) {
          throw new LlmProviderError(`Streaming tool call \"${id}\" has no function name.`);
        }
        return { id, name: pending.name, arguments: parseArguments(pending.argumentsText, id) };
      });
    const completion: LlmCompletionResponse = {
      content,
      toolCalls,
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
      this.configuration.model.trim().length > 0
      && this.configuration.apiKey !== undefined
      && this.configuration.apiKey.trim().length > 0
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
    const timer = timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
          controller.abort(new LlmProviderError(`Embedding request timed out after ${timeoutMs}ms.`));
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
        throw new LlmProviderError("OpenAI-compatible embedding response was not valid JSON.", { cause });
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
