import { throwIfAborted } from "../abort.js";
import { LlmProviderError } from "../errors.js";
import type {
  LlmCompletionRequest,
  LlmCompletionResponse,
  LlmCompletionStreamEvent,
  LlmFinishReason,
  LlmProviderFactory,
  LlmProviderMetadata,
  LlmToolCall,
  LlmUsage,
  ModelProfileConfiguration,
} from "../types.js";
import { BaseLlmClient } from "./base.js";
import { decodeSseData } from "./openai-compatible.js";

export type AnthropicClientOptions = Omit<ModelProfileConfiguration, "provider"> & {
  readonly provider?: string;
  readonly anthropicVersion?: string;
};

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function textProperty(object: JsonObject, key: string): string | undefined {
  const value = object[key];
  return typeof value === "string" ? value : undefined;
}

function numberProperty(object: JsonObject, key: string): number | undefined {
  const value = object[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function systemBlock(text: string, metadata?: LlmProviderMetadata): JsonObject {
  return { ...metadata, type: "text", text };
}

function systemBlocks(request: LlmCompletionRequest): JsonObject[] {
  const blocks: JsonObject[] = [];
  if (request.cacheableSystemPrefix !== undefined) {
    blocks.push(systemBlock(request.cacheableSystemPrefix, request.cacheableSystemPrefixMetadata));
  }
  if (request.dynamicSystemContext !== undefined) {
    blocks.push(systemBlock(request.dynamicSystemContext, request.dynamicSystemContextMetadata));
  }
  if (request.systemPrompt !== undefined) {
    blocks.push(systemBlock(request.systemPrompt));
  }
  for (const message of request.messages) {
    if (message.role === "system") {
      blocks.push(systemBlock(message.content));
    }
  }
  return blocks;
}

function anthropicMessages(request: LlmCompletionRequest): JsonObject[] {
  return request.messages
    .filter((message) => message.role !== "system")
    .map((message) => {
      if (message.role === "tool") {
        return {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: message.toolCallId ?? "tool_result",
              content: message.content,
            },
          ],
        };
      }
      if (message.role === "assistant" && message.toolCalls && message.toolCalls.length > 0) {
        const blocks: JsonObject[] = [];
        if (message.content.length > 0) {
          blocks.push({ type: "text", text: message.content });
        }
        for (const call of message.toolCalls) {
          blocks.push({
            type: "tool_use",
            id: call.id,
            name: call.name,
            input: call.arguments,
          });
        }
        return { role: "assistant", content: blocks };
      }
      return {
        role: message.role === "assistant" ? "assistant" : "user",
        content: message.content,
      };
    });
}

function finishReason(value: unknown): LlmFinishReason | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (value === "end_turn" || value === "stop_sequence" || value === "pause_turn") return "stop";
  if (value === "max_tokens" || value === "model_context_window_exceeded") return "length";
  if (value === "tool_use") return "tool_calls";
  if (value === "refusal") return "content_filter";
  return "unknown";
}

function usage(value: unknown): LlmUsage | undefined {
  const object = asObject(value);
  if (object === undefined) return undefined;
  const inputTokens = numberProperty(object, "input_tokens");
  const outputTokens = numberProperty(object, "output_tokens");
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0),
  };
}

function mergeUsage(
  previous: LlmUsage | undefined,
  next: LlmUsage | undefined,
): LlmUsage | undefined {
  if (next === undefined) return previous;
  const inputTokens = next.inputTokens ?? previous?.inputTokens;
  const outputTokens = next.outputTokens ?? previous?.outputTokens;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0),
  };
}

function parseToolInput(value: unknown, id: string): Readonly<Record<string, unknown>> {
  if (value === undefined || value === null || value === "") return {};
  const direct = asObject(value);
  if (direct !== undefined) return direct;
  if (typeof value !== "string") {
    throw new LlmProviderError(`Anthropic tool "${id}" input must be an object.`);
  }
  try {
    const parsed = asObject(JSON.parse(value) as unknown);
    if (parsed === undefined) throw new Error("Tool input is not an object");
    return parsed;
  } catch (cause) {
    throw new LlmProviderError(`Anthropic tool "${id}" returned malformed partial JSON.`, {
      cause,
    });
  }
}

