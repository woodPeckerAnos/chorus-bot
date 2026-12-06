import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AnthropicClient } from "../providers/anthropic.js";
import type { LlmCompletionStreamEvent, StreamChatRequest } from "../types.js";

function response(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200 });
}

function sseResponse(payloads: readonly unknown[]): Response {
  const text = payloads.map((payload) => `data: ${JSON.stringify(payload)}\n\n`).join("");
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    }),
    { status: 200 },
  );
}

const streamRequest: StreamChatRequest = {
  profile: "talker_chat",
  cacheableSystemPrefix: "static",
  dynamicSystemContext: "dynamic",
  cacheableSystemPrefixMetadata: { cache_control: { type: "ephemeral" } },
  messages: [{ role: "user", content: "hello" }],
};

describe("AnthropicClient", () => {
  it("supports inherited validated structured generation", async () => {
    const fetchMock = vi.fn(async () =>
      response({
        type: "message",
        content: [{ type: "text", text: '{"name":"Chorus","enabled":true}' }],
        stop_reason: "end_turn",
        usage: { input_tokens: 8, output_tokens: 3 },
      }),
    );
    const client = new AnthropicClient({ model: "claude-test", fetch: fetchMock as typeof fetch });
    await expect(
      client.generateStructured({
        profile: "sidecar_extract",
        systemPrompt: "Extract",
        messages: [{ role: "user", content: "Chorus enabled" }],
        schema: z.object({ name: z.string(), enabled: z.boolean() }),
        schemaName: "Feature",
        maxOutputTokens: 99,
        disableReasoning: true,
      }),
    ).resolves.toEqual({ name: "Chorus", enabled: true });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).toMatchObject({ max_tokens: 99, thinking: { type: "disabled" } });
    expect(body.system).toEqual([
      { type: "text", text: expect.stringContaining("Return only one valid JSON") },
    ]);
  });

  it("maps Anthropic tool_use blocks to tool plans", async () => {
    const fetchMock = vi.fn(async () =>
      response({
        type: "message",
        content: [
          { type: "text", text: "I will check." },
          { type: "tool_use", id: "toolu_1", name: "weather", input: { city: "Paris" } },
        ],
        stop_reason: "tool_use",
      }),
    );
    const client = new AnthropicClient({ model: "claude-test", fetch: fetchMock as typeof fetch });
    await expect(
      client.planToolCalls({
        profile: "slow_planner",
        systemPrompt: "Plan",
        messages: [{ role: "user", content: "weather" }],
        tools: [{ name: "weather", description: "Weather", inputSchema: { type: "object" } }],
      }),
    ).resolves.toEqual({
      finalSummary: "I will check.",
      toolCalls: [{ id: "toolu_1", name: "weather", arguments: { city: "Paris" } }],
    });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(init.body as string) as { tools: Array<Record<string, unknown>> };
    expect(body.tools[0]).toMatchObject({ name: "weather", input_schema: { type: "object" } });
  });

  it("streams text and assembles input_json_delta tool arguments", async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse([
        { type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Checking" } },
        {
          type: "content_block_start",
          index: 1,
          content_block: { type: "tool_use", id: "toolu_2", name: "weather", input: {} },
        },
        {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: '{"city":"Par' },
        },
        {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: 'is"}' },
        },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } },
        { type: "message_stop" },
      ]),
    );
    const client = new AnthropicClient({ model: "claude-test", fetch: fetchMock as typeof fetch });
    const events: LlmCompletionStreamEvent[] = [];
    for await (const event of client.streamCompletion(streamRequest)) events.push(event);
    expect(events[0]).toEqual({ type: "text", text: "Checking" });
    expect(events[1]).toEqual({
      type: "tool_call",
      toolCall: { id: "toolu_2", name: "weather", arguments: { city: "Paris" } },
    });
    expect(events[2]).toMatchObject({
      type: "done",
      response: {
        content: "Checking",
        finishReason: "tool_calls",
        usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 },
      },
    });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(init.body as string) as { system: Array<Record<string, unknown>> };
    expect(body.system.slice(0, 2)).toEqual([
      { cache_control: { type: "ephemeral" }, type: "text", text: "static" },
      { type: "text", text: "dynamic" },
    ]);
  });
});
