import { describe, expect, it } from "vitest";
import { EventBus } from "../event-bus.js";
import { createHttpApp, type WebBot } from "../routes.js";

/** SSE 路由只依赖 bus 与 sessions；其余能力在测试中不会被触达。 */
function stubBot(): WebBot {
  return {
    bus: new EventBus(),
    sessions: { ensure: (sessionId: string) => ({ sessionId }) },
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

describe("GET /api/stream", () => {
  it("连接后立即写出首帧心跳", async () => {
    const app = createHttpApp(stubBot(), { llmConfigured: true });
    const response = await app.request("/api/stream?sessionId=s1");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    // 回归点：首帧必须远早于 3s 心跳周期，否则开发代理会一直缓冲响应头。
    await expect(firstFrame(response, 500)).resolves.toContain("event: heartbeat");
  });

  it("订阅期间把领域事件扇出为具名 SSE 事件", async () => {
    const bot = stubBot();
    const app = createHttpApp(bot, { llmConfigured: true });
    const response = await app.request("/api/stream?sessionId=s1");
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();

    await reader.read(); // 首帧心跳
    bot.bus.publish("s1", {
      type: "workers",
      sessionId: "s1",
      workers: [{ actionId: "a1", capId: "realtime_search" }],
    });

    let text = "";
    for (let attempt = 0; attempt < 20 && !text.includes("event: workers"); attempt += 1) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value);
    }
    await reader.cancel();
    expect(text).toContain("event: workers");
    expect(text).toContain("realtime_search");
  });
});
