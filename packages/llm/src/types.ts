import type { z } from "zod";

/** 路由键，而不是实际发送给上游服务的模型名。 */
export type ModelProfile =
  "step0_fast" | "slow_planner" | "talker_chat" | "sidecar_extract" | "memory_embed";

export type LlmMessageRole = "system" | "user" | "assistant" | "tool";

export interface LlmMessage {
  readonly role: LlmMessageRole;
  readonly content: string;
  readonly toolCallId?: string;
  /** Assistant 发起的工具调用列表（原生 Chat Completions 协议，用于 append-only transcript 精确回放）。 */
  readonly toolCalls?: readonly LlmToolCall[];
  /** 交错推理（DeepSeek / Kimi / GLM）回传的思维链正文；工具调用轮次按原样回传以防 HTTP 400。 */
  readonly reasoningContent?: string;
}

export interface LlmToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface LlmToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

interface RequestBase {
  readonly profile: ModelProfile;
  readonly messages: readonly LlmMessage[];
  readonly signal?: AbortSignal;
  /** 会话级前缀缓存路由键（随请求头 `prompt_cache_key` 发送，供网关与上游复用同一热缓存分片）。 */
  readonly promptCacheKey?: string;
  /** 会话级亲和标识（随请求头 `session_id` / `x-session-id` 发送，对齐 Freehand 会话缓存路由）。 */
  readonly sessionId?: string;
  /** 可选单次请求级 Token 遥测回调（含上游真实返回的 cachedPromptTokens）。 */
  readonly onUsage?: (usage: LlmUsage) => void;
}

export interface StructuredRequest<T extends z.ZodTypeAny> extends RequestBase {
  readonly systemPrompt: string;
  readonly schema: T;
  readonly schemaName: string;
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
  readonly disableReasoning?: boolean;
}

/** 上游可识别的扩展字段，例如 { cache_control: { type: "ephemeral" } }。 */
export type LlmProviderMetadata = Readonly<Record<string, unknown>>;

export interface StreamChatRequest extends RequestBase {
  readonly cacheableSystemPrefix: string;
  /** 低频变动的 Priority 护栏约束；紧跟静态 persona 之后，位于 recentTurns 之前以保护 KV Cache。 */
  readonly prioritySystemContext?: string;
  readonly dynamicSystemContext?: string;
  /** 为 true 时把 dynamicSystemContext 放在 recentTurns 之后的动态尾部，最大化前缀缓存命中。 */
  readonly dynamicContextAtTail?: boolean;
  /** 可选工具定义列表；与父 Talker 保持字节一致，避免工具定义漂移击穿上游 KV Cache。 */
  readonly tools?: readonly LlmToolDefinition[];
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
  readonly disableReasoning?: boolean;
  /** 原样合并到静态 system 消息，供不同上游标注 prompt cache。 */
  readonly cacheableSystemPrefixMetadata?: LlmProviderMetadata;
  /** 原样合并到动态 system 消息；通常动态部分不应标注为长期缓存。 */
  readonly dynamicSystemContextMetadata?: LlmProviderMetadata;
}

export interface ToolPlanRequest extends RequestBase {
  readonly systemPrompt: string;
  readonly tools: readonly LlmToolDefinition[];
}

export interface ToolPlanResponse {
  readonly toolCalls: readonly LlmToolCall[];
  readonly finalSummary?: string;
}

