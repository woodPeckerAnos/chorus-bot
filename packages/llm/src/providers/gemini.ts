import { throwIfAborted } from "../abort.js";
import { LlmProviderError } from "../errors.js";
import type {
  LlmCompletionRequest,
  LlmCompletionResponse,
  LlmCompletionStreamEvent,
  LlmFinishReason,
  LlmProviderFactory,
  LlmToolCall,
  LlmUsage,
  ModelProfileConfiguration,
} from "../types.js";
import { BaseLlmClient } from "./base.js";
import { decodeSseData } from "./openai-compatible.js";

export type GeminiClientOptions = Omit<ModelProfileConfiguration, "provider"> & {
  readonly provider?: string;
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

function geminiFinishReason(value: unknown): LlmFinishReason | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === "STOP") return "stop";
  if (value === "MAX_TOKENS") return "length";
  if (value === "SAFETY" || value === "RECITATION" || value === "PROHIBITED_CONTENT") {
    return "content_filter";
  }
  return "unknown";
}

function geminiUsage(value: unknown): LlmUsage | undefined {
  const object = asObject(value);
  if (object === undefined) return undefined;
  const inputTokens = numberProperty(object, "promptTokenCount");
  const outputTokens = numberProperty(object, "candidatesTokenCount");
  const totalTokens = numberProperty(object, "totalTokenCount");
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined)
    return undefined;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

function functionArguments(value: unknown, id: string): Readonly<Record<string, unknown>> {
  if (value === undefined || value === null) return {};
  const direct = asObject(value);
  if (direct !== undefined) return direct;
  if (typeof value === "string") {
    try {
      const parsed = asObject(JSON.parse(value) as unknown);
      if (parsed !== undefined) return parsed;
    } catch (cause) {
      throw new LlmProviderError(`Gemini function call "${id}" has malformed arguments.`, {
        cause,
      });
    }
  }
  throw new LlmProviderError(`Gemini function call "${id}" arguments must be an object.`);
}

interface ParsedCandidate {
  readonly content: string;
  readonly toolCalls: readonly LlmToolCall[];
  readonly finishReason?: LlmFinishReason;
}

function parseCandidate(payload: JsonObject): ParsedCandidate {
  const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
  const candidate = asObject(candidates[0]);
  if (candidate === undefined) {
    const feedback = asObject(payload.promptFeedback);
    throw new LlmProviderError("Gemini response did not contain candidates[0].", {
      responseBody: JSON.stringify(feedback ?? payload),
    });
  }
  const content = asObject(candidate.content);
  const parts = content !== undefined && Array.isArray(content.parts) ? content.parts : [];
  const textParts: string[] = [];
  const toolCalls: LlmToolCall[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = asObject(parts[index]);
    if (part === undefined) continue;
    const functionCall = asObject(part.functionCall);
    if (functionCall !== undefined) {
      const name = textProperty(functionCall, "name");
      const id = textProperty(functionCall, "id") ?? `gemini_tool_${toolCalls.length}_${index}`;
      if (name === undefined || name.length === 0) {
        throw new LlmProviderError(`Gemini function call "${id}" has no name.`);
      }
      toolCalls.push({ id, name, arguments: functionArguments(functionCall.args, id) });
    } else if (part.thought !== true) {
      textParts.push(textProperty(part, "text") ?? "");
    }
  }
  const reason = geminiFinishReason(candidate.finishReason);
  return {
    content: textParts.join(""),
    toolCalls,
    ...(reason !== undefined ? { finishReason: reason } : {}),
  };
}

function geminiContents(request: LlmCompletionRequest): JsonObject[] {
  return request.messages
    .filter((message) => message.role !== "system")
    .map((message) => {
      if (message.role === "tool") {
        return {
          role: "user",
          parts: [
            {
              functionResponse: {
                name: message.toolCallId ?? "tool",
                response: { result: message.content },
              },
            },
          ],
        };
      }
      return {
        role: message.role === "assistant" ? "model" : "user",
        parts: [{ text: message.content }],
      };
    });
}

function geminiSystemParts(request: LlmCompletionRequest): JsonObject[] {
  const parts: JsonObject[] = [];
  if (request.cacheableSystemPrefix !== undefined) {
    parts.push({ ...request.cacheableSystemPrefixMetadata, text: request.cacheableSystemPrefix });
  }
  if (request.dynamicSystemContext !== undefined) {
    parts.push({ ...request.dynamicSystemContextMetadata, text: request.dynamicSystemContext });
  }
  if (request.systemPrompt !== undefined) parts.push({ text: request.systemPrompt });
  for (const message of request.messages) {
    if (message.role === "system") parts.push({ text: message.content });
  }
  return parts;
}

export class GeminiClient extends BaseLlmClient {
  private readonly configuration: GeminiClientOptions;
  private readonly fetchImplementation: typeof globalThis.fetch;

