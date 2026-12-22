import type { z } from "zod";
import { abortableDelay, throwIfAborted } from "./abort.js";
import { l2Normalize } from "./embedding.js";
import { LlmError } from "./errors.js";
import { toOpenAIWireMessages, toOpenAIWireTools } from "./providers/openai-compatible.js";
import { markLlmFirstContent, markLlmFirstRawSse } from "./trace.js";
import type {
  EmbedRequest,
  EmbedResponse,
  LlmClient,
  LlmCompletionRequest,
  LlmCompletionResponse,
  LlmCompletionStreamEvent,
  LlmToolCall,
  LlmUsage,
  LlmUsageObserver,
  RawRequestPayloadObserver,
  StreamChatRequest,
  StructuredRequest,
  ToolPlanRequest,
  ToolPlanResponse,
} from "./types.js";

export type AnyStructuredRequest = StructuredRequest<z.ZodTypeAny>;
export type FakeStructuredHandler = (request: AnyStructuredRequest) => unknown | Promise<unknown>;
export type FakeToolPlanHandler = (
  request: ToolPlanRequest,
) => ToolPlanResponse | Promise<ToolPlanResponse>;
export type FakeStreamValue = string | readonly string[] | AsyncIterable<string>;
export type FakeStreamHandler = (
  request: StreamChatRequest,
) => FakeStreamValue | Promise<FakeStreamValue>;
export type FakeToolPlanEntry = ToolPlanResponse | FakeToolPlanHandler;
export type FakeStreamEntry = FakeStreamValue | FakeStreamHandler;
export type FakeEmbedValue = EmbedResponse | readonly (readonly number[])[];
export type FakeEmbedHandler = (request: EmbedRequest) => FakeEmbedValue | Promise<FakeEmbedValue>;
export type FakeEmbedEntry = FakeEmbedValue | FakeEmbedHandler;
export interface FakeStreamCompletionValue {
  readonly content?: string;
  readonly toolCalls?: readonly LlmToolCall[];
  readonly reasoningContent?: string;
  readonly thoughtChunks?: readonly string[];
  readonly textChunks?: readonly string[];
  readonly finishReason?: LlmCompletionResponse["finishReason"];
  readonly usage?: LlmUsage;
}
export type FakeStreamCompletionHandler = (
  request: LlmCompletionRequest,
) =>
  | FakeStreamCompletionValue
  | AsyncIterable<LlmCompletionStreamEvent>
  | Promise<FakeStreamCompletionValue | AsyncIterable<LlmCompletionStreamEvent>>;
export type FakeStreamCompletionEntry = FakeStreamCompletionValue | FakeStreamCompletionHandler;

export interface FakeLlmClientOptions {
  /** 元素可以是固定结构化值，或根据请求返回值的回调。 */
  readonly structured?: readonly unknown[];
  readonly toolPlan?: readonly FakeToolPlanEntry[];
  readonly streamChat?: readonly FakeStreamEntry[];
  readonly streamCompletion?: readonly FakeStreamCompletionEntry[];
  readonly embeddings?: readonly FakeEmbedEntry[];
  /** 队列耗尽后的可选默认回调。 */
  readonly onStructured?: FakeStructuredHandler;
  readonly onToolPlan?: FakeToolPlanHandler;
  readonly onStreamChat?: FakeStreamHandler;
  readonly onStreamCompletion?: FakeStreamCompletionHandler;
  readonly onEmbed?: FakeEmbedHandler;
  /** Fake embed 默认模型名，便于测试同模型/跨模型隔离。 */
  readonly embedModel?: string;
  /** 每次异步响应/文本片段前的延时，用于真实测试中止行为。 */
  readonly delayMs?: number;
  /** 可选只读观察钩子，以与真实 OpenAI-compatible 相同的线缆序列化格式记录每次请求。 */
  readonly onRawRequestPayload?: RawRequestPayloadObserver;
  /** 可选只读用量观察钩子，与真实 provider 保持一致的 usage（含 cachedPromptTokens）透传行为。 */
  readonly onUsage?: LlmUsageObserver;
  /** 可选确定性 usage 生成器，便于单测验证 cachedPromptTokens 与 cacheHitRate 透传。 */
  readonly usageResolver?: (request: LlmCompletionRequest) => LlmUsage | undefined;
}

