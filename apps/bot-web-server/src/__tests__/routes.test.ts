import { EffectScope, type CapabilitiesStatusSummary, type MindState } from "@chorus-bot/contracts";
import { describe, expect, it, vi } from "vitest";
import { EventBus } from "../event-bus.js";
import type { ResolvedProfile } from "../model-router.js";
import type { LlmStatus, ReloadOutcome } from "../reloadable-router.js";
import { createHttpApp, type WebBot } from "../routes.js";

const profiles: readonly ResolvedProfile[] = [
  {
    profile: "talker_chat",
    provider: "openai",
    model: "deepseek-flash",
    apiKeyEnv: "CHORUS_LLM_API_KEY",
    baseUrlEnv: "CHORUS_LLM_BASE_URL",
    baseUrl: "https://api.deepseek.com",
  },
];

const llmStatus: LlmStatus = {
  profiles,
  source: "/repo/config/models.yaml",
  loadedAt: "2026-12-11T14:00:00.000Z",
  reloadError: null,
  watching: true,
};

const mindState: MindState = {
  sessionId: "s1",
  stateVersion: 3,
  updatedAt: "2026-12-11T14:00:00.000Z",
  emotionalState: {},
  recalledMemories: [],
  priorityDirectives: [],
  pragmaticTelemetry: [],
  verifiedFacts: ["已确认事实"],
  pendingSparks: [],
  passthroughSlots: {},
};

const capabilitiesStatus: CapabilitiesStatusSummary = {
  total: 2,
  healthy: 1,
  degraded: 1,
  disabled: 0,
  lastReloadAt: "2026-12-11T14:00:00.000Z",
  items: [
    {
      capId: "realtime_search",
      domain: "信息检索",
      transportType: "mcp_streamable_http",
      state: "HEALTHY",
      enabled: true,
      requiredEnvVars: ["TAVILY_API_KEY"],
      missingEnvVars: [],
      exposedTools: ["tavily_search"],
      latencyMs: 42,
      lastCheckedAt: "2026-12-11T14:00:00.000Z",
    },
    {
      capId: "creative_image_gen",
      domain: "图像创作",
      transportType: "mcp_stdio",
      state: "DEGRADED",
      enabled: true,
      requiredEnvVars: ["REPLICATE_API_TOKEN"],
      missingEnvVars: ["REPLICATE_API_TOKEN"],
      exposedTools: [],
      lastCheckedAt: "2026-12-11T14:00:00.000Z",
      error: "缺少环境变量: REPLICATE_API_TOKEN",
    },
  ],
};

interface StubOptions {
  readonly reload?: () => Promise<ReloadOutcome>;
  readonly reloadCapabilities?: WebBot["reloadCapabilities"];
  readonly read?: WebBot["artifacts"]["read"];
  readonly enqueue?: WebBot["ingress"]["enqueue"];
  readonly submitGatewayTurn?: WebBot["submitGatewayTurn"];
  readonly bargeIn?: WebBot["bargeIn"];
  readonly defaultCoalesceMs?: number;
}

