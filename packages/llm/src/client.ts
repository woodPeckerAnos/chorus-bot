import type { z } from "zod";
import { LlmError } from "./errors.js";
import type {
  EmbedRequest,
  EmbedResponse,
  LlmClient,
  LlmCompletionRequest,
  LlmCompletionResponse,
  LlmCompletionStreamEvent,
  LlmProviderFactory,
  LlmStreamDelta,
  LlmUsageObserver,
  ModelProfile,
  ModelProfileConfiguration,
  RawRequestPayloadObserver,
  StreamChatRequest,
  StructuredRequest,
  ToolPlanRequest,
  ToolPlanResponse,
} from "./types.js";

interface ProfileEntry {
  readonly configuration: ModelProfileConfiguration;
  client?: LlmClient;
}

/** 按请求中的 profile 路由；provider 工厂与每个 profile 的配置完全解耦。 */
export class ModelRouter implements LlmClient {
  private readonly providers = new Map<string, LlmProviderFactory>();
  private readonly profiles = new Map<ModelProfile, ProfileEntry>();
  private rawPayloadObserver: RawRequestPayloadObserver | undefined;
  private usageObserver: LlmUsageObserver | undefined;

  /**
   * 附加全局只读原始请求载荷观察钩子（供 Prefix-Cache 字节级验证使用）。
   * 若某个 profile 已显式传入自定义钩子，则按顺序同时触发两者。
   */
  public setRawRequestPayloadObserver(observer: RawRequestPayloadObserver | undefined): this {
    this.rawPayloadObserver = observer;
    // 使已缓存的工厂 client 失效，确保后续请求立即可被观测。
    for (const [profile, entry] of this.profiles) {
      if (entry.configuration.provider !== "custom") {
        this.profiles.set(profile, { configuration: entry.configuration });
      }
    }
    return this;
  }

  /**
   * 附加全局只读 Token 用量与缓存命中观察钩子（含真实 `cachedPromptTokens`）。
   * 若某个 profile 已显式传入自定义钩子，则按顺序同时触发两者。
   */
  public setUsageObserver(observer: LlmUsageObserver | undefined): this {
    this.usageObserver = observer;
    for (const [profile, entry] of this.profiles) {
      if (entry.configuration.provider !== "custom") {
        this.profiles.set(profile, { configuration: entry.configuration });
      }
    }
    return this;
  }

  public registerProvider(provider: string, factory: LlmProviderFactory): this {
    if (provider.trim().length === 0) {
      throw new LlmError("Provider name must not be empty.");
    }
    this.providers.set(provider, factory);
    // 已创建的 profile client 闭包持有旧工厂结果，重新注册时必须使其失效。
    for (const [profile, entry] of this.profiles) {
      if (entry.configuration.provider === provider) {
        this.profiles.set(profile, { configuration: entry.configuration });
      }
    }
    return this;
  }

  public registerProfile(profile: ModelProfile, configuration: ModelProfileConfiguration): this {
    this.profiles.set(profile, { configuration });
    return this;
  }

  /** 便于嵌入自定义 client/Fake，同时不改变标准 provider 注册流程。 */
  public registerClient(profile: ModelProfile, client: LlmClient): this {
    this.profiles.set(profile, {
      configuration: { provider: "custom", model: profile },
      client,
    });
    return this;
  }

  public getClient(profile: ModelProfile): LlmClient {
    const entry = this.profiles.get(profile);
    if (entry === undefined) {
      throw new LlmError(`No LLM configuration registered for profile "${profile}".`);
    }
    if (entry.client !== undefined) {
      return entry.client;
    }

    const factory = this.providers.get(entry.configuration.provider);
    if (factory === undefined) {
      throw new LlmError(
        `No provider "${entry.configuration.provider}" registered for profile "${profile}".`,
      );
    }
    const profileObserver = entry.configuration.onRawRequestPayload;
    const routerObserver = this.rawPayloadObserver;
    const mergedObserver: RawRequestPayloadObserver | undefined =
      profileObserver !== undefined && routerObserver !== undefined
        ? (event) => {
            profileObserver(event);
            routerObserver(event);
          }
        : (profileObserver ?? routerObserver);
    const profileUsageObserver = entry.configuration.onUsage;
    const routerUsageObserver = this.usageObserver;
    const mergedUsageObserver: LlmUsageObserver | undefined =
      profileUsageObserver !== undefined && routerUsageObserver !== undefined
        ? (event) => {
            profileUsageObserver(event);
            routerUsageObserver(event);
          }
        : (profileUsageObserver ?? routerUsageObserver);
    const effectiveConfig: ModelProfileConfiguration = {
      ...entry.configuration,
      ...(mergedObserver !== undefined ? { onRawRequestPayload: mergedObserver } : {}),
      ...(mergedUsageObserver !== undefined ? { onUsage: mergedUsageObserver } : {}),
    };
    const client = factory(effectiveConfig);
    this.profiles.set(profile, { configuration: entry.configuration, client });
    return client;
  }

