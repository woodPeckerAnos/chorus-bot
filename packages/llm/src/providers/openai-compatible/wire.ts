import { LlmProviderError } from "../../errors.js";
import type {
  LlmCompletionRequest,
  LlmCompletionResponse,
  LlmFinishReason,
  LlmMessage,
  LlmProviderMetadata,
  LlmToolCall,
  LlmToolDefinition,
  LlmUsage,
} from "../../types.js";

export type JsonObject = Record<string, unknown>;

export function asObject(value: unknown): JsonObject | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

export function stringProperty(value: JsonObject, key: string): string | undefined {
  const property = value[key];
  return typeof property === "string" ? property : undefined;
}

export function numberProperty(value: JsonObject, key: string): number | undefined {
  const property = value[key];
  return typeof property === "number" && Number.isFinite(property) ? property : undefined;
}

export function parseContent(value: unknown): string {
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

export function parseArguments(value: unknown, callId: string): Readonly<Record<string, unknown>> {
  if (value === undefined || value === null || value === "") {
    return {};
  }
  const object = asObject(value);
  if (object !== undefined) {
    return object;
  }
  if (typeof value !== "string") {
    throw new LlmProviderError(`Tool call "${callId}" arguments must be a JSON object.`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch (cause) {
    throw new LlmProviderError(`Tool call "${callId}" returned malformed JSON arguments.`, {
      cause,
    });
  }
  const parsedObject = asObject(parsed);
  if (parsedObject === undefined) {
    throw new LlmProviderError(`Tool call "${callId}" arguments must decode to a JSON object.`);
  }
  return parsedObject;
}

export function parseToolCalls(value: unknown): LlmToolCall[] {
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
      throw new LlmProviderError(`Tool call "${id}" has no function name.`);
    }
    return { id, name, arguments: parseArguments(fn.arguments, id) };
  });
}

export function parseFinishReason(value: unknown): LlmFinishReason | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (
    value === "stop" ||
    value === "length" ||
    value === "tool_calls" ||
    value === "content_filter"
  ) {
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
    usage === undefined ||
    usage.inputTokens === undefined ||
    usage.cachedPromptTokens === undefined ||
    !Number.isFinite(usage.inputTokens) ||
    !Number.isFinite(usage.cachedPromptTokens) ||
    usage.inputTokens <= 0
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
  const openAICached =
    promptDetails === undefined ? undefined : numberProperty(promptDetails, "cached_tokens");
  const cachedPromptTokens = deepseekCached ?? openAICached;

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    totalTokens === undefined &&
    cachedPromptTokens === undefined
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
  const wire: JsonObject = {
    role: message.role,
    content: message.content,
    ...(message.toolCallId !== undefined ? { tool_call_id: message.toolCallId } : {}),
  };
  if (message.role === "assistant") {
    // 交错思考模型（DeepSeek / Kimi / GLM）要求工具调用轮次原样回传 reasoning_content；
    // 仅在消息携带该字段时下发，避免向不支持未知字段的通用网关发送多余键。
    if (message.reasoningContent !== undefined) {
      wire.reasoning_content = message.reasoningContent;
    }
    if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
      wire.tool_calls = message.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: {
          name: call.name,
          arguments: JSON.stringify(call.arguments),
        },
      }));
      if (wire.content === null || wire.content === undefined) {
        wire.content = "";
      }
    }
  }
  return wire;
}

function toSystemMessage(content: string, metadata?: LlmProviderMetadata): JsonObject {
  // metadata 在前，role/content 在后，扩展点不能意外覆盖协议必需字段。
  return { ...metadata, role: "system", content };
}

export function toOpenAIWireMessages(request: LlmCompletionRequest): JsonObject[] {
  const messages: JsonObject[] = [];
  // 1. 静态 persona 前缀（永久固定，保护 KV Cache 首段）
  if (request.cacheableSystemPrefix !== undefined) {
    messages.push(
      toSystemMessage(request.cacheableSystemPrefix, request.cacheableSystemPrefixMetadata),
    );
  }
  // 2. 低频 Priority 硬规则（紧随静态前缀，位于 recentTurns 之前）
  if (request.prioritySystemContext !== undefined) {
    messages.push(toSystemMessage(request.prioritySystemContext));
  }
  if (request.dynamicSystemContext !== undefined && request.dynamicContextAtTail !== true) {
    messages.push(
      toSystemMessage(request.dynamicSystemContext, request.dynamicSystemContextMetadata),
    );
  }
  if (request.systemPrompt !== undefined) {
    messages.push(toSystemMessage(request.systemPrompt));
  }
  // 3. 对话历史与本轮输入
  messages.push(...request.messages.map(toWireMessage));
  // 4. 动态尾部（workingCanvas + pragmaticTelemetry + StanceFrame + verifiedFacts）
  if (request.dynamicSystemContext !== undefined && request.dynamicContextAtTail === true) {
    messages.push(
      toSystemMessage(request.dynamicSystemContext, request.dynamicSystemContextMetadata),
    );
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

export function parseCompletion(payload: unknown): LlmCompletionResponse {
  const root = asObject(payload);
  const choice = firstChoice(payload);
  const message = asObject(choice.message);
  if (message === undefined) {
    throw new LlmProviderError("OpenAI-compatible choices[0].message is missing.");
  }
  const finishReason = parseFinishReason(choice.finish_reason);
  const usage = parseUsage(root?.usage);
  const reasoningContent = parseContent(message.reasoning_content);
  const reasoning =
    reasoningContent.length > 0 ? reasoningContent : parseContent(message.reasoning);
  return {
    content: parseContent(message.content),
    toolCalls: parseToolCalls(message.tool_calls),
    ...(reasoning.length > 0 ? { reasoningContent: reasoning } : {}),
    ...(finishReason !== undefined ? { finishReason } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}