/** 路由只依赖这些能力面；其余成员在测试中不会被触达。 */
function stubBot(options: StubOptions = {}): WebBot {
  const enqueue = options.enqueue ?? vi.fn(() => ({ messageId: "message-1" }));
  const submitGatewayTurn =
    options.submitGatewayTurn ??
    vi.fn(async (params) => ({
      duplicated: false,
      turnId: params.turnId ?? "turn-1",
      status: "ACTIVE" as const,
    }));
  const bargeIn = options.bargeIn ?? vi.fn(async () => undefined);
  const reloadCapabilities =
    options.reloadCapabilities ?? vi.fn(async () => ({ ok: true, changed: true }));
  const read = options.read ?? vi.fn(async () => null);
  // 真实的作用域树：SSE 连接派生自 sessionsScope，/api/debug/scopes 读 rootScope。
  const rootScope = new EffectScope("app:bot-web");
  const sessionsScope = rootScope.fork("sessions");
  return {
    bus: new EventBus(),
    rootScope,
    sessionsScope,
    sessions: {
      ensure: (sessionId: string) => ({
        sessionId,
        createdAt: "2026-12-11T14:00:00.000Z",
        updatedAt: "2026-12-11T14:00:00.000Z",
        lastActivity: Date.now(),
      }),
      touch: () => undefined,
      list: () => [],
    },
    llm: {
      status: () => llmStatus,
      reload: options.reload ?? (async () => ({ ok: true, changed: true, profiles })),
    },
    mindStates: { get: async () => mindState },
    eventLog: { replay: async () => [] },
    workers: { listActiveActions: () => [{ actionId: "a1", capId: "realtime_search" }] },
    submitGatewayTurn,
    bargeIn,
    executive: {
      enqueueEvent: vi.fn(),
      getSessionState: vi.fn(() => ({ status: "SLEEP" })),
    },
    jobs: {
      listJobs: vi.fn(() => []),
      cancelJob: vi.fn(async () => true),
    },
    registry: {
      getSpec: (capId: string) => ({
        capId,
        domain: capId === "realtime_search" ? "信息检索" : "图像创作",
        summaryForRouter: `${capId} 摘要`,
        latencyTier: "MEDIUM",
        defaultPosture: "BRIDGE",
        holdFallbackMs: 1800,
        enabled: true,
        transport: {
          type: "mcp_streamable_http",
          endpoint: "https://mcp.example.test/mcp",
          headers: { Authorization: "Bearer super-secret-value" },
          allowedTools: ["tavily_search"],
        },
        executionPolicy: {
          timeoutMs: 12_000,
          cancellable: true,
          maxRetries: 0,
          stepCheckpoint: false,
        },
        projectionRule: {
          targetSlot: "verified_facts",
          maxSummaryTokens: 150,
          storeArtifact: false,
          passthroughFields: [],
        },
      }),
    },
    artifacts: { save: vi.fn(), read },
    ingress: { defaultCoalesceMs: options.defaultCoalesceMs ?? 900, enqueue },
    capabilitiesStatus: () => capabilitiesStatus,
    reloadCapabilities,
  } as unknown as WebBot;
}

function firstFrame(response: Response, timeoutMs: number): Promise<string> {
  const reader = response.body!.getReader();
  const timeout = new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error(`首帧超过 ${timeoutMs}ms 未到达`)), timeoutMs);
  });
  return Promise.race([reader.read(), timeout]).then((result) => {
    if (result.done) throw new Error("流在首帧之前结束");
    void reader.cancel();
    return new TextDecoder().decode(result.value);
  });
}

/** 读到达指定具名事件为止的 SSE 文本（首帧心跳由调用方自行消费）。 */
async function readUntilEvent(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  eventName: string,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for (let attempt = 0; attempt < 20 && !text.includes(`event: ${eventName}`); attempt += 1) {
    const chunk = await reader.read();
    if (chunk.done) break;
    text += decoder.decode(chunk.value);
  }
  return text;
}

describe("GET /api/health", () => {
  it("按 profile 报告实际解析结果与热重载状态，并附带能力健康摘要", async () => {
    const app = createHttpApp(stubBot());
    const response = await app.request("/api/health");

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      ok: true,
      llmConfigured: true,
      embeddingStatus: "literal_fallback",
      runtimeState: "DEGRADED_RUNTIME",
      degradedReasons: ["embedding:literal_fallback", "capability:creative_image_gen:DEGRADED"],
      llm: llmStatus,
      capabilities: capabilitiesStatus,
    });
    expect(JSON.stringify(body)).not.toContain("sk-");
    expect(JSON.stringify(body)).not.toContain("super-secret-value");
  });
});

describe("POST /api/llm/reload", () => {
  it("重载成功时返回新路由状态", async () => {
    const reload = vi.fn(async () => ({ ok: true, changed: true, profiles }) as const);
    const app = createHttpApp(stubBot({ reload }));
    const response = await app.request("/api/llm/reload", { method: "POST" });

    expect(response.status).toBe(200);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(await response.json()).toEqual({ ok: true, changed: true, llm: llmStatus });
  });

  it("重载失败时返回 422、原因与旧路由状态", async () => {
    const reload = vi.fn(
      async () =>
        ({
          ok: false,
          error: "LLM 配置无效：talker_chat：环境变量 CHORUS_LLM_BASE_URL 未设置或为空",
        }) as const,
    );
    const app = createHttpApp(stubBot({ reload }));
    const response = await app.request("/api/llm/reload", { method: "POST" });

    expect(response.status).toBe(422);
    const body = (await response.json()) as { error: string; hint: string; llm: LlmStatus };
    expect(body.error).toContain("CHORUS_LLM_BASE_URL");
    expect(body.hint).toContain("已保留旧路由");
    expect(body.llm).toEqual(llmStatus);
  });
});

