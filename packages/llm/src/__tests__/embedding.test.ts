import { describe, expect, it, vi } from "vitest";
import {
  dotProduct,
  FakeLlmClient,
  l2Normalize,
  LlmError,
  LlmProviderError,
  ModelRouter,
  OpenAICompatibleClient,
  openAICompatibleProvider,
} from "../index.js";

describe("l2Normalize & dotProduct", () => {
  it("normalizes arbitrary vectors to unit L2 norm in Float32Array", () => {
    const normalized = l2Normalize([3, 4, 0]);
    expect(normalized).toBeInstanceOf(Float32Array);
    expect(normalized).toHaveLength(3);
    expect(normalized[0]).toBeCloseTo(0.6, 5);
    expect(normalized[1]).toBeCloseTo(0.8, 5);
    expect(normalized[2]).toBeCloseTo(0, 5);
    expect(dotProduct(normalized, normalized)).toBeCloseTo(1, 5);
  });

  it("handles zero vector without NaN and rejects non-finite values", () => {
    const zero = l2Normalize([0, 0, 0]);
    expect(Array.from(zero)).toEqual([0, 0, 0]);
    expect(() => l2Normalize([1, Number.NaN])).toThrow(LlmProviderError);
    expect(() => l2Normalize([1, Number.POSITIVE_INFINITY])).toThrow(LlmProviderError);
  });

  it("rejects dotProduct on mismatched dimensions", () => {
    expect(() => dotProduct(new Float32Array([1, 0]), new Float32Array([1, 0, 0]))).toThrow(
      RangeError,
    );
  });
});

describe("OpenAICompatibleClient.embed", () => {
  it("calls /embeddings, sorts by index, and returns L2-normalized Float32Arrays", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};
    let capturedAuth = "";

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedAuth = new Headers(init?.headers).get("authorization") ?? "";
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          object: "list",
          model: "text-embedding-3-small",
          data: [
            { index: 1, embedding: [0, 5, 12] },
            { index: 0, embedding: [3, 4, 0] },
          ],
          usage: { prompt_tokens: 12, total_tokens: 12 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const client = new OpenAICompatibleClient({
      model: "text-embedding-3-small",
      baseUrl: "https://embed.example.com/v1/",
      apiKey: "sk-embed-test",
      dimensions: 3,
      fetch: mockFetch,
    });

    expect(client.isEmbeddingConfigured()).toBe(true);
    const result = await client.embed({ input: ["alpha", "beta"] });

    expect(capturedUrl).toBe("https://embed.example.com/v1/embeddings");
    expect(capturedAuth).toBe("Bearer sk-embed-test");
    expect(capturedBody).toEqual({
      model: "text-embedding-3-small",
      input: ["alpha", "beta"],
      dimensions: 3,
    });
    expect(result.model).toBe("text-embedding-3-small");
    expect(result.dimensions).toBe(3);
    expect(result.embeddings).toHaveLength(2);
    expect(result.embeddings[0]?.[0]).toBeCloseTo(3 / 5, 5);
    expect(result.embeddings[0]?.[1]).toBeCloseTo(4 / 5, 5);
    expect(result.embeddings[1]?.[1]).toBeCloseTo(5 / 13, 5);
    expect(result.embeddings[1]?.[2]).toBeCloseTo(12 / 13, 5);
    expect(result.usage?.totalTokens).toBe(12);
  });

  it("reports isEmbeddingConfigured() = false when apiKey is missing or blank", () => {
    const noKey = new OpenAICompatibleClient({ model: "text-embedding-3-small" });
    const blankKey = new OpenAICompatibleClient({ model: "text-embedding-3-small", apiKey: "   " });
    expect(noKey.isEmbeddingConfigured()).toBe(false);
    expect(blankKey.isEmbeddingConfigured()).toBe(false);
  });

  it("aborts immediately when AbortSignal is aborted or timeoutMs expires", async () => {
    const preAborted = new AbortController();
    preAborted.abort(new Error("user cancelled"));
    const fetchSpy = vi.fn<typeof globalThis.fetch>();
    const client = new OpenAICompatibleClient({
      model: "text-embedding-3-small",
      apiKey: "sk-test",
      fetch: fetchSpy,
    });

    await expect(client.embed({ input: "hello", signal: preAborted.signal })).rejects.toThrow(
      "user cancelled",
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    const hangingClient = new OpenAICompatibleClient({
      model: "text-embedding-3-small",
      apiKey: "sk-test",
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason ?? new Error("aborted")),
          );
        }),
    });

    await expect(hangingClient.embed({ input: "slow", timeoutMs: 25 })).rejects.toThrow(
      "timed out",
    );
  });

  it("throws LlmProviderError on HTTP error or invalid JSON payload", async () => {
    const httpErrorClient = new OpenAICompatibleClient({
      model: "text-embedding-3-small",
      apiKey: "sk-test",
      fetch: async () =>
        new Response("rate limited", { status: 429, statusText: "Too Many Requests" }),
    });
    await expect(httpErrorClient.embed({ input: "hello" })).rejects.toMatchObject({
      name: "LlmProviderError",
      status: 429,
      responseBody: "rate limited",
    });

    const badJsonClient = new OpenAICompatibleClient({
      model: "text-embedding-3-small",
      apiKey: "sk-test",
      fetch: async () => new Response("not-json", { status: 200 }),
    });
    await expect(badJsonClient.embed({ input: "hello" })).rejects.toThrow(LlmProviderError);
  });
});

describe("ModelRouter & FakeLlmClient embedding routing", () => {
  it("reports isEmbeddingConfigured() = false until memory_embed is registered with a key", async () => {
    const router = new ModelRouter().registerProvider(
      "openai_compatible",
      openAICompatibleProvider,
    );
    expect(router.isEmbeddingConfigured()).toBe(false);
    await expect(router.embed({ input: "hi" })).rejects.toThrow(LlmError);

    router.registerProfile("memory_embed", {
      provider: "openai_compatible",
      model: "text-embedding-3-small",
    });
    expect(router.isEmbeddingConfigured()).toBe(false);

    const fake = new FakeLlmClient({
      embedModel: "test-embed",
      onEmbed: () => [[1, 1]],
    });
    router.registerClient("memory_embed", fake);
    expect(router.isEmbeddingConfigured()).toBe(true);

    const res = await router.embed({ input: "hello" });
    expect(res.model).toBe("test-embed");
    expect(res.dimensions).toBe(2);
    expect(res.embeddings[0]?.[0]).toBeCloseTo(Math.SQRT1_2, 5);
  });
});
