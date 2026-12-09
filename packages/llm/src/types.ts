import type { z } from "zod";

/** 路由键，而不是实际发送给上游服务的模型名。 */
export type ModelProfile = "step0_fast" | "slow_planner" | "talker_chat" | "sidecar_extract";

export type LlmMessageRole = "system" | "user" | "assistant" | "tool";

export interface LlmMessage {
  readonly role: LlmMessageRole;
  readonly content: string;
  readonly toolCallId?: string;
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
  readonly dynamicSystemContext?: string;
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

export interface LlmClient {
  generateStructured<T extends z.ZodTypeAny>(request: StructuredRequest<T>): Promise<z.infer<T>>;
  planToolCalls(request: ToolPlanRequest): Promise<ToolPlanResponse>;
  streamChat(request: StreamChatRequest): AsyncIterable<string>;
}

export interface ModelProfileConfiguration {
  readonly provider: string;
  readonly model: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
  readonly disableReasoning?: boolean;
  /** 合并到请求 JSON 的顶层，便于覆盖特定兼容服务的能力。 */
  readonly providerOptions?: Readonly<Record<string, unknown>>;
  /** OpenAI 新旧模型使用的输出 token 字段不同。 */
  readonly maxTokensParameter?: "max_tokens" | "max_completion_tokens";
  readonly fetch?: typeof globalThis.fetch;
}

export type LlmProviderFactory = (configuration: ModelProfileConfiguration) => LlmClient;

export interface LlmUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
}

export type LlmFinishReason = "stop" | "length" | "tool_calls" | "content_filter" | "unknown";

/** provider 层完整响应；公开 LlmClient 按场景投影为结构、工具计划或文本流。 */
export interface LlmCompletionRequest {
  readonly profile: ModelProfile;
  readonly messages: readonly LlmMessage[];
  readonly systemPrompt?: string;
  readonly cacheableSystemPrefix?: string;
  readonly dynamicSystemContext?: string;
  readonly cacheableSystemPrefixMetadata?: LlmProviderMetadata;
  readonly dynamicSystemContextMetadata?: LlmProviderMetadata;
  readonly tools?: readonly LlmToolDefinition[];
  readonly structuredOutput?: { readonly schemaName: string };
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
  readonly disableReasoning?: boolean;
  readonly signal?: AbortSignal;
}

export interface LlmCompletionResponse {
  readonly content: string;
  readonly toolCalls: readonly LlmToolCall[];
  readonly finishReason?: LlmFinishReason;
  readonly usage?: LlmUsage;
}

export type LlmCompletionStreamEvent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "tool_call"; readonly toolCall: LlmToolCall }
  | { readonly type: "done"; readonly response: LlmCompletionResponse };