function parseResponse(payload: unknown): LlmCompletionResponse {
  const root = asObject(payload);
  if (root === undefined) throw new LlmProviderError("Anthropic response must be an object.");
  if (root.type === "error") {
    throw new LlmProviderError("Anthropic returned an API error.", {
      responseBody: JSON.stringify(root),
    });
  }
  const content = Array.isArray(root.content) ? root.content : [];
  const textParts: string[] = [];
  const toolCalls: LlmToolCall[] = [];
  for (let index = 0; index < content.length; index += 1) {
    const block = asObject(content[index]);
    if (block === undefined) continue;
    if (block.type === "text") {
      textParts.push(textProperty(block, "text") ?? "");
    } else if (block.type === "tool_use") {
      const id = textProperty(block, "id") ?? `anthropic_tool_${index}`;
      const name = textProperty(block, "name");
      if (name === undefined || name.length === 0) {
        throw new LlmProviderError(`Anthropic tool "${id}" has no name.`);
      }
      toolCalls.push({ id, name, arguments: parseToolInput(block.input, id) });
    }
  }
  const stopReason = finishReason(root.stop_reason);
  const parsedUsage = usage(root.usage);
  return {
    content: textParts.join(""),
    toolCalls,
    ...(stopReason !== undefined ? { finishReason: stopReason } : {}),
    ...(parsedUsage !== undefined ? { usage: parsedUsage } : {}),
  };
}

interface PendingAnthropicTool {
  readonly id: string;
  readonly name: string;
  readonly initialInput?: unknown;
  partialJson: string;
}

export class AnthropicClient extends BaseLlmClient {
  private readonly configuration: AnthropicClientOptions;
  private readonly fetchImplementation: typeof globalThis.fetch;

  public constructor(configuration: AnthropicClientOptions) {
    super();
    this.configuration = configuration;
    const fetchImplementation = configuration.fetch ?? globalThis.fetch;
    if (typeof fetchImplementation !== "function") {
      throw new LlmProviderError("No fetch implementation is available for AnthropicClient.");
    }
    this.fetchImplementation = fetchImplementation;
  }

