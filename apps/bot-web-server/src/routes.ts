import { randomUUID } from "node:crypto";
import type { CapabilityManifestItem } from "@chorus-bot/contracts";
import { SAFE_ARTIFACT_ID_PATTERN } from "@chorus-bot/store";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import type { WebBot } from "./app.js";
import { parseActivateCardRequest, parseMessagePayload } from "./route-parsers.js";

export type { WebBot } from "./app.js";

const MAX_COALESCE_MS = 10_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeCoalesceMs(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(MAX_COALESCE_MS, Math.max(0, Math.floor(value)));
}

function safeGetSpec(bot: WebBot, capId: string): CapabilityManifestItem | undefined {
  try {
    return bot.registry.getSpec(capId);
  } catch {
    // 健康快照来自配置；spec 缺失只可能发生在重载与读取交错的瞬间。
    return undefined;
  }
}

/**
 * 能力面板数据：全部已配置能力（含 DEGRADED / DISABLED），合并 Tier 1/2 摘要
 * 与健康快照。只挑选安全字段，transport 里的密钥永远不会离开服务端。
 */
function describeCapabilities(bot: WebBot): readonly Record<string, unknown>[] {
  return bot.capabilitiesStatus().items.map((health) => {
    const spec = safeGetSpec(bot, health.capId);
    return {
      capId: health.capId,
      domain: health.domain,
      summaryForRouter: spec?.summaryForRouter ?? health.capId,
      latencyTier: spec?.latencyTier ?? "MEDIUM",
      defaultPosture: spec?.defaultPosture ?? "BRIDGE",
      transportType: health.transportType,
      cancellable: spec?.executionPolicy.cancellable ?? true,
      timeoutMs: spec?.executionPolicy.timeoutMs ?? 0,
      state: health.state,
      enabled: health.enabled,
      requiredEnvVars: [...health.requiredEnvVars],
      missingEnvVars: [...health.missingEnvVars],
      exposedTools: [...health.exposedTools],
      ...(health.latencyMs === undefined ? {} : { latencyMs: health.latencyMs }),
      lastCheckedAt: health.lastCheckedAt,
      ...(health.error === undefined ? {} : { error: health.error }),
    };
  });
}