  public async generateStructured<T extends z.ZodTypeAny>(
    request: StructuredRequest<T>,
  ): Promise<z.infer<T>> {
    return await this.getClient(request.profile).generateStructured(request);
  }

  public async planToolCalls(request: ToolPlanRequest): Promise<ToolPlanResponse> {
    return await this.getClient(request.profile).planToolCalls(request);
  }

  public streamChat(request: StreamChatRequest): AsyncIterable<string> {
    return this.getClient(request.profile).streamChat(request);
  }

  public async *streamChatEvents(request: StreamChatRequest): AsyncIterable<LlmStreamDelta> {
    const client = this.getClient(request.profile);
    if (client.streamChatEvents !== undefined) {
      yield* client.streamChatEvents(request);
      return;
    }
    for await (const chunk of client.streamChat(request)) {
      if (chunk.length > 0) {
        yield { type: "speech", text: chunk };
      }
    }
  }

  public async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const client = this.getClient(request.profile);
    if (client.complete !== undefined) {
      return await client.complete(request);
    }
    const planned = await client.planToolCalls({
      profile: request.profile,
      messages: request.messages,
      systemPrompt: request.systemPrompt ?? request.cacheableSystemPrefix ?? "",
      tools: request.tools ?? [],
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
      ...(request.promptCacheKey !== undefined ? { promptCacheKey: request.promptCacheKey } : {}),
      ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
      ...(request.onUsage !== undefined ? { onUsage: request.onUsage } : {}),
    });
    return {
      content: planned.finalSummary ?? "",
      toolCalls: planned.toolCalls,
      finishReason: planned.toolCalls.length > 0 ? "tool_calls" : "stop",
    };
  }

  public async *streamCompletion(
    request: LlmCompletionRequest,
  ): AsyncIterable<LlmCompletionStreamEvent> {
    const client = this.getClient(request.profile);
    if (client.streamCompletion !== undefined) {
      yield* client.streamCompletion(request);
      return;
    }
    const response = await this.complete(request);
    if (response.reasoningContent && response.reasoningContent.length > 0) {
      yield { type: "thought", text: response.reasoningContent };
    }
    if (response.content.length > 0) {
      yield { type: "text", text: response.content };
    }
    for (const toolCall of response.toolCalls) {
      yield { type: "tool_call", toolCall };
    }
    yield { type: "done", response };
  }

  /** 检查 memory_embed 档位是否已注册且具备可用配置（缺 Key 时返回 false）。 */
  public isEmbeddingConfigured(profile: ModelProfile = "memory_embed"): boolean {
    const entry = this.profiles.get(profile);
    if (entry === undefined) {
      return false;
    }
    if (entry.client !== undefined) {
      return entry.client.isEmbeddingConfigured?.() ?? entry.client.embed !== undefined;
    }
    if (!this.providers.has(entry.configuration.provider)) {
      return false;
    }
    return (
      entry.configuration.model.trim().length > 0 &&
      entry.configuration.apiKey !== undefined &&
      entry.configuration.apiKey.trim().length > 0
    );
  }

  public async embed(request: EmbedRequest): Promise<EmbedResponse> {
    const profile = request.profile ?? "memory_embed";
    const client = this.getClient(profile);
    if (client.embed === undefined) {
      throw new LlmError(`Registered client for profile "${profile}" does not support embed().`);
    }
    return await client.embed({ ...request, profile });
  }
}