async function nextWithAbort<T>(
  iterator: AsyncIterator<T>,
  signal: AbortSignal | undefined,
): Promise<IteratorResult<T>> {
  throwIfAborted(signal);
  if (signal === undefined) {
    return await iterator.next();
  }

  return await new Promise<IteratorResult<T>>((resolve, reject) => {
    const cleanup = (): void => signal.removeEventListener("abort", onAbort);
    const onAbort = (): void => {
      cleanup();
      if (iterator.return !== undefined) {
        void iterator.return().catch(() => undefined);
      }
      try {
        throwIfAborted(signal);
        reject(new DOMException("The operation was aborted.", "AbortError"));
      } catch (error) {
        reject(error);
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    iterator.next().then(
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

/** 与真实文本流一致：首个非空正文事件同时具备 raw-SSE 与正文时间点。 */
function markFakeContentChunk(chunk: string): void {
  if (chunk.length > 0) {
    markLlmFirstRawSse();
    markLlmFirstContent();
  }
}

/** 确定性测试替身：每类响应拥有独立 FIFO 队列，不会隐式调用网络。 */
export class FakeLlmClient implements LlmClient {
  private readonly structuredQueue: unknown[];
  private readonly toolPlanQueue: FakeToolPlanEntry[];
  private readonly streamQueue: FakeStreamEntry[];
  private readonly streamCompletionQueue: FakeStreamCompletionEntry[];
  private readonly embedQueue: FakeEmbedEntry[];
  private readonly delayMs: number;
  private readonly embedModel: string;
  private readonly onStructured: FakeStructuredHandler | undefined;
  private readonly onToolPlan: FakeToolPlanHandler | undefined;
  private readonly onStreamChat: FakeStreamHandler | undefined;
  private readonly onStreamCompletion: FakeStreamCompletionHandler | undefined;
  private readonly onEmbed: FakeEmbedHandler | undefined;
  private readonly onRawRequestPayload: RawRequestPayloadObserver | undefined;
  private readonly onUsage: LlmUsageObserver | undefined;
  private readonly usageResolver:
    | ((request: LlmCompletionRequest) => LlmUsage | undefined)
    | undefined;

  readonly structuredRequests: AnyStructuredRequest[] = [];
  readonly toolPlanRequests: ToolPlanRequest[] = [];
  readonly streamChatRequests: StreamChatRequest[] = [];
  readonly completionRequests: LlmCompletionRequest[] = [];
  readonly embedRequests: EmbedRequest[] = [];

  public constructor(options: FakeLlmClientOptions = {}) {
    this.structuredQueue = [...(options.structured ?? [])];
    this.toolPlanQueue = [...(options.toolPlan ?? [])];
    this.streamQueue = [...(options.streamChat ?? [])];
    this.streamCompletionQueue = [...(options.streamCompletion ?? [])];
    this.embedQueue = [...(options.embeddings ?? [])];
    this.delayMs = options.delayMs ?? 0;
    this.embedModel = options.embedModel ?? "fake-embed-v1";
    if (!Number.isFinite(this.delayMs) || this.delayMs < 0) {
      throw new LlmError("FakeLlmClient delayMs must be a non-negative finite number.");
    }
    this.onStructured = options.onStructured;
    this.onToolPlan = options.onToolPlan;
    this.onStreamChat = options.onStreamChat;
    this.onStreamCompletion = options.onStreamCompletion;
    this.onEmbed = options.onEmbed;
    this.onRawRequestPayload = options.onRawRequestPayload;
    this.onUsage = options.onUsage;
    this.usageResolver = options.usageResolver;
  }

  private emitUsage(
    request: LlmCompletionRequest,
    stream: boolean,
    explicitUsage?: LlmUsage,
  ): void {
    const usage = explicitUsage ?? this.usageResolver?.(request);
    if (usage === undefined) {
      return;
    }
    if (request.onUsage !== undefined) {
      try {
        request.onUsage(usage);
      } catch {
        // 只读观察钩子绝不干扰测试替身主流程。
      }
    }
    if (this.onUsage !== undefined) {
      try {
        this.onUsage({
          profile: request.profile,
          provider: "fake",
          model: `fake:${request.profile}`,
          stream,
          usage,
        });
      } catch {
        // 只读观察钩子绝不干扰测试替身主流程。
      }
    }
  }

  private emitRawPayload(request: LlmCompletionRequest, stream: boolean): void {
    if (this.onRawRequestPayload === undefined) {
      return;
    }
    const messages = toOpenAIWireMessages(request);
    const tools = toOpenAIWireTools(request.tools);
    const sessionAffinityId = request.sessionId ?? request.promptCacheKey;
    const sessionCacheKey = request.promptCacheKey ?? request.sessionId;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(stream ? { accept: "text/event-stream" } : {}),
      ...(sessionAffinityId !== undefined
        ? { session_id: sessionAffinityId, "x-session-id": sessionAffinityId }
        : {}),
      ...(sessionCacheKey !== undefined ? { prompt_cache_key: sessionCacheKey } : {}),
    };
    const body = {
      model: `fake:${request.profile}`,
      messages,
      stream,
      ...(tools.length > 0 ? { tools, tool_choice: "auto" } : {}),
      ...(request.disableReasoning === true ? { reasoning_effort: "none" } : {}),
    };
    try {
      this.onRawRequestPayload({
        profile: request.profile,
        provider: "fake",
        model: `fake:${request.profile}`,
        stream,
        messages,
        tools,
        bodyJson: JSON.stringify(body),
        headers,
        ...(request.promptCacheKey !== undefined
          ? { promptCacheKey: request.promptCacheKey }
          : {}),
        ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
        ...(request.disableReasoning !== undefined
          ? { disableReasoning: request.disableReasoning }
          : {}),
        ...(tools.length > 0 ? { toolChoice: "auto" } : {}),
      });
    } catch {
      // 只读观察钩子绝不干扰测试替身主流程。
    }
  }

  public enqueueStructured(response: unknown | FakeStructuredHandler): void {
    this.structuredQueue.push(response);
  }

  public enqueueToolPlan(response: FakeToolPlanEntry): void {
    this.toolPlanQueue.push(response);
  }

  public enqueueStreamChat(response: FakeStreamEntry): void {
    this.streamQueue.push(response);
  }

  public enqueueStreamCompletion(response: FakeStreamCompletionEntry): void {
    this.streamCompletionQueue.push(response);
  }

  public enqueueEmbed(response: FakeEmbedEntry): void {
    this.embedQueue.push(response);
  }

  public async generateStructured<T extends z.ZodTypeAny>(
    request: StructuredRequest<T>,
  ): Promise<z.infer<T>> {
    throwIfAborted(request.signal);
    this.structuredRequests.push(request);
    const completionReq: LlmCompletionRequest = {
      profile: request.profile,
      messages: request.messages,
      systemPrompt: request.systemPrompt,
      structuredOutput: { schemaName: request.schemaName },
      ...(request.onUsage !== undefined ? { onUsage: request.onUsage } : {}),
    };
    this.emitRawPayload(completionReq, false);
    await abortableDelay(this.delayMs, request.signal);

    let entry: unknown;
    if (this.structuredQueue.length > 0) {
      entry = this.structuredQueue.shift();
    } else if (this.onStructured !== undefined) {
      entry = this.onStructured;
    } else {
      throw new LlmError("FakeLlmClient has no queued structured response.");
    }
    const value =
      typeof entry === "function" ? await (entry as FakeStructuredHandler)(request) : entry;
    throwIfAborted(request.signal);
    this.emitUsage(completionReq, false);
    // Fake 同样走 Zod，避免 E2E 因未校验的夹具而与真实 client 产生不同契约。
    return (await request.schema.parseAsync(value)) as z.infer<T>;
  }

  public async planToolCalls(request: ToolPlanRequest): Promise<ToolPlanResponse> {
    throwIfAborted(request.signal);
    this.toolPlanRequests.push(request);
    const completionReq: LlmCompletionRequest = {
      profile: request.profile,
      messages: request.messages,
      systemPrompt: request.systemPrompt,
      tools: request.tools,
      ...(request.onUsage !== undefined ? { onUsage: request.onUsage } : {}),
    };
    this.emitRawPayload(completionReq, false);
    await abortableDelay(this.delayMs, request.signal);

    let entry: FakeToolPlanEntry;
    if (this.toolPlanQueue.length > 0) {
      entry = this.toolPlanQueue.shift() as FakeToolPlanEntry;
    } else if (this.onToolPlan !== undefined) {
      entry = this.onToolPlan;
    } else {
      throw new LlmError("FakeLlmClient has no queued tool plan response.");
    }
    const response = typeof entry === "function" ? await entry(request) : entry;
    throwIfAborted(request.signal);
    this.emitUsage(completionReq, false);
    return response;
  }

  public async *streamChat(request: StreamChatRequest): AsyncIterable<string> {
    throwIfAborted(request.signal);
    this.streamChatRequests.push(request);
    this.emitRawPayload(request, true);
    await abortableDelay(this.delayMs, request.signal);

    let entry: FakeStreamEntry;
    if (this.streamQueue.length > 0) {
      entry = this.streamQueue.shift() as FakeStreamEntry;
    } else if (this.onStreamChat !== undefined) {
      entry = this.onStreamChat;
    } else {
      throw new LlmError("FakeLlmClient has no queued stream response.");
    }
    const response = typeof entry === "function" ? await entry(request) : entry;
    throwIfAborted(request.signal);

    if (typeof response === "string") {
      markFakeContentChunk(response);
      yield response;
      this.emitUsage(request, true);
      return;
    }
    if (Array.isArray(response)) {
      for (const chunk of response) {
        throwIfAborted(request.signal);
        await abortableDelay(this.delayMs, request.signal);
        markFakeContentChunk(chunk);
        yield chunk;
      }
      this.emitUsage(request, true);
      return;
    }

    const iterator = (response as AsyncIterable<string>)[Symbol.asyncIterator]();
    while (true) {
      const result = await nextWithAbort(iterator, request.signal);
      if (result.done === true) {
        this.emitUsage(request, true);
        return;
      }
      throwIfAborted(request.signal);
      await abortableDelay(this.delayMs, request.signal);
      markFakeContentChunk(result.value);
      yield result.value;
    }
  }

  public async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    let finalResponse: LlmCompletionResponse | undefined;
    for await (const event of this.streamCompletion(request)) {
      if (event.type === "done") {
        finalResponse = event.response;
      }
    }
    if (finalResponse === undefined) {
      throw new LlmError("FakeLlmClient streamCompletion ended without done event.");
    }
    return finalResponse;
  }

  public async *streamCompletion(
    request: LlmCompletionRequest,
  ): AsyncIterable<LlmCompletionStreamEvent> {
    throwIfAborted(request.signal);
    this.completionRequests.push(request);
    this.emitRawPayload(request, true);
    await abortableDelay(this.delayMs, request.signal);

    let entry: FakeStreamCompletionEntry;
    if (this.streamCompletionQueue.length > 0) {
      entry = this.streamCompletionQueue.shift() as FakeStreamCompletionEntry;
    } else if (this.onStreamCompletion !== undefined) {
      entry = this.onStreamCompletion;
    } else if (this.toolPlanQueue.length > 0 || this.onToolPlan !== undefined) {
      // 兼容仅配置了 onToolPlan 的旧测试替身：将其平滑投影为单步 completion 事件流。
      const planned = await this.planToolCalls({
        profile: request.profile,
        messages: request.messages,
        systemPrompt: request.systemPrompt ?? request.cacheableSystemPrefix ?? "",
        tools: request.tools ?? [],
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
      });
      const response: LlmCompletionResponse = {
        content: planned.finalSummary ?? "",
        toolCalls: planned.toolCalls,
        finishReason: planned.toolCalls.length > 0 ? "tool_calls" : "stop",
      };
      if (response.content.length > 0) yield { type: "text", text: response.content };
      for (const toolCall of response.toolCalls) yield { type: "tool_call", toolCall };
      yield { type: "done", response };
      return;
    } else {
      throw new LlmError("FakeLlmClient has no queued streamCompletion response.");
    }

    const resolved = typeof entry === "function" ? await entry(request) : entry;
    throwIfAborted(request.signal);

    if (Symbol.asyncIterator in resolved) {
      for await (const event of resolved) {
        throwIfAborted(request.signal);
        if (event.type === "done") {
          this.emitUsage(request, true, event.response.usage);
        }
        yield event;
      }
      return;
    }

    const thoughtChunks =
      resolved.thoughtChunks ?? (resolved.reasoningContent ? [resolved.reasoningContent] : []);
    for (const chunk of thoughtChunks) {
      throwIfAborted(request.signal);
      await abortableDelay(this.delayMs, request.signal);
      yield { type: "thought", text: chunk };
    }
    const textChunks = resolved.textChunks ?? (resolved.content ? [resolved.content] : []);
    for (const chunk of textChunks) {
      throwIfAborted(request.signal);
      await abortableDelay(this.delayMs, request.signal);
      markFakeContentChunk(chunk);
      yield { type: "text", text: chunk };
    }
    const toolCalls = resolved.toolCalls ?? [];
    for (const toolCall of toolCalls) {
      yield { type: "tool_call", toolCall };
    }
    const content = resolved.content ?? textChunks.join("");
    const reasoningContent = resolved.reasoningContent ?? thoughtChunks.join("");
    const usage = resolved.usage ?? this.usageResolver?.(request);
    const response: LlmCompletionResponse = {
      content,
      toolCalls,
      ...(reasoningContent.length > 0 ? { reasoningContent } : {}),
      finishReason: resolved.finishReason ?? (toolCalls.length > 0 ? "tool_calls" : "stop"),
      ...(usage !== undefined ? { usage } : {}),
    };
    this.emitUsage(request, true, usage);
    yield { type: "done", response };
  }

  public isEmbeddingConfigured(): boolean {
    return this.embedQueue.length > 0 || this.onEmbed !== undefined;
  }

  public async embed(request: EmbedRequest): Promise<EmbedResponse> {
    throwIfAborted(request.signal);
    this.embedRequests.push(request);
    await abortableDelay(this.delayMs, request.signal);

    let entry: FakeEmbedEntry;
    if (this.embedQueue.length > 0) {
      entry = this.embedQueue.shift() as FakeEmbedEntry;
    } else if (this.onEmbed !== undefined) {
      entry = this.onEmbed;
    } else {
      throw new LlmError("FakeLlmClient has no queued embed response.");
    }

    const value = typeof entry === "function" ? await entry(request) : entry;
    throwIfAborted(request.signal);
    if (!Array.isArray(value)) {
      return value as EmbedResponse;
    }
    const embeddings = (value as readonly (readonly number[])[]).map((vector) =>
      l2Normalize(vector),
    );
    return {
      embeddings,
      model: this.embedModel,
      dimensions: embeddings[0]?.length ?? request.dimensions ?? 0,
    };
  }
}
