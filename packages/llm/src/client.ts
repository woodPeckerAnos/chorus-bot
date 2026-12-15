import type { z } from "zod";
import { LlmError } from "./errors.js";
import type {
  EmbedRequest,
  EmbedResponse,
  LlmClient,
  LlmProviderFactory,
  ModelProfile,
  ModelProfileConfiguration,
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
      throw new LlmError(`No LLM configuration registered for profile \"${profile}\".`);
    }
    if (entry.client !== undefined) {
      return entry.client;
    }

    const factory = this.providers.get(entry.configuration.provider);
    if (factory === undefined) {
      throw new LlmError(
        `No provider \"${entry.configuration.provider}\" registered for profile \"${profile}\".`,
      );
    }
    const client = factory(entry.configuration);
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

  /** 检查 memory_embed 档位是否已注册且具备可用配置（缺 Key 时返回 false）。 */
  public isEmbeddingConfigured(profile: ModelProfile = "memory_embed"): boolean {
    const entry = this.profiles.get(profile);
    if (entry === undefined) {
      return false;
    }
    if (entry.client !== undefined) {
      return entry.client.isEmbeddingConfigured?.() ?? (entry.client.embed !== undefined);
    }
    if (!this.providers.has(entry.configuration.provider)) {
      return false;
    }
    return (
      entry.configuration.model.trim().length > 0
      && entry.configuration.apiKey !== undefined
      && entry.configuration.apiKey.trim().length > 0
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
