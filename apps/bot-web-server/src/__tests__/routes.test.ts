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

/** 路由只依赖 bus / sessions / llm；其余能力在测试中不会被触达。 */
function stubBot(
  reload: () => Promise<ReloadOutcome> = async () => ({ ok: true, changed: true, profiles }),
): WebBot {
  return {
    bus: new EventBus(),
    sessions: { ensure: (sessionId: string) => ({ sessionId }) },
    llm: { status: () => llmStatus, reload },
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
  it("按 profile 报告实际解析结果与热重载状态，且不含密钥", async () => {
    const app = createHttpApp(stubBot());
    const response = await app.request("/api/health");

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ ok: true, llmConfigured: true, llm: llmStatus });
    expect(JSON.stringify(body)).not.toContain("sk-");
  });
});

describe("POST /api/llm/reload", () => {
  it("重载成功时返回新路由状态", async () => {
    const reload = vi.fn(async () => ({ ok: true, changed: true, profiles }) as const);
    const app = createHttpApp(stubBot(reload));
    const response = await app.request("/api/llm/reload", { method: "POST" });

    expect(response.status).toBe(200);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(await response.json()).toEqual({ ok: true, changed: true, llm: llmStatus });
  });

  it("重载失败时返回 422、原因与旧路由状态", async () => {
    const reload = vi.fn(async () => ({
      ok: false,
      error: "LLM 配置无效：talker_chat：环境变量 CHORUS_LLM_BASE_URL 未设置或为空",
    }) as const);
    const app = createHttpApp(stubBot(reload));
    const response = await app.request("/api/llm/reload", { method: "POST" });

    expect(response.status).toBe(422);
    const body = (await response.json()) as { error: string; hint: string; llm: LlmStatus };
    expect(body.error).toContain("CHORUS_LLM_BASE_URL");
    expect(body.hint).toContain("已保留旧路由");
    expect(body.llm).toEqual(llmStatus);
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