  private payload(request: LlmCompletionRequest, stream: boolean): JsonObject {
    const temperature = request.temperature ?? this.configuration.temperature;
    const maxOutputTokens = request.maxOutputTokens ?? this.configuration.maxOutputTokens ?? 1024;
    const disableReasoning = request.disableReasoning ?? this.configuration.disableReasoning;
    return {
      ...this.configuration.providerOptions,
      model: this.configuration.model,
      max_tokens: maxOutputTokens,
      messages: anthropicMessages(request),
      system: systemBlocks(request),
      stream,
      ...(temperature !== undefined ? { temperature } : {}),
      ...(request.tools !== undefined && request.tools.length > 0
        ? {
            tools: request.tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              input_schema: tool.inputSchema,
            })),
            tool_choice: { type: "auto" },
          }
        : {}),
      ...(disableReasoning === true ? { thinking: { type: "disabled" } } : {}),
    };
  }

  private async send(request: LlmCompletionRequest, stream: boolean): Promise<Response> {
    throwIfAborted(request.signal);
    const baseUrl = (this.configuration.baseUrl ?? "https://api.anthropic.com/v1").replace(
      /\/+$/,
      "",
    );
    const response = await this.fetchImplementation(`${baseUrl}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": this.configuration.anthropicVersion ?? "2023-06-01",
        ...(stream ? { accept: "text/event-stream" } : {}),
        ...(this.configuration.apiKey !== undefined
          ? { "x-api-key": this.configuration.apiKey }
          : {}),
        ...this.configuration.headers,
      },
      body: JSON.stringify(this.payload(request, stream)),
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    });
    throwIfAborted(request.signal);
    if (!response.ok) {
      const responseBody = await response.text();
      throw new LlmProviderError(
        `Anthropic request failed with HTTP ${response.status} ${response.statusText}.`,
        {
          status: response.status,
          responseBody,
        },
      );
    }
    return response;
  }

  public async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const response = await this.send(request, false);
    let payload: unknown;
    try {
      payload = (await response.json()) as unknown;
    } catch (cause) {
      throw new LlmProviderError("Anthropic response was not valid JSON.", { cause });
    }
    throwIfAborted(request.signal);
    return parseResponse(payload);
  }

  public async *streamCompletion(
    request: LlmCompletionRequest,
  ): AsyncGenerator<LlmCompletionStreamEvent> {
    const response = await this.send(request, true);
    if (response.body === null)
      throw new LlmProviderError("Anthropic streaming response had no body.");

    let content = "";
    let stopReason: LlmFinishReason | undefined;
    let responseUsage: LlmUsage | undefined;
    const pendingTools = new Map<number, PendingAnthropicTool>();

    for await (const data of decodeSseData(response.body, request.signal)) {
      throwIfAborted(request.signal);
      let payload: JsonObject;
      try {
        const parsed = asObject(JSON.parse(data) as unknown);
        if (parsed === undefined) throw new Error("Not an object");
        payload = parsed;
      } catch (cause) {
        throw new LlmProviderError("Anthropic stream contained malformed JSON.", {
          cause,
          responseBody: data,
        });
      }
      if (payload.type === "error") {
        throw new LlmProviderError("Anthropic stream returned an error.", { responseBody: data });
      }
      if (payload.type === "message_start") {
        const message = asObject(payload.message);
        responseUsage = mergeUsage(responseUsage, usage(message?.usage));
        continue;
      }
      if (payload.type === "message_delta") {
        const delta = asObject(payload.delta);
        stopReason = finishReason(delta?.stop_reason) ?? stopReason;
        responseUsage = mergeUsage(responseUsage, usage(payload.usage));
        continue;
      }
      const index = numberProperty(payload, "index") ?? 0;
      if (payload.type === "content_block_start") {
        const block = asObject(payload.content_block);
        if (block?.type === "tool_use") {
          const id = textProperty(block, "id") ?? `anthropic_tool_${index}`;
          pendingTools.set(index, {
            id,
            name: textProperty(block, "name") ?? "",
            ...(block.input !== undefined ? { initialInput: block.input } : {}),
            partialJson: "",
          });
        } else if (block?.type === "text") {
          const initialText = textProperty(block, "text") ?? "";
          if (initialText.length > 0) {
            content += initialText;
            yield { type: "text", text: initialText };
          }
        }
        continue;
      }
      if (payload.type === "content_block_delta") {
        const delta = asObject(payload.delta);
        if (delta?.type === "text_delta") {
          const text = textProperty(delta, "text") ?? "";
          if (text.length > 0) {
            content += text;
            yield { type: "text", text };
          }
        } else if (delta?.type === "input_json_delta") {
          const tool = pendingTools.get(index);
          if (tool !== undefined) {
            tool.partialJson += textProperty(delta, "partial_json") ?? "";
          }
        }
      }
    }

    /**
     * Anthropic 的 input_json_delta 与 OpenAI 类似，也是任意边界的 JSON 片段。
     * content_block_start 只提供 id/name，必须等 message_stop/EOF 后再整体解析；
     * 某些响应直接在 start.input 给完整对象，此时没有 delta，应回退到 initialInput。
     */
    const toolCalls = [...pendingTools.entries()]
      .sort(([left], [right]) => left - right)
      .map(([index, tool]) => {
        if (tool.name.length === 0) {
          throw new LlmProviderError(`Anthropic streaming tool at index ${index} has no name.`);
        }
        return {
          id: tool.id,
          name: tool.name,
          arguments: parseToolInput(
            tool.partialJson.length > 0 ? tool.partialJson : tool.initialInput,
            tool.id,
          ),
        };
      });
    const completion: LlmCompletionResponse = {
      content,
      toolCalls,
      ...(stopReason !== undefined ? { finishReason: stopReason } : {}),
      ...(responseUsage !== undefined ? { usage: responseUsage } : {}),
    };
    for (const toolCall of toolCalls) yield { type: "tool_call", toolCall };
    yield { type: "done", response: completion };
  }
}

export const anthropicProvider: LlmProviderFactory = (configuration) =>
  new AnthropicClient(configuration);
