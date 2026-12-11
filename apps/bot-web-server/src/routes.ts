import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import type { createWebBot } from "./app.js";

export type WebBot = Awaited<ReturnType<typeof createWebBot>>;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Web 调试台的 REST + SSE 入口；全部只读/控制操作都经由组合根暴露的能力完成。 */
export function createHttpApp(bot: WebBot): Hono {
  const app = new Hono();
  app.use("/api/*", cors());

  app.get("/api/health", (c) => {
    // 启动时已 fail-fast：进程能起来就说明四个档位的 key/端点都解析成功。
    // 这里按 profile 报告最终生效的 provider/model/端点（只含变量名，不含密钥），
    // 并带上热重载状态：最近一次重载失败时 reloadError 非空，profiles 仍是旧路由。
    const llm = bot.llm.status();
    return c.json({ ok: true, llmConfigured: llm.profiles.length > 0, llm });
  });

  app.post("/api/llm/reload", async (c) => {
    const outcome = await bot.llm.reload();
    const llm = bot.llm.status();
    if (!outcome.ok) {
      return c.json(
        { error: outcome.error, hint: "已保留旧路由；修正 config/models.yaml 后重试。", llm },
        422,
      );
    }
    return c.json({ ok: true, changed: outcome.changed, llm });
  });

  app.get("/api/sessions", (c) => c.json({ sessions: bot.sessions.list() }));

  app.post("/api/sessions", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { sessionId?: unknown };
    const raw = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
    const sessionId = raw.length > 0 ? raw : `web-${randomUUID().slice(0, 8)}`;
    return c.json(bot.sessions.ensure(sessionId));
  });

  app.get("/api/sessions/:id/state", async (c) =>
    c.json(await bot.mindStates.get(c.req.param("id"))),
  );

  app.get("/api/sessions/:id/events", async (c) => {
    const fromSeqId = Number(c.req.query("fromSeqId") ?? "0");
    const events = await bot.eventLog.replay(
      c.req.param("id"),
      Number.isFinite(fromSeqId) && fromSeqId > 0 ? fromSeqId : 0,
    );
    return c.json({ events });
  });

  app.get("/api/sessions/:id/workers", (c) =>
    c.json({ workers: bot.workers.listActiveActions(c.req.param("id")) }),
  );

  app.post("/api/sessions/:id/messages", async (c) => {
    const sessionId = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as { text?: unknown };
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (text.length === 0) return c.json({ error: "text 不能为空" }, 400);
    bot.sessions.touch(sessionId);
    const turnId = randomUUID();
    try {
      const stance = await bot.kernel.handleUserInput({
        sessionId,
        turnId,
        userText: text,
        modality: "text",
      });
      return c.json({ turnId, stance });
    } catch (error: unknown) {
      return c.json(
        {
          error: errorMessage(error),
          hint: "请检查 CHORUS_LLM_API_KEY / CHORUS_LLM_BASE_URL 与 config/models.yaml。",
        },
        502,
      );
    }
  });

  app.post("/api/sessions/:id/barge-in", async (c) => {
    await bot.gate.onUserBargeIn(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post("/api/workers/:actionId/abort", async (c) => {
    await bot.workers.cancel(c.req.param("actionId"), "bot-web manual abort");
    return c.json({ ok: true });
  });

  app.get("/api/capabilities", (c) => {
    const capabilities = bot.registry.listRouterCards().map((card) => {
      const spec = bot.registry.getSpec(card.capId);
      return {
        capId: card.capId,
        domain: card.domain,
        summaryForRouter: card.summaryForRouter,
        latencyTier: card.latencyTier,
        defaultPosture: card.defaultPosture,
        transportType: spec.transport.type,
        cancellable: spec.executionPolicy.cancellable,
        timeoutMs: spec.executionPolicy.timeoutMs,
      };
    });
    return c.json({ capabilities });
  });

  app.get("/api/stream", (c) => {
    const sessionId = c.req.query("sessionId") ?? "web-dev";
    bot.sessions.ensure(sessionId);
    return streamSSE(c, async (stream) => {
      const writeHeartbeat = (): void => {
        void stream
          .writeSSE({ event: "heartbeat", data: JSON.stringify({ at: new Date().toISOString() }) })
          .catch(() => undefined);
      };
      const unsubscribe = bot.bus.subscribe(sessionId, (event) => {
        void stream
          .writeSSE({ event: event.type, data: JSON.stringify(event) })
          .catch(() => undefined);
      });
      const heartbeat = setInterval(writeHeartbeat, 3000);
      stream.onAbort(() => {
        unsubscribe();
        clearInterval(heartbeat);
      });
      // 连接后立即写首帧：开发代理（Vite）会缓冲响应头直到第一个数据块，
      // 不写首帧时浏览器里的 EventSource 要等第一次心跳才进入 Connected。
      writeHeartbeat();
      // 连接生命周期由 onAbort 结束；这里永不 resolve。
      await new Promise<void>(() => undefined);
    });
  });

  return app;
}