describe("GET /api/capabilities", () => {
  it("返回全部已配置能力，并合并健康快照与安全摘要字段", async () => {
    const app = createHttpApp(stubBot());
    const response = await app.request("/api/capabilities");

    expect(response.status).toBe(200);
    const body = (await response.json()) as { capabilities: Record<string, unknown>[] };
    expect(body.capabilities).toHaveLength(2);
    expect(body.capabilities[0]).toEqual({
      capId: "realtime_search",
      domain: "信息检索",
      summaryForRouter: "realtime_search 摘要",
      latencyTier: "MEDIUM",
      defaultPosture: "BRIDGE",
      transportType: "mcp_streamable_http",
      cancellable: true,
      timeoutMs: 12_000,
      state: "HEALTHY",
      enabled: true,
      requiredEnvVars: ["TAVILY_API_KEY"],
      missingEnvVars: [],
      exposedTools: ["tavily_search"],
      latencyMs: 42,
      lastCheckedAt: "2026-12-11T14:00:00.000Z",
    });
    expect(body.capabilities[1]).toMatchObject({
      capId: "creative_image_gen",
      state: "DEGRADED",
      missingEnvVars: ["REPLICATE_API_TOKEN"],
      error: "缺少环境变量: REPLICATE_API_TOKEN",
    });
    // 面板数据绝不能带出 transport 里的密钥。
    expect(JSON.stringify(body)).not.toContain("super-secret-value");
  });
});

describe("POST /api/capabilities/reload", () => {
  it("成功时返回 200、changed 与最新能力清单", async () => {
    const reloadCapabilities = vi.fn(async () => ({ ok: true, changed: true }));
    const app = createHttpApp(stubBot({ reloadCapabilities }));
    const response = await app.request("/api/capabilities/reload", { method: "POST" });

    expect(response.status).toBe(200);
    expect(reloadCapabilities).toHaveBeenCalledTimes(1);
    const body = (await response.json()) as {
      ok: boolean;
      changed: boolean;
      capabilities: unknown[];
    };
    expect(body.ok).toBe(true);
    expect(body.changed).toBe(true);
    expect(body.capabilities).toHaveLength(2);
  });

  it("校验失败时返回 422、原因、提示与仍然生效的旧能力清单", async () => {
    const reloadCapabilities = vi.fn(async () => ({
      ok: false,
      error: "capabilities.yaml 解析失败",
    }));
    const app = createHttpApp(stubBot({ reloadCapabilities }));
    const response = await app.request("/api/capabilities/reload", { method: "POST" });

    expect(response.status).toBe(422);
    const body = (await response.json()) as {
      error: string;
      hint: string;
      capabilities: Record<string, unknown>[];
    };
    expect(body.error).toContain("capabilities.yaml");
    expect(body.hint).toContain("已保留旧配置与旧连接");
    expect(body.capabilities.map((item) => item["capId"])).toEqual([
      "realtime_search",
      "creative_image_gen",
    ]);
  });
});

describe("GET /api/artifacts/:id", () => {
  it("返回原始二进制、Content-Type 与私有缓存头", async () => {
    const bytes = Uint8Array.from([137, 80, 78, 71]);
    const read = vi.fn(async () => ({ bytes, mimeType: "image/png" }));
    const app = createHttpApp(stubBot({ read }));
    const response = await app.request("/api/artifacts/abc-123_XYZ");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toBe("private, max-age=3600");
    expect(read).toHaveBeenCalledWith("abc-123_XYZ");
    expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual([137, 80, 78, 71]);
  });

  it("产物不存在时返回 404", async () => {
    const app = createHttpApp(stubBot({ read: vi.fn(async () => null) }));
    const response = await app.request("/api/artifacts/missing");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "产物不存在" });
  });

  it.each(["..%2Fsecret", "%2E%2E%2Fsecret", "abc.def", "abc%20def", "a%5Cb"])(
    "路径穿越与非法字符被拒绝且不触达存储层：%s",
    async (rawId) => {
      const read = vi.fn(async () => null);
      const app = createHttpApp(stubBot({ read }));
      const response = await app.request(`/api/artifacts/${rawId}`);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "artifactId 非法" });
      expect(read).not.toHaveBeenCalled();
    },
  );
});

