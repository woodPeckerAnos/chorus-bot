import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { GeminiClient } from "../providers/gemini.js";
import type { LlmCompletionStreamEvent, StreamChatRequest } from "../types.js";

function response(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200 });
}

function sseResponse(payloads: readonly unknown[]): Response {
  const bytes = new TextEncoder().encode(
    payloads.map((payload) => `data: ${JSON.stringify(payload)}\r\n\r\n`).join(""),
  );
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 13));
        controller.enqueue(bytes.slice(13));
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
  messages: [{ role: "user", content: "hello" }],
};

describe("GeminiClient", () => {
  it("supports inherited structured generation and generationConfig", async () => {
    const fetchMock = vi.fn(async () =>
      response({
        candidates: [
          {
            content: { role: "model", parts: [{ text: '{"topic":"music","confidence":0.9}' }] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 3, totalTokenCount: 7 },
      }),
    );
    const client = new GeminiClient({
      model: "gemini-test",
      apiKey: "key",
      fetch: fetchMock as typeof fetch,
    });
    await expect(
      client.generateStructured({
        profile: "sidecar_extract",
        systemPrompt: "Extract",
        messages: [{ role: "user", content: "music" }],
        schema: z.object({ topic: z.string(), confidence: z.number() }),
        schemaName: "Topic",
        maxOutputTokens: 77,
        disableReasoning: true,
      }),
    ).resolves.toEqual({ topic: "music", confidence: 0.9 });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent",
    );
    expect(init.headers).toMatchObject({ "x-goog-api-key": "key" });
    const body = JSON.parse(init.body as string) as { generationConfig: Record<string, unknown> };
    expect(body.generationConfig).toMatchObject({
      maxOutputTokens: 77,
      responseMimeType: "application/json",
      thinkingConfig: { thinkingBudget: 0 },
    });
  });

  it("maps Gemini functionCall parts into tool plans", async () => {
    const fetchMock = vi.fn(async () =>
      response({
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                { text: "Checking" },
                { functionCall: { name: "weather", args: { city: "Paris" } } },
              ],
            },
            finishReason: "STOP",
          },
        ],
      }),
    );
    const client = new GeminiClient({
      model: "models/gemini-test",
      fetch: fetchMock as typeof fetch,
    });
    const result = await client.planToolCalls({
      profile: "slow_planner",
      systemPrompt: "Plan",
      messages: [{ role: "user", content: "weather" }],
      tools: [{ name: "weather", description: "Weather", inputSchema: { type: "object" } }],
    });
    expect(result.finalSummary).toBe("Checking");
    expect(result.toolCalls).toEqual([
      { id: "gemini_tool_0_1", name: "weather", arguments: { city: "Paris" } },
    ]);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(init.body as string) as {
      tools: Array<{ functionDeclarations: Array<Record<string, unknown>> }>;
    };
    expect(body.tools[0]?.functionDeclarations[0]).toMatchObject({
      name: "weather",
      parameters: { type: "object" },
    });
  });

  it("streams split SSE text, function calls and usage-only terminal events", async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse([
        {
          candidates: [
            { content: { role: "model", parts: [{ text: "Hello" }] }, finishReason: "STOP" },
          ],
        },
        {
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  { functionCall: { id: "call-g", name: "weather", args: { city: "Paris" } } },
                ],
              },
            },
          ],
        },
        { usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 2, totalTokenCount: 11 } },
      ]),
    );
    const client = new GeminiClient({ model: "gemini-test", fetch: fetchMock as typeof fetch });
    const events: LlmCompletionStreamEvent[] = [];
    for await (const event of client.streamCompletion(streamRequest)) events.push(event);
    expect(events[0]).toEqual({ type: "text", text: "Hello" });
    expect(events[1]).toEqual({
      type: "tool_call",
      toolCall: { id: "call-g", name: "weather", arguments: { city: "Paris" } },
    });
    expect(events[2]).toMatchObject({
      type: "done",
      response: {
        content: "Hello",
        finishReason: "stop",
        usage: { inputTokens: 9, outputTokens: 2, totalTokens: 11 },
      },
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain(":streamGenerateContent?alt=sse");
    const body = JSON.parse(init.body as string) as { systemInstruction: { parts: unknown[] } };
    expect(body.systemInstruction.parts).toEqual([{ text: "static" }, { text: "dynamic" }]);
  });
});