/** Web 调试台的 REST + SSE 入口；全部只读/控制操作都经由组合根暴露的能力完成。 */
export function createHttpApp(bot: WebBot): Hono {
  const app = new Hono();
  app.use("/api/*", cors());

  app.get("/api/health", (c) => {
    // 启动时已 fail-fast：进程能起来就说明四个档位的 key/端点都解析成功。
    // 这里按 profile 报告最终生效的 provider/model/端点（只含变量名，不含密钥），
    // 并带上热重载状态：最近一次重载失败时 reloadError 非空，profiles 仍是旧路由。
    // 外部 MCP 则是 fail-soft：capabilities 里如实给出 HEALTHY/DEGRADED/DISABLED。
    const llm = bot.llm.status();
    const capabilities = bot.capabilitiesStatus();
    const health =
      bot.runtimeHealth?.() ??
      (() => {
        const embeddingStatus =
          bot.llm.isEmbeddingConfigured?.() === true ? "configured" : "literal_fallback";
        const degradedReasons: string[] = [];
        if (embeddingStatus === "literal_fallback") {
          degradedReasons.push("embedding:literal_fallback");
        }
        for (const item of capabilities.items) {
          if (item.enabled && item.state === "DEGRADED") {
            degradedReasons.push(`capability:${item.capId}:DEGRADED`);
          }
        }
        return {
          embeddingStatus,
          runtimeState: degradedReasons.length === 0 ? "HEALTHY" : "DEGRADED_RUNTIME",
          degradedReasons,
        };
      })();
    return c.json({
      ok: true,
      llmConfigured: llm.profiles.length > 0,
      embeddingStatus: health.embeddingStatus,
      runtimeState: health.runtimeState,
      degradedReasons: health.degradedReasons,
      llm,
      capabilities,
    });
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
    const sessionId = c.req.param("id");
    const fromSeqId = Number(c.req.query("fromSeqId") ?? "0");
    const events = await bot.eventLog.replay(
      sessionId,
      Number.isFinite(fromSeqId) && fromSeqId > 0 ? fromSeqId : 0,
    );
    // 历史回放同步返回按 utteranceId 严格隔离的内存态思考记录，刷新页面后不按 turnId 合并。
    const thoughtsByUtterance = bot.getSessionThoughts?.(sessionId) ?? {};
    const pendingThoughtsByStep = bot.getPendingThoughts?.(sessionId) ?? {};
    const discardedUtterances = bot.getDiscardedUtterances?.(sessionId) ?? [];
    return c.json({ events, thoughtsByUtterance, pendingThoughtsByStep, discardedUtterances });
  });

  app.get("/api/sessions/:id/workers", (c) =>
    c.json({ workers: bot.workers.listActiveActions(c.req.param("id")) }),
  );

  app.get("/api/sessions/:id/jobs", (c) =>
    c.json({ jobs: bot.jobs?.listJobs(c.req.param("id")) ?? [] }),
  );

  app.get("/api/sessions/:id/executive", (c) => {
    const sessionId = c.req.param("id");
    return c.json({
      executive: bot.executive?.getSessionState(sessionId) ?? null,
      jobs: bot.jobs?.listJobs(sessionId) ?? [],
    });
  });

  app.post("/api/sessions/:id/messages", async (c) => {
    const sessionId = c.req.param("id");
    const rawBody = await c.req.json().catch(() => ({}));
    const parsed = parseMessagePayload(sessionId, rawBody);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);

    bot.sessions.ensure(sessionId);
    bot.sessions.touch(sessionId);

    const coalesceMs = normalizeCoalesceMs(parsed.coalesceMsRaw, bot.ingress.defaultCoalesceMs);
    if (coalesceMs > 0) {
      // 聚合窗模式：立刻 202，姿态与回复统一走 SSE；连发碎片会合并为一个 Turn。
      const { messageId } = bot.ingress.enqueue({
        sessionId,
        text: parsed.text,
        modality: "text",
        coalesceMs,
        ...(parsed.envelope === undefined ? {} : { envelope: parsed.envelope }),
      });
      return c.json({ accepted: true, coalesced: true, coalesceMs, messageId }, 202);
    }

    const turnId = parsed.turnId ?? randomUUID();
    try {
      if (bot.submitGatewayTurn !== undefined) {
        const submitted = await bot.submitGatewayTurn({
          sessionId,
          turnId,
          userText: parsed.text,
          ...(parsed.idempotencyKey === undefined ? {} : { idempotencyKey: parsed.idempotencyKey }),
          ...(parsed.envelope === undefined ? {} : { envelope: parsed.envelope }),
        });
        return c.json({
          turnId: submitted.turnId,
          duplicated: submitted.duplicated,
          ...(submitted.status === undefined ? {} : { status: submitted.status }),
          ...(submitted.cachedResponse === undefined
            ? {}
            : { cachedResponse: submitted.cachedResponse }),
        });
      }
      bot.executive.enqueueEvent(sessionId, {
        type: "USER_SPOKE",
        turnId,
        text: parsed.text,
      });
      return c.json({
        turnId,
        status: bot.executive.getSessionState(sessionId).status,
      });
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
    const body = (await c.req.json().catch(() => ({}))) as { actualSpokenText?: unknown };
    // 渠道实际已播文本优先；未传时由表达层回退到服务端已推送缓冲。
    const actualSpokenText =
      typeof body.actualSpokenText === "string" ? body.actualSpokenText : undefined;
    if (bot.bargeIn !== undefined) {
      await bot.bargeIn(c.req.param("id"), actualSpokenText);
    } else {
      await bot.speechQueue?.bargeIn(c.req.param("id"), actualSpokenText);
    }
    return c.json({ ok: true });
  });

  app.post("/api/workers/:actionId/abort", async (c) => {
    await bot.workers.cancel(c.req.param("actionId"), "bot-web manual abort");
    return c.json({ ok: true });
  });

  app.post("/api/jobs/:jobId/abort", async (c) => {
    const jobId = c.req.param("jobId");
    const cancelled =
      bot.jobs !== undefined
        ? await bot.jobs.cancelJob(jobId, "bot-web manual abort")
        : (await bot.workers.cancel(jobId, "bot-web manual abort"), true);
    return c.json({ ok: true, cancelled });
  });

  app.get("/api/capabilities", (c) => c.json({ capabilities: describeCapabilities(bot) }));

  app.post("/api/capabilities/reload", async (c) => {
    const outcome = await bot.reloadCapabilities();
    const capabilities = describeCapabilities(bot);
    if (!outcome.ok) {
      return c.json(
        {
          error: outcome.error,
          hint: "已保留旧配置与旧连接；修正 config/capabilities.yaml 后重试。",
          capabilities,
        },
        422,
      );
    }
    return c.json({ ok: true, changed: outcome.changed ?? false, capabilities });
  });

  app.get("/api/artifacts/:id", async (c) => {
    const artifactId = c.req.param("id");
    // 第一道防线：id 只能落在安全字符集内，路径穿越在到达存储层之前就被拒绝。
    if (!SAFE_ARTIFACT_ID_PATTERN.test(artifactId)) {
      return c.json({ error: "artifactId 非法" }, 400);
    }
    const artifact = await bot.artifacts.read(artifactId);
    if (artifact === null) {
      return c.json({ error: "产物不存在" }, 404);
    }
    return new Response(artifact.bytes, {
      status: 200,
      headers: {
        "Content-Type": artifact.mimeType,
        "Cache-Control": "private, max-age=3600",
      },
    });
  });

  // 只读诊断：作用域树的元信息（存活子域、清理项与定时器标签），绝不含密钥。
  app.get("/api/debug/scopes", (c) => c.json(bot.rootScope.snapshot()));

  // 外层扩展进程熔断状态、RSS、失败率与 consumer_cursors 实时进度诊断。
  app.get("/api/debug/extensions", (c) =>
    c.json(
      bot.extensionsDebugSnapshot?.() ?? {
        extensions: [],
        cursors: [],
        faultSnapshots: [],
        lastStyleTelemetry: null,
      },
    ),
  );

  // 列出可用 SillyTavern / YAML 角色卡元数据及当前激活项。
  app.get("/api/extensions/cards", async (c) => {
    if (bot.listCharacterCards === undefined) {
      return c.json({ activeCardId: null, activeCard: null, cards: [] });
    }
    return c.json(await bot.listCharacterCards());
  });

  // 切换内置角色卡或上传本地 JSON / PNG / YAML 角色卡并热切生效（无需重启 Ring 0 核心）。
  app.post("/api/extensions/cards/active", async (c) => {
    if (bot.activateCharacterCard === undefined) {
      return c.json({ error: "character card manager unavailable" }, 503);
    }
    const parsed = await parseActivateCardRequest(c);
    if (!parsed.ok) {
      return c.json({ error: parsed.error }, 400);
    }
    const outcome = await bot.activateCharacterCard(parsed.input);
    if (!outcome.ok) {
      return c.json(
        {
          error: outcome.error ?? "切换角色卡失败",
          ...(outcome.errorCode === undefined ? {} : { code: outcome.errorCode }),
        },
        outcome.status as 400 | 404 | 422 | 502 | 503,
      );
    }
    return c.json({
      ok: true,
      activeCardId: outcome.activeCardId,
      activeCard: outcome.activeCard,
      hotSwapped: outcome.hotSwapped,
      cards: outcome.cards ?? [],
    });
  });

  app.get("/api/sessions/:id/interactions", (c) =>
    c.json({
      interactions: bot.interactions?.listPending(c.req.param("id")) ?? [],
    }),
  );

  app.post("/api/sessions/:id/interactions", async (c) => {
    if (bot.interactions === undefined) {
      return c.json({ error: "interactions manager unavailable" }, 503);
    }
    const sessionId = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as {
      turnId?: unknown;
      kind?: unknown;
      title?: unknown;
      prompt?: unknown;
      options?: unknown;
      schema?: unknown;
      ttlMs?: unknown;
    };
    const kind =
      body.kind === "confirm" || body.kind === "select" || body.kind === "form"
        ? body.kind
        : "confirm";
    const title =
      typeof body.title === "string" && body.title.trim().length > 0 ? body.title : "确认操作";
    const prompt =
      typeof body.prompt === "string" && body.prompt.trim().length > 0
        ? body.prompt
        : "请确认是否继续";
    const turnId =
      typeof body.turnId === "string" && body.turnId.length > 0 ? body.turnId : randomUUID();
    const ttlMs =
      typeof body.ttlMs === "number" && Number.isFinite(body.ttlMs) && body.ttlMs > 0
        ? body.ttlMs
        : 120_000;
    const { record } = bot.interactions.requestInteraction({
      sessionId,
      turnId,
      kind,
      title,
      prompt,
      ...(Array.isArray(body.options) ? { options: body.options } : {}),
      ...(typeof body.schema === "object" && body.schema !== null && !Array.isArray(body.schema)
        ? { schema: body.schema as Record<string, unknown> }
        : {}),
      expiresAt: Date.now() + ttlMs,
    });
    bot.bus.publish(sessionId, {
      type: "interaction.requested",
      sessionId,
      turnId,
      interaction: record,
    });
    return c.json({ interaction: record }, 201);
  });

  app.post("/api/sessions/:id/interactions/:interactionId/resolve", async (c) => {
    if (bot.interactions === undefined) {
      return c.json({ error: "interactions manager unavailable" }, 503);
    }
    const sessionId = c.req.param("id");
    const interactionId = c.req.param("interactionId");
    const body = (await c.req.json().catch(() => ({}))) as { response?: unknown };
    const outcome = await bot.interactions.resolveInteraction({
      sessionId,
      interactionId,
      response: body.response ?? null,
    });
    if (outcome.status === "not_found") {
      return c.json({ error: "强交互不存在", status: outcome.status }, 404);
    }
    if (outcome.record !== undefined && !outcome.idempotent) {
      bot.bus.publish(sessionId, {
        type: "interaction.resolved",
        sessionId,
        turnId: outcome.record.turnId,
        interactionId,
        status: outcome.status,
        ...(outcome.status === "resolved" ? { response: body.response ?? null } : {}),
      });
    }
    return c.json(outcome, outcome.ok ? 200 : 409);
  });
  app.get("/api/stream", (c) => {
    const sessionId = c.req.query("sessionId") ?? "web-dev";
    bot.sessions.ensure(sessionId);
    return streamSSE(c, async (stream) => {
      // 每条连接一个子域：订阅与心跳都登记在它名下，连接结束即整体回收；
      // 服务端停机时 sessions 域销毁，所有 SSE 流随之立刻结束，不再阻塞优雅退出。
      const connScope = bot.sessionsScope.fork(`sse:${sessionId}`);
      try {
        const writeHeartbeat = (): void => {
          void stream
            .writeSSE({
              event: "heartbeat",
              data: JSON.stringify({ at: new Date().toISOString() }),
            })
            .catch(() => undefined);
        };
        // 先订阅再写首帧：快照读取期间产生的事件不会丢。
        connScope.effect("bus-subscribe", () =>
          bot.bus.subscribe(sessionId, (event) => {
            void stream
              .writeSSE({ event: event.type, data: JSON.stringify(event) })
              .catch(() => undefined);
          }),
        );
        connScope.setInterval("sse-heartbeat", writeHeartbeat, 3000);
        stream.onAbort(() => void connScope.dispose("client disconnected"));
        // 连接后立即写首帧：开发代理（Vite）会缓冲响应头直到第一个数据块，
        // 不写首帧时浏览器里的 EventSource 要等第一次心跳才进入 Connected。
        await stream.writeSSE({
          event: "heartbeat",
          data: JSON.stringify({ at: new Date().toISOString() }),
        });
        // 停机可能与首帧交错：作用域已中止时不再读库，避免向已关闭的 SQLite 取数。
        if (connScope.signal.aborted) return;
        // 紧接一帧 snapshot：消除“前端连上 SSE”与“前端拉到 /state”之间的竞态丢帧窗口。
        // 前端按 stateVersion 幂等应用，因此它与随后的增量事件可以任意交错。
        const mindState = await bot.mindStates.get(sessionId);
        await stream.writeSSE({
          event: "snapshot",
          data: JSON.stringify({
            type: "snapshot",
            sessionId,
            stateVersion: mindState.stateVersion,
            mindState,
            workers: bot.workers.listActiveActions(sessionId),
            jobs: bot.jobs?.listJobs(sessionId) ?? [],
            executiveState: bot.executive?.getSessionState(sessionId) ?? null,
            pendingInteractions: bot.interactions?.listPending(sessionId) ?? [],
            thoughtsByUtterance: bot.getSessionThoughts?.(sessionId) ?? {},
            pendingThoughtsByStep: bot.getPendingThoughts?.(sessionId) ?? {},
            discardedUtterances: bot.getDiscardedUtterances?.(sessionId) ?? [],
            at: new Date().toISOString(),
          }),
        });
        // 连接生命周期由 connScope 结束：客户端断开与服务端停机都会中止 signal。
        // signal 可能已经 aborted，必须先判再监听，否则会永远等不到事件。
        await new Promise<void>((resolve) => {
          if (connScope.signal.aborted) {
            resolve();
            return;
          }
          connScope.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      } finally {
        // 幂等：与 onAbort / 停机路径复用同一个 dispose Promise。
        await connScope.dispose("stream closed");
      }
    });
  });

  return app;
}
