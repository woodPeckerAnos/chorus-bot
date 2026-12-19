import { describe, expect, it } from "vitest";
import { z } from "zod";
import { FakeLlmClient } from "../fake.js";
import { ModelRouter } from "../client.js";
import type { LlmToolCall } from "../types.js";

const weatherCall: LlmToolCall = {
  id: "call-1",
  name: "weather",
  arguments: { city: "Paris" },
};

describe("FakeLlmClient", () => {
  it("consumes structured and tool-plan queues in FIFO order", async () => {
    const fake = new FakeLlmClient({
      structured: [{ value: 1 }, (request) => ({ value: request.messages.length + 10 })],
      toolPlan: [
        { toolCalls: [weatherCall] },
        () => ({ toolCalls: [], finalSummary: "no tool needed" }),
      ],
    });
    const schema = z.object({ value: z.number() });
    const base = {
      profile: "sidecar_extract",
      systemPrompt: "extract",
      schema,
      schemaName: "Extraction",
    } as const;

    await expect(fake.generateStructured({ ...base, messages: [] })).resolves.toEqual({ value: 1 });
    await expect(
      fake.generateStructured({ ...base, messages: [{ role: "user", content: "one" }] }),
    ).resolves.toEqual({ value: 11 });

    const planRequest = {
      profile: "slow_planner",
      systemPrompt: "plan",
      messages: [],
      tools: [{ name: "weather", description: "weather", inputSchema: { type: "object" } }],
    } as const;
    expect(await fake.planToolCalls(planRequest)).toEqual({ toolCalls: [weatherCall] });
    expect(await fake.planToolCalls(planRequest)).toEqual({
      toolCalls: [],
      finalSummary: "no tool needed",
    });
    expect(fake.structuredRequests).toHaveLength(2);
    expect(fake.toolPlanRequests).toHaveLength(2);
  });

  it("supports string, chunk-array and callback stream responses", async () => {
    const fake = new FakeLlmClient({
      streamChat: ["whole", ["a", "b"], (request) => [request.profile, "done"]],
    });
    const request = {
      profile: "talker_chat",
      cacheableSystemPrefix: "system",
      messages: [],
    } as const;

    const collect = async (): Promise<string[]> => {
      const chunks: string[] = [];
      for await (const chunk of fake.streamChat(request)) {
        chunks.push(chunk);
      }
      return chunks;
    };
    expect(await collect()).toEqual(["whole"]);
    expect(await collect()).toEqual(["a", "b"]);
    expect(await collect()).toEqual(["talker_chat", "done"]);
  });

  it("honors pre-aborted signals without consuming a queue", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    const fake = new FakeLlmClient({ structured: [{ value: 1 }] });
    await expect(
      fake.generateStructured({
        profile: "sidecar_extract",
        systemPrompt: "extract",
        messages: [],
        schema: z.object({ value: z.number() }),
        schemaName: "Value",
        signal: controller.signal,
      }),
    ).rejects.toThrow("stop");
    expect(fake.structuredRequests).toHaveLength(0);
  });

  it("cancels delayed work and pending stream iteration", async () => {
    const fake = new FakeLlmClient({ streamChat: [["first", "second"]], delayMs: 100 });
    const controller = new AbortController();
    const iterator = fake
      .streamChat({
        profile: "talker_chat",
        cacheableSystemPrefix: "system",
        messages: [],
        signal: controller.signal,
      })
      [Symbol.asyncIterator]();

    const pending = iterator.next();
    controller.abort(new Error("abort stream"));
    await expect(pending).rejects.toThrow("abort stream");
  });

  it("fails clearly when a response queue is empty", async () => {
    const fake = new FakeLlmClient();
    await expect(
      fake.planToolCalls({
        profile: "slow_planner",
        systemPrompt: "plan",
        messages: [],
        tools: [],
      }),
    ).rejects.toThrow("no queued tool plan");
  });
});

describe("ModelRouter", () => {
  it("constructs one client per profile with independent provider configuration", async () => {
    const configurations: string[] = [];
    const router = new ModelRouter();
    router
      .registerProvider("fake", (configuration) => {
        configurations.push(configuration.model);
        return new FakeLlmClient({ structured: [{ model: configuration.model }] });
      })
      .registerProfile("step0_fast", { provider: "fake", model: "fast-model" })
      .registerProfile("slow_planner", { provider: "fake", model: "slow-model" });

    const schema = z.object({ model: z.string() });
    const makeRequest = (profile: "step0_fast" | "slow_planner") => ({
      profile,
      systemPrompt: "extract",
      messages: [],
      schema,
      schemaName: "Routed",
    });
    await expect(router.generateStructured(makeRequest("step0_fast"))).resolves.toEqual({
      model: "fast-model",
    });
    await expect(router.generateStructured(makeRequest("slow_planner"))).resolves.toEqual({
      model: "slow-model",
    });
    expect(configurations).toEqual(["fast-model", "slow-model"]);

    // 再次路由复用同一个 profile client，不重复构造或消耗另一 profile 的队列。
    await router.generateStructured(makeRequest("step0_fast")).catch((error: unknown) => {
      expect(error).toMatchObject({ message: expect.stringContaining("no queued structured") });
    });
    expect(configurations).toHaveLength(2);
  });

  it("reports missing profile/provider configuration", () => {
    const router = new ModelRouter();
    expect(() => router.getClient("talker_chat")).toThrow("No LLM configuration");
    router.registerProfile("talker_chat", { provider: "missing", model: "model" });
    expect(() => router.getClient("talker_chat")).toThrow('No provider "missing"');
  });
});