export interface EmbedRequest {
  /** 路由档位，缺省走 memory_embed。 */
  readonly profile?: ModelProfile;
  /** 单条或批量文本输入。 */
  readonly input: string | readonly string[];
  /** 可选输出维度（供支持 Matryoshka 截断的 OpenAI 兼容端点使用）。 */
  readonly dimensions?: number;
  /** 单次向量化请求的超时预算（毫秒）。 */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface EmbedResponse {
  /** 与 input 顺序一一对应的 L2 归一化向量。 */
  readonly embeddings: readonly Float32Array[];
  /** 实际产出向量的模型名，供持久化层记录并按同模型隔离比对。 */
  readonly model: string;
  /** 单个向量的维度长度。 */
  readonly dimensions: number;
  readonly usage?: LlmUsage;
}

export type LlmStreamDelta =
  | { readonly type: "thought"; readonly text: string }
  | { readonly type: "speech"; readonly text: string };

export interface LlmClient {
  generateStructured<T extends z.ZodTypeAny>(request: StructuredRequest<T>): Promise<z.infer<T>>;
  planToolCalls(request: ToolPlanRequest): Promise<ToolPlanResponse>;
  streamChat(request: StreamChatRequest): AsyncIterable<string>;
  /** 可选分轨文本流：严格区分思考增量（thought）与正文增量（speech）。 */
  streamChatEvents?(request: StreamChatRequest): AsyncIterable<LlmStreamDelta>;
  /** 可选底层完整响应接口（支持保留 toolCalls 与 reasoningContent）。 */
  complete?(request: LlmCompletionRequest): Promise<LlmCompletionResponse>;
  /** 可选底层完整事件流接口（同时输出 thought / text / tool_call / done，供常驻执行循环消费）。 */
  streamCompletion?(request: LlmCompletionRequest): AsyncIterable<LlmCompletionStreamEvent>;
  /** 在线向量化（可选能力）；未配置或不支持时由调用方平滑降级。 */
  embed?(request: EmbedRequest): Promise<EmbedResponse>;
  /** 判断当前客户端是否已配置可用的在线 Embedding。 */
  isEmbeddingConfigured?(): boolean;
}

export interface RawRequestPayloadEvent {
  readonly profile: ModelProfile;
  readonly provider: string;
  readonly model: string;
  readonly stream: boolean;
  readonly messages: readonly Readonly<Record<string, unknown>>[];
  readonly tools: readonly Readonly<Record<string, unknown>>[];
  readonly bodyJson: string;
  /** 脱敏后的 HTTP 请求头快照（绝不含 authorization / api-key），用于缓存路由头与契约校验。 */
  readonly headers?: Readonly<Record<string, string>>;
  /** 本次请求携带的 promptCacheKey（透出供测试验证）。 */
  readonly promptCacheKey?: string;
  /** 本次请求携带的 sessionId（透出供测试验证）。 */
  readonly sessionId?: string;
  /** 本次请求最终生效的 disableReasoning 开关（供变体 A 热缓存契约断言）。 */
  readonly disableReasoning?: boolean;
  /** 本次请求发往上游的 tool_choice 字段（供校验严禁传递 "none"）。 */
  readonly toolChoice?: string;
}

/** 只读原始请求载荷观察钩子：用于 Prefix-Cache 字节级契约校验与诊断，绝不改写请求。 */
export type RawRequestPayloadObserver = (event: RawRequestPayloadEvent) => void;

export interface LlmUsageEvent {
  readonly profile: ModelProfile;
  readonly provider: string;
  readonly model: string;
  readonly stream: boolean;
  readonly usage: LlmUsage;
}

/** 只读 Token 用量与缓存命中遥测钩子：用于观测真实 promptTokens / cachedPromptTokens / cacheHitRate。 */
export type LlmUsageObserver = (event: LlmUsageEvent) => void;

export interface ModelProfileConfiguration {
  readonly provider: string;
  readonly model: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
  readonly disableReasoning?: boolean;
  /** Embedding 档位默认输出维度。 */
  readonly dimensions?: number;
  /** 单次请求默认超时预算（毫秒）。 */
  readonly timeoutMs?: number;
  /** 合并到请求 JSON 的顶层，便于覆盖特定兼容服务的能力。 */
  readonly providerOptions?: Readonly<Record<string, unknown>>;
  /** OpenAI 新旧模型使用的输出 token 字段不同。 */
  readonly maxTokensParameter?: "max_tokens" | "max_completion_tokens";
  readonly fetch?: typeof globalThis.fetch;
  /** 可选只读观察钩子，截获最终序列化发往上游的 messages/tools 与完整 JSON。 */
  readonly onRawRequestPayload?: RawRequestPayloadObserver;
  /** 可选只读用量观察钩子，截获上游返回的真实 usage（含 cachedPromptTokens）。 */
  readonly onUsage?: LlmUsageObserver;
}

export type LlmProviderFactory = (configuration: ModelProfileConfiguration) => LlmClient;

export interface LlmUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  /**
   * 上游真实命中的 Prompt Prefix-Cache Token 数（向后兼容可选字段）。
   * 同时兼容 DeepSeek（`usage.prompt_cache_hit_tokens`）与 OpenAI（`usage.prompt_tokens_details.cached_tokens`）。
   */
  readonly cachedPromptTokens?: number;
}

export type LlmFinishReason = "stop" | "length" | "tool_calls" | "content_filter" | "unknown";

/** provider 层完整响应；公开 LlmClient 按场景投影为结构、工具计划或文本流。 */
export interface LlmCompletionRequest {
  readonly profile: ModelProfile;
  readonly messages: readonly LlmMessage[];
  readonly systemPrompt?: string;
  readonly cacheableSystemPrefix?: string;
  readonly prioritySystemContext?: string;
  readonly dynamicSystemContext?: string;
  readonly dynamicContextAtTail?: boolean;
  readonly cacheableSystemPrefixMetadata?: LlmProviderMetadata;
  readonly dynamicSystemContextMetadata?: LlmProviderMetadata;
  readonly tools?: readonly LlmToolDefinition[];
  readonly structuredOutput?: { readonly schemaName: string };
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
  readonly disableReasoning?: boolean;
  readonly signal?: AbortSignal;
  /** 会话级前缀缓存路由键（随请求头 `prompt_cache_key` 发送）。 */
  readonly promptCacheKey?: string;
  /** 会话级亲和标识（随请求头 `session_id` / `x-session-id` 发送）。 */
  readonly sessionId?: string;
  /** 可选单次请求级 Token 遥测回调，便于非流式/流式调用直接读取 cachedPromptTokens。 */
  readonly onUsage?: (usage: LlmUsage) => void;
}

export interface LlmCompletionResponse {
  readonly content: string;
  readonly toolCalls: readonly LlmToolCall[];
  /** 上游模型返回的思考链正文（DeepSeek / Kimi / GLM 等交错思考模型），供原样回填 transcript。 */
  readonly reasoningContent?: string;
  readonly finishReason?: LlmFinishReason;
  readonly usage?: LlmUsage;
}

export type LlmCompletionStreamEvent =
  | { readonly type: "thought"; readonly text: string }
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "tool_call"; readonly toolCall: LlmToolCall }
  | { readonly type: "done"; readonly response: LlmCompletionResponse };