  public constructor(configuration: GeminiClientOptions) {
    super();
    this.configuration = configuration;
    const fetchImplementation = configuration.fetch ?? globalThis.fetch;
    if (typeof fetchImplementation !== "function") {
      throw new LlmProviderError("No fetch implementation is available for GeminiClient.");
    }
    this.fetchImplementation = fetchImplementation;
  }

  private payload(request: LlmCompletionRequest): JsonObject {
    const providerGenerationConfig = asObject(this.configuration.providerOptions?.generationConfig);
    const temperature = request.temperature ?? this.configuration.temperature;
    const maxOutputTokens = request.maxOutputTokens ?? this.configuration.maxOutputTokens;
    const disableReasoning = request.disableReasoning ?? this.configuration.disableReasoning;
    return {
      ...this.configuration.providerOptions,
      contents: geminiContents(request),
      systemInstruction: { parts: geminiSystemParts(request) },
      generationConfig: {
        ...providerGenerationConfig,
        ...(temperature !== undefined ? { temperature } : {}),
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        ...(request.structuredOutput !== undefined ? { responseMimeType: "application/json" } : {}),
        ...(disableReasoning === true ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
      },
      ...(request.tools !== undefined && request.tools.length > 0
        ? {
            tools: [
              {
                functionDeclarations: request.tools.map((tool) => ({
                  name: tool.name,
                  description: tool.description,
                  parameters: tool.inputSchema,
                })),
              },
            ],
            toolConfig: { functionCallingConfig: { mode: "AUTO" } },
          }
        : {}),
    };
  }

  private async send(request: LlmCompletionRequest, stream: boolean): Promise<Response> {
    throwIfAborted(request.signal);
    const baseUrl = (
      this.configuration.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta"
    ).replace(/\/+$/, "");
    const model = encodeURIComponent(this.configuration.model.replace(/^models\//, ""));
    const method = stream ? "streamGenerateContent?alt=sse" : "generateContent";
    const response = await this.fetchImplementation(`${baseUrl}/models/${model}:${method}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(stream ? { accept: "text/event-stream" } : {}),
        ...(this.configuration.apiKey !== undefined
          ? { "x-goog-api-key": this.configuration.apiKey }
          : {}),
        ...this.configuration.headers,
      },
      body: JSON.stringify(this.payload(request)),
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    });
    throwIfAborted(request.signal);
    if (!response.ok) {
      const responseBody = await response.text();
      throw new LlmProviderError(
        `Gemini request failed with HTTP ${response.status} ${response.statusText}.`,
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
      throw new LlmProviderError("Gemini response was not valid JSON.", { cause });
    }
    throwIfAborted(request.signal);
    const root = asObject(payload);
    if (root === undefined) throw new LlmProviderError("Gemini response must be an object.");
    if (root.error !== undefined) {
      throw new LlmProviderError("Gemini returned an API error.", {
        responseBody: JSON.stringify(root.error),
      });
    }
    const candidate = parseCandidate(root);
    const responseUsage = geminiUsage(root.usageMetadata);
    return {
      content: candidate.content,
      toolCalls: candidate.toolCalls,
      ...(candidate.finishReason !== undefined ? { finishReason: candidate.finishReason } : {}),
      ...(responseUsage !== undefined ? { usage: responseUsage } : {}),
    };
  }

  public async *streamCompletion(
    request: LlmCompletionRequest,
  ): AsyncGenerator<LlmCompletionStreamEvent> {
    const response = await this.send(request, true);
    if (response.body === null)
      throw new LlmProviderError("Gemini streaming response had no body.");
    let content = "";
    let stopReason: LlmFinishReason | undefined;
    let responseUsage: LlmUsage | undefined;
    const toolCalls: LlmToolCall[] = [];

    for await (const data of decodeSseData(response.body, request.signal)) {
      throwIfAborted(request.signal);
      let payload: JsonObject;
      try {
        const parsed = asObject(JSON.parse(data) as unknown);
        if (parsed === undefined) throw new Error("Not an object");
        payload = parsed;
      } catch (cause) {
        throw new LlmProviderError("Gemini stream contained malformed JSON.", {
          cause,
          responseBody: data,
        });
      }
      if (payload.error !== undefined) {
        throw new LlmProviderError("Gemini stream returned an API error.", { responseBody: data });
      }
      responseUsage = geminiUsage(payload.usageMetadata) ?? responseUsage;
      // usageMetadata 可能单独出现在最后一个没有 candidates 的流事件中。
      if (!Array.isArray(payload.candidates) || payload.candidates.length === 0) continue;
      const candidate = parseCandidate(payload);
      if (candidate.content.length > 0) {
        content += candidate.content;
        yield { type: "text", text: candidate.content };
      }
      // Gemini 的 functionCall 通常在单个 part 中完整到达，无需拼接 partial_json。
      toolCalls.push(...candidate.toolCalls);
      stopReason = candidate.finishReason ?? stopReason;
    }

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

export const geminiProvider: LlmProviderFactory = (configuration) =>
  new GeminiClient(configuration);
