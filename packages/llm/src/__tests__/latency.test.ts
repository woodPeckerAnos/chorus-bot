import {
  createTurnLatencyTrace,
  getCurrentTurnTrace,
  runWithTurnTrace,
} from "@chorus-bot/contracts";
import { performance } from "node:perf_hooks";
import { describe, expect, it, vi } from "vitest";
import { FakeLlmClient } from "../fake.js";
import type { FakeStreamValue } from "../fake.js";
import { BaseLlmClient } from "../providers/base.js";
import { decodeSseData, OpenAICompatibleClient } from "../providers/openai-compatible.js";
import type {
  LlmCompletionResponse,
  LlmCompletionStreamEvent,
  StreamChatRequest,
} from "../types.js";

const request: StreamChatRequest = {
  profile: "talker_chat",
  cacheableSystemPrefix: "system",
  messages: [{ role: "user", content: "hello" }],
};

async function collect(stream: AsyncIterable<string>): Promise<string[]> {
  const chunks: string[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return chunks;
}

function streamResponse(wire: string): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(wire));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

class EmptyFirstChunkClient extends BaseLlmClient {
  public override async complete(): Promise<LlmCompletionResponse> {
    throw new Error("not used by this test");
  }

  public override async *streamCompletion(): AsyncGenerator<LlmCompletionStreamEvent> {
    yield { type: "text", text: "" };
    yield { type: "text", text: "alpha" };
    yield { type: "text", text: "beta" };
    yield { type: "done", response: { content: "alphabeta", toolCalls: [] } };
  }
}

describe("LLM turn latency tracing", () => {
  it("marks only the first non-empty BaseLlmClient content event in ALS", async () => {
    const trace = createTurnLatencyTrace("session-base", "turn-base");
    const now = vi.spyOn(performance, "now").mockReturnValueOnce(10).mockReturnValue(999);

    const chunks = await runWithTurnTrace(trace, async () =>
      collect(new EmptyFirstChunkClient().streamChat(request)),
    );

    expect(chunks).toEqual(["", "alpha", "beta"]);
    expect(trace.tLlmFirstContent).toBe(10);
    expect(trace.tLlmFirstRawSse).toBeUndefined();
    expect(now).toHaveBeenCalledTimes(1);
  });

  it("marks reasoning-only raw SSE before first content and drops reasoning from public text", async () => {
    const trace = createTurnLatencyTrace("session-openai", "turn-openai");
    const now = vi
      .spyOn(performance, "now")
      .mockReturnValueOnce(100)
      .mockReturnValueOnce(200)
      .mockReturnValue(999);
    const wire = [
      'data: {"choices":[{"delta":{"reasoning_content":"思考"}}]}\n\n',
      'data: {"choices":[{"delta":{"reasoning_content":"abc","content":"hel"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const client = new OpenAICompatibleClient({
      model: "reasoning-model",
      fetch: (async () => streamResponse(wire)) as typeof fetch,
    });

    const chunks = await runWithTurnTrace(trace, async () => collect(client.streamChat(request)));

    expect(chunks).toEqual(["hel", "lo"]);
    expect(chunks.join("")).toBe("hello");
    expect(trace.tLlmFirstRawSse).toBe(100);
    expect(trace.tLlmFirstContent).toBe(200);
    expect(trace.droppedReasoningChars).toBe(5);
    expect(now).toHaveBeenCalledTimes(2);
  });

  it("marks an SSE data event flushed only at EOF before yielding it", async () => {
    const trace = createTurnLatencyTrace("session-eof", "turn-eof");
    vi.spyOn(performance, "now").mockReturnValue(300);
    const body = streamResponse("data: first-without-empty-line").body;
    expect(body).not.toBeNull();

    const events = await runWithTurnTrace(trace, async () => {
      const values: string[] = [];
      for await (const data of decodeSseData(body as ReadableStream<Uint8Array>, undefined)) {
        expect(trace.tLlmFirstRawSse).toBe(300);
        values.push(data);
      }
      return values;
    });

    expect(events).toEqual(["first-without-empty-line"]);
  });

  it.each<readonly [string, () => FakeStreamValue, readonly string[]]>([
    ["string", () => "whole", ["whole"]],
    ["array", () => ["", "first", "second"], ["", "first", "second"]],
    [
      "async iterable",
      () => ({
        async *[Symbol.asyncIterator]() {
          yield "";
          yield "first";
          yield "second";
        },
      }),
      ["", "first", "second"],
    ],
  ])(
    "marks both FakeLlmClient timestamps before its first %s content chunk",
    async (_name, response, expected) => {
      const trace = createTurnLatencyTrace("session-fake", "turn-fake");
      const now = vi
        .spyOn(performance, "now")
        .mockReturnValueOnce(400)
        .mockReturnValueOnce(500)
        .mockReturnValue(999);
      const fake = new FakeLlmClient({ streamChat: [response()] });

      const chunks = await runWithTurnTrace(trace, async () => collect(fake.streamChat(request)));

      expect(chunks).toEqual(expected);
      expect(trace.tLlmFirstRawSse).toBe(400);
      expect(trace.tLlmFirstContent).toBe(500);
      expect(now).toHaveBeenCalledTimes(2);
    },
  );

  it("passes talker disableReasoning through streamChat to the OpenAI wire request", async () => {
    const fetchMock = vi.fn(async () => streamResponse("data: [DONE]\n\n"));
    const client = new OpenAICompatibleClient({
      model: "talker-model",
      fetch: fetchMock as typeof fetch,
    });

    expect(await collect(client.streamChat({ ...request, disableReasoning: true }))).toEqual([]);

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).toMatchObject({ stream: true, reasoning_effort: "none" });
  });

  it("is a safe no-op without an active ALS context", async () => {
    expect(getCurrentTurnTrace()).toBeUndefined();
    const client = new OpenAICompatibleClient({
      model: "no-context-model",
      fetch: (async () =>
        streamResponse(
          'data: {"choices":[{"delta":{"reasoning_content":"hidden","content":"visible"}}]}\n\ndata: [DONE]\n\n',
        )) as typeof fetch,
    });
    const fake = new FakeLlmClient({ streamChat: [["fake"]] });

    await expect(collect(client.streamChat(request))).resolves.toEqual(["visible"]);
    await expect(collect(fake.streamChat(request))).resolves.toEqual(["fake"]);
    await expect(collect(new EmptyFirstChunkClient().streamChat(request))).resolves.toEqual([
      "",
      "alpha",
      "beta",
    ]);
  });
});
