import type { z } from "zod";
import { LlmError } from "../errors.js";
import { parseStructuredOutputAsync } from "../structured.js";
import { markLlmFirstContent, recordDroppedReasoning } from "../trace.js";
import type {
  EmbedRequest,
  EmbedResponse,
  LlmClient,
  LlmCompletionRequest,
  LlmCompletionResponse,
  LlmCompletionStreamEvent,
  LlmStreamDelta,
  StreamChatRequest,
  StructuredRequest,
  ToolPlanRequest,
  ToolPlanResponse,
} from "../types.js";

/**
 * 可复用基类：具体 provider 只需实现完整响应和底层事件流。
 * JSON 修复/校验、工具计划投影和公开文本流在所有 provider 间保持一致。
 */
export abstract class BaseLlmClient implements LlmClient {
  public abstract complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse>;

  public abstract streamCompletion(
    request: LlmCompletionRequest,
  ): AsyncIterable<LlmCompletionStreamEvent>;

  public async generateStructured<T extends z.ZodTypeAny>(
    request: StructuredRequest<T>,
  ): Promise<z.infer<T>> {
    const response = await this.complete({
      profile: request.profile,
      messages: request.messages,
      systemPrompt: [
        request.systemPrompt,
        `Return only one valid JSON value for schema "${request.schemaName}". Do not use Markdown fences or add explanations.`,
      ].join("\n\n"),
      structuredOutput: { schemaName: request.schemaName },
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.maxOutputTokens !== undefined
        ? { maxOutputTokens: request.maxOutputTokens }
        : {}),
      ...(request.disableReasoning !== undefined
        ? { disableReasoning: request.disableReasoning }
        : {}),
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
      ...(request.onUsage !== undefined ? { onUsage: request.onUsage } : {}),
    });
    return await parseStructuredOutputAsync(response.content, request.schema);
  }

  public async planToolCalls(request: ToolPlanRequest): Promise<ToolPlanResponse> {
    const response = await this.complete({
      profile: request.profile,
      messages: request.messages,
      systemPrompt: request.systemPrompt,
      tools: request.tools,
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
      ...(request.onUsage !== undefined ? { onUsage: request.onUsage } : {}),
    });
    const finalSummary = response.content.trim();
    return {
      toolCalls: response.toolCalls,
      ...(finalSummary.length > 0 ? { finalSummary } : {}),
    };
  }

  public async *streamChat(request: StreamChatRequest): AsyncIterable<string> {
    for await (const event of this.streamCompletion(request)) {
      if (event.type === "thought") {
        // 纯文本 streamChat 通道丢弃思考内容，但必须继续记入 ALS 遥测指标。
        recordDroppedReasoning(event.text);
      }
      if (event.type === "text") {
        if (event.text.length > 0) {
          markLlmFirstContent();
        }
        yield event.text;
      }
    }
  }

  /** 分轨流式输出：thought 与 speech 互斥透传，供表达层绕过 OutputGuard 仅守卫正文。 */
  public async *streamChatEvents(request: StreamChatRequest): AsyncIterable<LlmStreamDelta> {
    for await (const event of this.streamCompletion(request)) {
      if (event.type === "thought") {
        if (event.text.length > 0) {
          yield { type: "thought", text: event.text };
        }
      } else if (event.type === "text") {
        if (event.text.length > 0) {
          markLlmFirstContent();
          yield { type: "speech", text: event.text };
        }
      }
    }
  }

  public isEmbeddingConfigured(): boolean {
    return false;
  }

  public async embed(_request: EmbedRequest): Promise<EmbedResponse> {
    throw new LlmError("This LLM provider does not support online embeddings.");
  }
}