describe("POST /api/sessions/:id/messages", () => {
  it("默认聚合窗下立即返回 202，并把消息交给 ingress", async () => {
    const enqueue = vi.fn(() => ({ messageId: "message-9" }));
    const submitGatewayTurn = vi.fn();
    const app = createHttpApp(
      stubBot({
        enqueue,
        submitGatewayTurn: submitGatewayTurn as unknown as WebBot["submitGatewayTurn"],
      }),
    );
    const response = await app.request("/api/sessions/s1/messages", {
      method: "POST",
      body: JSON.stringify({ text: "  你好  " }),
    });

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({
      accepted: true,
      coalesced: true,
      coalesceMs: 900,
      messageId: "message-9",
    });
    expect(enqueue).toHaveBeenCalledWith({
      sessionId: "s1",
      text: "你好",
      modality: "text",
      coalesceMs: 900,
    });
    expect(submitGatewayTurn).not.toHaveBeenCalled();
  });

  it("显式 coalesceMs 覆盖默认值，非法值回退到默认值", async () => {
    const enqueue = vi.fn(() => ({ messageId: "message-1" }));
    const app = createHttpApp(stubBot({ enqueue, defaultCoalesceMs: 900 }));

    const custom = await app.request("/api/sessions/s1/messages", {
      method: "POST",
      body: JSON.stringify({ text: "a", coalesceMs: 300 }),
    });
    expect(custom.status).toBe(202);
    expect(((await custom.json()) as { coalesceMs: number }).coalesceMs).toBe(300);

    const invalid = await app.request("/api/sessions/s1/messages", {
      method: "POST",
      body: JSON.stringify({ text: "b", coalesceMs: "fast" }),
    });
    expect(invalid.status).toBe(202);
    expect(((await invalid.json()) as { coalesceMs: number }).coalesceMs).toBe(900);
  });

  it("coalesceMs 为 0 时走 submitGatewayTurn 并返回 200", async () => {
    const submitGatewayTurn = vi.fn(async (params: { turnId?: string }) => ({
      duplicated: false,
      turnId: params.turnId ?? "turn-1",
      status: "ACTIVE" as const,
    }));
    const enqueue = vi.fn();
    const app = createHttpApp(
      stubBot({
        enqueue,
        submitGatewayTurn: submitGatewayTurn as unknown as WebBot["submitGatewayTurn"],
      }),
    );
    const response = await app.request("/api/sessions/s1/messages", {
      method: "POST",
      body: JSON.stringify({ text: "查一下金价", coalesceMs: 0 }),
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as { turnId: string; status: unknown; duplicated: boolean };
    expect(body.status).toBe("ACTIVE");
    expect(body.duplicated).toBe(false);
    expect(submitGatewayTurn).toHaveBeenCalledWith({
      sessionId: "s1",
      turnId: body.turnId,
      userText: "查一下金价",
    });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("空文本返回 400，同步路径失败返回 502 与提示", async () => {
    const empty = await createHttpApp(stubBot()).request("/api/sessions/s1/messages", {
      method: "POST",
      body: JSON.stringify({ text: "   " }),
    });
    expect(empty.status).toBe(400);

    const failing = createHttpApp(
      stubBot({
        submitGatewayTurn: (async () => {
          throw new Error("upstream down");
        }) as unknown as WebBot["submitGatewayTurn"],
      }),
    );
    const response = await failing.request("/api/sessions/s1/messages", {
      method: "POST",
      body: JSON.stringify({ text: "hi", coalesceMs: 0 }),
    });
    expect(response.status).toBe(502);
    const body = (await response.json()) as { error: string; hint: string };
    expect(body.error).toContain("upstream down");
    expect(body.hint).toContain("CHORUS_LLM_API_KEY");
  });
});

describe("POST /api/sessions/:id/barge-in", () => {
  it("把渠道实际已播文本透传给表达层", async () => {
    const bargeIn = vi.fn(async () => undefined);
    const app = createHttpApp(stubBot({ bargeIn }));
    const response = await app.request("/api/sessions/s1/barge-in", {
      method: "POST",
      body: JSON.stringify({ actualSpokenText: "只播出前半句" }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(bargeIn).toHaveBeenCalledWith("s1", "只播出前半句");
  });

  it("未传 actualSpokenText 时回退到服务端缓冲", async () => {
    const bargeIn = vi.fn(async () => undefined);
    const app = createHttpApp(stubBot({ bargeIn }));
    const response = await app.request("/api/sessions/s1/barge-in", {
      method: "POST",
      body: "{}",
    });

    expect(response.status).toBe(200);
    expect(bargeIn).toHaveBeenCalledWith("s1", undefined);
  });
});

describe("GET /api/stream", () => {
  it("连接后立即写出首帧心跳", async () => {
    const app = createHttpApp(stubBot());
    const response = await app.request("/api/stream?sessionId=s1");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    // 回归点：首帧必须远早于 3s 心跳周期，否则开发代理会一直缓冲响应头。
    await expect(firstFrame(response, 500)).resolves.toContain("event: heartbeat");
  });

  it("首帧心跳之后紧接 snapshot，消除连流与拉状态的竞态窗口", async () => {
    const app = createHttpApp(stubBot());
    const response = await app.request("/api/stream?sessionId=s1");
    const reader = response.body!.getReader();

    await reader.read(); // 首帧心跳
    const text = await readUntilEvent(reader, "snapshot");
    await reader.cancel();

    expect(text).toContain("event: snapshot");
    const payload = JSON.parse(text.split("data: ")[1]?.split("\n")[0] ?? "{}") as {
      type: string;
      sessionId: string;
      stateVersion: number;
      mindState: MindState;
      workers: Array<{ actionId: string }>;
      at: string;
    };
    // 与其他 SSE 事件一致地携带 type 与 sessionId：前端据此分派并忽略非活跃会话的快照。
    expect(payload.type).toBe("snapshot");
    expect(payload.sessionId).toBe("s1");
    expect(payload.stateVersion).toBe(3);
    expect(payload.mindState.verifiedFacts).toEqual(["已确认事实"]);
    expect(payload.workers).toEqual([{ actionId: "a1", capId: "realtime_search" }]);
    expect(Number.isNaN(Date.parse(payload.at))).toBe(false);
  });

  it("订阅期间把领域事件扇出为具名 SSE 事件", async () => {
    const bot = stubBot();
    const app = createHttpApp(bot);
    const response = await app.request("/api/stream?sessionId=s1");
    const reader = response.body!.getReader();

    await reader.read(); // 首帧心跳
    bot.bus.publish("s1", {
      type: "workers",
      sessionId: "s1",
      workers: [{ actionId: "a1", capId: "realtime_search" }],
    });

    const text = await readUntilEvent(reader, "workers");
    await reader.cancel();
    expect(text).toContain("event: workers");
    expect(text).toContain("realtime_search");
  });

  it("turn.error 以具名事件下发，事件名不与 EventSource 内置 error 冲突", async () => {
    const bot = stubBot();
    const app = createHttpApp(bot);
    const response = await app.request("/api/stream?sessionId=s1");
    const reader = response.body!.getReader();

    await reader.read(); // 首帧心跳
    bot.bus.publish("s1", {
      type: "turn.error",
      sessionId: "s1",
      turnId: "t1",
      stage: "speech",
      message: "OpenAI-compatible request failed with HTTP 401 Unauthorized.",
      detail: 'HTTP 401\n上游响应：{"error":{"message":"Authentication Fails"}}',
    });

    const text = await readUntilEvent(reader, "turn.error");
    await reader.cancel();
    expect(text).toContain("event: turn.error");
    expect(text).toContain("Authentication Fails");
  });
});
