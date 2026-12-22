/**
 * 会话级缓存路由头（`prompt_cache_key` / `session_id` / `x-session-id`）与原生
 * `tool_calls` / `reasoning_content` 线缆序列化单测。
 */
import { describe, expect, it } from "vitest";
import {
  OpenAICompatibleClient,
  toOpenAIWireMessages,
  type LlmCompletionStreamEvent,
  type RawRequestPayloadEvent,
} from "../index.js";

function sseResponse(frames: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(`data: ${frame}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("OpenAICompatibleClient 会话缓存路由头与原生工具/交错推理序列化", () => {
  it("透传 prompt_cache_key / session_id / x-session-id 请求头，且在脱敏观察事件中不泄漏 authorization", async () => {
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};
    const rawEvents: RawRequestPayloadEvent[] = [];

    const client = new OpenAICompatibleClient({
      model: "deepseek-flash",
      baseUrl: "https://mock.llm.test/v1",
      apiKey: "sk-secret-do-not-leak",
      onRawRequestPayload: (event) => rawEvents.push(event),
      fetch: async (_url, init) => {
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return sseResponse([
          JSON.stringify({
            choices: [
              {
                delta: {
                  reasoning_content: "先思考一下",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      type: "function",
                      function: { name: "bash", arguments: '{"command":"chorus speak --intent hi --yield"}' },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: {
              prompt_tokens: 1000,
              completion_tokens: 40,
              total_tokens: 1040,
              prompt_cache_hit_tokens: 900,
            },
          }),
          "[DONE]",
        ]);
      },
    });

    const events: LlmCompletionStreamEvent[] = [];
    for await (const event of client.streamCompletion({
      profile: "slow_planner",
      cacheableSystemPrefix: "SYSTEM_EXEC",
      messages: [{ role: "user", content: "hello" }],
      tools: [
        {
          name: "bash",
          description: "run bash",
          inputSchema: { type: "object", properties: { command: { type: "string" } } },
        },
      ],
      disableReasoning: false,
      promptCacheKey: "sess-uuid-1234",
      sessionId: "sess-uuid-1234",
    })) {
      events.push(event);
    }

    expect(capturedHeaders["session_id"]).toBe("sess-uuid-1234");
    expect(capturedHeaders["x-session-id"]).toBe("sess-uuid-1234");
    expect(capturedHeaders["prompt_cache_key"]).toBe("sess-uuid-1234");
    expect(capturedHeaders["authorization"]).toBe("Bearer sk-secret-do-not-leak");
    // 绝不传 tool_choice: "none"，保持 tool_choice: "auto"
    expect(capturedBody["tool_choice"]).toBe("auto");
    expect(capturedBody["reasoning_effort"]).toBeUndefined();

    expect(rawEvents).toHaveLength(1);
    expect(rawEvents[0]?.headers?.["session_id"]).toBe("sess-uuid-1234");
    expect(rawEvents[0]?.headers?.["prompt_cache_key"]).toBe("sess-uuid-1234");
    expect(rawEvents[0]?.headers?.["authorization"]).toBeUndefined();
    expect(rawEvents[0]?.disableReasoning).toBe(false);
    expect(rawEvents[0]?.toolChoice).toBe("auto");

    const done = events.find((e) => e.type === "done");
    expect(done?.type).toBe("done");
    if (done?.type === "done") {
      expect(done.response.reasoningContent).toBe("先思考一下");
      expect(done.response.toolCalls).toHaveLength(1);
      expect(done.response.toolCalls[0]?.id).toBe("call_1");
      expect(done.response.usage?.cachedPromptTokens).toBe(900);
    }
  });

  it("toOpenAIWireMessages 完整保留 assistant 的 tool_calls 与 reasoning_content 及配对 tool 消息", () => {
    const wire = toOpenAIWireMessages({
      profile: "slow_planner",
      cacheableSystemPrefix: "SYS",
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "",
          reasoningContent: "calling bash",
          toolCalls: [{ id: "tc_1", name: "bash", arguments: { command: "echo ok" } }],
        },
        { role: "tool", toolCallId: "tc_1", content: "ok\n[exit 0, 0.01s]" },
      ],
    });

    expect(wire[1]).toEqual({ role: "user", content: "hi" });
    expect(wire[2]).toEqual({
      role: "assistant",
      content: "",
      reasoning_content: "calling bash",
      tool_calls: [
        {
          id: "tc_1",
          type: "function",
          function: { name: "bash", arguments: '{"command":"echo ok"}' },
        },
      ],
    });
    expect(wire[3]).toEqual({
      role: "tool",
      tool_call_id: "tc_1",
      content: "ok\n[exit 0, 0.01s]",
    });
  });
});
