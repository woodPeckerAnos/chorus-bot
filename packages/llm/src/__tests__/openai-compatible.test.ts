import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createTurnLatencyTrace, runWithTurnTrace } from "@chorus-bot/contracts";
import { StructuredOutputError } from "../errors.js";
import { OpenAICompatibleClient } from "../providers/openai-compatible.js";
import type { LlmCompletionStreamEvent, LlmStreamDelta, StreamChatRequest } from "../types.js";

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function streamResponse(chunks: readonly Uint8Array[]): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

const streamRequest: StreamChatRequest = {
  profile: "talker_chat",
  cacheableSystemPrefix: "static instructions",
  dynamicSystemContext: "current context",
  cacheableSystemPrefixMetadata: { cache_control: { type: "ephemeral" } },
  dynamicSystemContextMetadata: { "x-cache-scope": "turn" },
  messages: [{ role: "user", content: "hello" }],
  temperature: 0.2,
  maxOutputTokens: 128,
};

describe("OpenAICompatibleClient", () => {
  it("generates validated structured output and maps request options", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        choices: [
          {
            message: {
              content: '```json\n{"city":"Paris","days":2}\n```',
              tool_calls: [],
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      }),
    );
    const client = new OpenAICompatibleClient({
      model: "test-model",
      baseUrl: "https://llm.example/v1/",
      apiKey: "secret",
      fetch: fetchMock as typeof fetch,
    });

    const result = await client.generateStructured({
      profile: "sidecar_extract",
      systemPrompt: "Extract a trip",
      messages: [{ role: "user", content: "Paris for two days" }],
      schema: z.object({ city: z.string(), days: z.number() }),
      schemaName: "Trip",
      maxOutputTokens: 64,
      disableReasoning: true,
    });
    expect(result).toEqual({ city: "Paris", days: 2 });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://llm.example/v1/chat/completions");
    expect(init.headers).toMatchObject({ authorization: "Bearer secret" });
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).toMatchObject({
      model: "test-model",
      max_tokens: 64,
      response_format: { type: "json_object" },
      reasoning_effort: "none",
    });
  });

  it("surfaces malformed structured JSON without an implicit retry", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        choices: [
          {
            message: { content: 'prefix {"city":"Paris", trailing', tool_calls: [] },
            finish_reason: "stop",
          },
        ],
      }),
    );
    const client = new OpenAICompatibleClient({
      model: "test-model",
      fetch: fetchMock as typeof fetch,
    });

    await expect(
      client.generateStructured({
        profile: "step0_fast",
        systemPrompt: "Extract a city",
        messages: [],
        schema: z.object({ city: z.string() }),
        schemaName: "City",
      }),
    ).rejects.toBeInstanceOf(StructuredOutputError);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({
      response_format: { type: "json_object" },
    });
  });

  it("maps tool definitions and parses non-streaming tool calls", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        choices: [
          {
            message: {
              content: "Checking weather",
              tool_calls: [
                {
                  id: "call-weather",
                  type: "function",
                  function: { name: "weather", arguments: '{"city":"Paris","days":2}' },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      }),
    );
    const client = new OpenAICompatibleClient({
      model: "planner",
      fetch: fetchMock as typeof fetch,
    });
    const response = await client.planToolCalls({
      profile: "slow_planner",
      systemPrompt: "Plan tools",
      messages: [{ role: "user", content: "Weather?" }],
      tools: [
        {
          name: "weather",
          description: "Read weather",
          inputSchema: { type: "object", properties: { city: { type: "string" } } },
        },
      ],
    });
    expect(response).toEqual({
      finalSummary: "Checking weather",
      toolCalls: [{ id: "call-weather", name: "weather", arguments: { city: "Paris", days: 2 } }],
    });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(init.body as string) as {
      tools: Array<{ function: { parameters: unknown } }>;
      tool_choice: string;
    };
    expect(body.tool_choice).toBe("auto");
    expect(body.tools[0]?.function.parameters).toMatchObject({ type: "object" });
  });

  it("decodes split SSE chunks, assembles fragmented tool calls and preserves cache metadata", async () => {
    const encoder = new TextEncoder();
    const wire = [
      'data: {"choices":[{"delta":{"content":"hel"},"finish_reason":null}]}\r\n\r\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","type":"function","function":{"name":"weather","arguments":"{\\"city\\":\\"Par"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"lo","tool_calls":[{"index":0,"function":{"arguments":"is\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":5,"total_tokens":12}}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const bytes = encoder.encode(wire);
    // 非协议边界切分，覆盖跨 chunk 的 JSON、CRLF 和 SSE 空行。
    const chunks = [
      bytes.slice(0, 17),
      bytes.slice(17, 83),
      bytes.slice(83, 181),
      bytes.slice(181),
    ];
    const fetchMock = vi.fn(async () => streamResponse(chunks));
    const client = new OpenAICompatibleClient({
      model: "streamer",
      fetch: fetchMock as typeof fetch,
    });
    const events: LlmCompletionStreamEvent[] = [];
    for await (const event of client.streamCompletion(streamRequest)) {
      events.push(event);
    }

    expect(events.slice(0, 2)).toEqual([
      { type: "text", text: "hel" },
      { type: "text", text: "lo" },
    ]);
    expect(events[2]).toEqual({
      type: "tool_call",
      toolCall: { id: "call-1", name: "weather", arguments: { city: "Paris" } },
    });
    expect(events[3]).toMatchObject({
      type: "done",
      response: {
        content: "hello",
        finishReason: "tool_calls",
        usage: { inputTokens: 7, outputTokens: 5, totalTokens: 12 },
      },
    });

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(init.body as string) as {
      messages: Array<Record<string, unknown>>;
      stream: boolean;
    };
    expect(body.stream).toBe(true);
    expect(body.messages).toEqual([
      {
        cache_control: { type: "ephemeral" },
        role: "system",
        content: "static instructions",
      },
      { "x-cache-scope": "turn", role: "system", content: "current context" },
      { role: "user", content: "hello" },
    ]);
  });

  it("projects a completion stream to public text chunks", async () => {
    const encoder = new TextEncoder();
    const fetchMock = vi.fn(async () =>
      streamResponse([
        encoder.encode(
          'data: {"choices":[{"delta":{"content":"one"}}]}\n\ndata: {"choices":[{"delta":{"content":" two"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        ),
      ]),
    );
    const client = new OpenAICompatibleClient({
      model: "streamer",
      fetch: fetchMock as typeof fetch,
    });
    const chunks: string[] = [];
    for await (const chunk of client.streamChat(streamRequest)) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual(["one", " two"]);
  });

  it("aborts a pending stream read and cancels the body reader", async () => {
    const encoder = new TextEncoder();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"first"}}]}\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const client = new OpenAICompatibleClient({
      model: "streamer",
      fetch: (async () => new Response(body)) as typeof fetch,
    });
    const controller = new AbortController();
    const iterator = client
      .streamChat({ ...streamRequest, signal: controller.signal })
      [Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({ done: false, value: "first" });
    const pending = iterator.next();
    controller.abort(new Error("stop streaming"));
    await expect(pending).rejects.toThrow("stop streaming");
    expect(cancelled).toBe(true);
  });

  it("includes HTTP status and response body in provider errors", async () => {
    const client = new OpenAICompatibleClient({
      model: "broken",
      fetch: (async () =>
        new Response("upstream detail", { status: 429, statusText: "Too Many" })) as typeof fetch,
    });
    await expect(
      client.planToolCalls({
        profile: "slow_planner",
        systemPrompt: "plan",
        messages: [],
        tools: [],
      }),
    ).rejects.toMatchObject({ status: 429, responseBody: "upstream detail" });
  });

  it("parses DeepSeek prompt_cache_hit_tokens and OpenAI prompt_tokens_details.cached_tokens", async () => {
    const deepseekEvents: unknown[] = [];
    const deepseekClient = new OpenAICompatibleClient({
      model: "deepseek-flash",
      onUsage: (event) => deepseekEvents.push(event),
      fetch: (async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
            usage: {
              prompt_tokens: 2000,
              completion_tokens: 50,
              total_tokens: 2050,
              prompt_cache_hit_tokens: 1600,
              prompt_cache_miss_tokens: 400,
            },
          }),
          { headers: { "content-type": "application/json" } },
        )) as typeof fetch,
    });
    const perRequestUsage: unknown[] = [];
    const dsResp = await deepseekClient.complete({
      profile: "talker_chat",
      messages: [{ role: "user", content: "hi" }],
      onUsage: (usage) => perRequestUsage.push(usage),
    });
    expect(dsResp.usage).toEqual({
      inputTokens: 2000,
      outputTokens: 50,
      totalTokens: 2050,
      cachedPromptTokens: 1600,
    });
    expect(perRequestUsage).toEqual([dsResp.usage]);
    expect(deepseekEvents).toHaveLength(1);

    const openAIClient = new OpenAICompatibleClient({
      model: "gpt-4o-mini",
      fetch: (async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
            usage: {
              prompt_tokens: 1500,
              completion_tokens: 30,
              total_tokens: 1530,
              prompt_tokens_details: { cached_tokens: 1200 },
            },
          }),
          { headers: { "content-type": "application/json" } },
        )) as typeof fetch,
    });
    const oaiResp = await openAIClient.complete({
      profile: "talker_chat",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(oaiResp.usage).toEqual({
      inputTokens: 1500,
      outputTokens: 30,
      totalTokens: 1530,
      cachedPromptTokens: 1200,
    });
  });

  it("propagates streaming usage with cachedPromptTokens to onUsage observer", async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'));
        controller.enqueue(
          encoder.encode(
            'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":10,"total_tokens":1010,"prompt_cache_hit_tokens":750}}\n\n',
          ),
        );
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    const observed: unknown[] = [];
    const client = new OpenAICompatibleClient({
      model: "deepseek-flash",
      onUsage: (event) => observed.push(event),
      fetch: (async () => new Response(body)) as typeof fetch,
    });
    let text = "";
    const reqObserved: unknown[] = [];
    for await (const chunk of client.streamChat({
      ...streamRequest,
      onUsage: (u) => reqObserved.push(u),
    })) {
      text += chunk;
    }
    expect(text).toBe("hello");
    expect(reqObserved).toEqual([
      { inputTokens: 1000, outputTokens: 10, totalTokens: 1010, cachedPromptTokens: 750 },
    ]);
    expect(observed).toHaveLength(1);
  });

  it("supports delta.reasoning_content, delta.reasoning and cross-chunk inline <think>...</think> tags", async () => {
    const encoder = new TextEncoder();
    // 覆盖三类常见推理流协议：
    // 1. DeepSeek/Volcengine 的 delta.reasoning_content（含双字段镜像去重）
    // 2. OpenRouter/vLLM/Ollama 的 delta.reasoning
    // 3. 正文内嵌 <think>...</think> 且标签被任意切在 chunk 边界，以及普通 '<' 误触保护与多段思考块
    const chunks = [
      'data: {"choices":[{"delta":{"reasoning_content":"step-a","reasoning":"step-a"}}]}\n\n',
      'data: {"choices":[{"delta":{"reasoning":" step-b"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"<thi"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"nk>inline-1</th"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"ink>答案: a <"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":" b <THINK>inline-2</THINK> 结束<"}}]}\n\n',
      "data: [DONE]\n\n",
    ].map((line) => encoder.encode(line));

    const client = new OpenAICompatibleClient({
      model: "reasoning-model",
      fetch: (async () => streamResponse(chunks)) as typeof fetch,
    });

    const deltas: LlmStreamDelta[] = [];
    for await (const delta of client.streamChatEvents({
      ...streamRequest,
      disableReasoning: false,
    })) {
      deltas.push(delta);
    }

    const thought = deltas
      .filter((item) => item.type === "thought")
      .map((item) => item.text)
      .join("");
    const speech = deltas
      .filter((item) => item.type === "speech")
      .map((item) => item.text)
      .join("");

    expect(thought).toBe("step-a step-binline-1inline-2");
    expect(speech).toBe("答案: a < b  结束<");
  });

  it("keeps unclosed <think> content on the thought track and drops all reasoning when disableReasoning=true", async () => {
    const encoder = new TextEncoder();
    const makeBody = () =>
      streamResponse(
        [
          'data: {"choices":[{"delta":{"reasoning":"r1"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"正文前<think>未闭合思考"}}]}\n\n',
          "data: [DONE]\n\n",
        ].map((line) => encoder.encode(line)),
      );

    const client = new OpenAICompatibleClient({
      model: "reasoning-model",
      fetch: (async () => makeBody()) as typeof fetch,
    });

    // 启用推理流时：未闭合 <think> 尾部仍停留在 thought 轨，绝不泄露进正文 speech。
    const enabled: LlmStreamDelta[] = [];
    for await (const delta of client.streamChatEvents({
      ...streamRequest,
      disableReasoning: false,
    })) {
      enabled.push(delta);
    }
    expect(
      enabled
        .filter((d) => d.type === "thought")
        .map((d) => d.text)
        .join(""),
    ).toBe("r1未闭合思考");
    expect(
      enabled
        .filter((d) => d.type === "speech")
        .map((d) => d.text)
        .join(""),
    ).toBe("正文前");

    // 禁用推理流时：全部三类思考格式均被剥离并计入 droppedReasoningChars，正文保持纯净。
    const trace = createTurnLatencyTrace("s-reason", "t-reason");
    const suppressed: LlmStreamDelta[] = [];
    await runWithTurnTrace(trace, async () => {
      for await (const delta of client.streamChatEvents({
        ...streamRequest,
        disableReasoning: true,
      })) {
        suppressed.push(delta);
      }
    });
    expect(suppressed.filter((d) => d.type === "thought")).toEqual([]);
    expect(
      suppressed
        .filter((d) => d.type === "speech")
        .map((d) => d.text)
        .join(""),
    ).toBe("正文前");
    expect(trace.droppedReasoningChars).toBe("r1未闭合思考".length);
  });
});
