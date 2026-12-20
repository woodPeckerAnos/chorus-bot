import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ScopeSnapshot } from "@chorus-bot/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createWebBot, type WebBot } from "../../apps/bot-web-server/src/app.js";
import { createHttpApp } from "../../apps/bot-web-server/src/routes.js";
import { waitUntil } from "./helpers/harness.js";
import { testLlm } from "./helpers/web-bot.js";

const configDirectory = fileURLToPath(new URL("./fixtures/config", import.meta.url));
const stubPath = fileURLToPath(new URL("./fixtures/stub-mcp-server.mjs", import.meta.url));
const nodeCommand = JSON.stringify(process.execPath);
const stubArgs = `[${JSON.stringify(stubPath)}]`;

/**
 * 本地 stdio MCP 清单。
 *
 * tools/call 故意慢 5 秒：探活（initialize + tools/list）不受影响，但派发出去的
 * Worker 会一直停在 MCP 调用里，停机时必须被作用域取消而不是拖住退出。
 */
function manifest(capIds: readonly ("stub_search" | "stub_image")[]): string {
  const entries = capIds
    .map(
      (capId) => `
  - capId: ${capId}
    domain: ${capId === "stub_search" ? "信息检索" : "图像创作"}
    summaryForRouter: 测试能力 ${capId}
    latencyTier: MEDIUM
    defaultPosture: ${capId === "stub_search" ? "HOLD" : "BRIDGE"}
    holdFallbackMs: 1500
    transport:
      type: mcp_stdio
      command: ${nodeCommand}
      args: ${stubArgs}
      env: { STUB_MCP_DELAY_MS: "5000" }
      allowedTools: [${capId === "stub_search" ? "search" : "generate_image"}]
    executionPolicy: { timeoutMs: 8000, probeTimeoutMs: 3000 }
    projectionRule: { targetSlot: ${capId === "stub_search" ? "verified_facts" : "pending_sparks"} }
`,
    )
    .join("");
  return `capabilities:${entries}`;
}

/** 存活子进程数：Node 句柄视角，不依赖 ps；用基线排除 worker 自带句柄。 */
function childProcessCount(): number {
  return process.getActiveResourcesInfo().filter((resource) => resource === "ProcessWrap").length;
}

function flatten(node: ScopeSnapshot): readonly ScopeSnapshot[] {
  return [node, ...node.children.flatMap((child) => flatten(child))];
}

function labels(node: ScopeSnapshot): readonly string[] {
  return flatten(node).flatMap((entry) => entry.cleanupLabels);
}

/** 作用域托管的一次性定时器；周期性心跳与 idleTick 是 interval:*，不算残留。 */
function oneShotTimers(node: ScopeSnapshot): readonly string[] {
  return labels(node).filter((label) => label.startsWith("timer:"));
}

function scopeNames(node: ScopeSnapshot, prefix: string): readonly string[] {
  return flatten(node)
    .map((entry) => entry.name)
    .filter((name) => name.startsWith(prefix));
}

interface SseLog {
  readonly waitFor: (eventName: string) => Promise<void>;
  readonly ended: () => boolean;
  readonly failure: () => unknown;
}

/** 后台持续读取 SSE，直到流结束；既用于断言事件到达，也用于断言停机后流立刻结束。 */
function collectSse(response: Response): SseLog {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let ended = false;
  let failure: unknown;
  void (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
      }
    } catch (error: unknown) {
      failure = error;
    } finally {
      ended = true;
    }
  })();
  return {
    waitFor: async (eventName) => {
      await waitUntil(() => text.includes(`event: ${eventName}`));
    },
    ended: () => ended,
    failure: () => failure,
  };
}

describe("生命周期停机 E2E", () => {
  let directory: string;
  let dataDirectory: string;
  let capabilitiesPath: string;
  let bot: WebBot | undefined;
  let errors: unknown[];
  let uncaught: unknown[];

  const onUncaught = (error: unknown): void => {
    uncaught.push(error);
  };
  const onUnhandled = (reason: unknown): void => {
    uncaught.push(reason);
  };

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "chorus-e2e-lifecycle-"));
    dataDirectory = path.join(directory, "data");
    capabilitiesPath = path.join(directory, "capabilities.yaml");
    errors = [];
    uncaught = [];
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onUnhandled);
    await writeFile(capabilitiesPath, manifest(["stub_search", "stub_image"]), "utf8");
  });

  afterEach(async () => {
    // 组合根必须关闭：否则常驻 stdio 子进程会一直留在进程组里。
    await bot?.close();
    bot = undefined;
    process.off("uncaughtException", onUncaught);
    process.off("unhandledRejection", onUnhandled);
    await rm(directory, { recursive: true, force: true });
  });

  it("热重载、barge-in 与停机都干净收口：无残留子进程、连接与定时器", async () => {
    const sessionId = "e2e-lifecycle";
    const baseline = childProcessCount();

    bot = await createWebBot({
      configDirectory,
      capabilitiesPath,
      dataDirectory,
      llm: testLlm({
        onStructured: (request) =>
          request.profile === "step0_fast"
            ? {
                posture: "HOLD",
                intentNature: "EXPLICIT_TOOL_REQUEST",
                holdTimeoutMs: 1_500,
                actionsToSpawn: [
                  {
                    actionId: "search-1",
                    capId: "stub_search",
                    intent: "查金价",
                    triggerEvidence: "金价",
                  },
                ],
              }
            : { shouldRemember: false, category: "REJECTED", fact: "", evidenceQuote: "" },
        onToolPlan: () => ({
          toolCalls: [{ id: "call-1", name: "search", arguments: { query: "金价" } }],
        }),
        onStreamChat: () => ["我先接着聊，", "稍等。"],
      }),
      env: {},
      idleTickIntervalMs: 0,
      watchModels: false,
      onError: (error) => errors.push(error),
    });
    const app = createHttpApp(bot);

    // 启动即 WAL 主库 + 两个 stdio MCP 子进程，各自挂在自己的 cap:* 子域下。
    expect(await readdir(dataDirectory)).toContain("chorus.db-wal");
    expect(bot.capabilitiesStatus()).toMatchObject({ total: 2, healthy: 2 });
    await waitUntil(() => childProcessCount() - baseline === 2);
    expect([...scopeNames(bot.rootScope.snapshot(), "cap:")].sort()).toEqual([
      "cap:stub_image",
      "cap:stub_search",
    ]);

    // 活跃 SSE 连接。
    const stream = await app.request(`/api/stream?sessionId=${sessionId}`);
    expect(stream.status).toBe(200);
    const sse = collectSse(stream);
    await sse.waitFor("snapshot");

    // 900ms 防抖窗：定时器挂在 sessions/ingress 子域。
    const accepted = await app.request(`/api/sessions/${sessionId}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "帮我查一下金价" }),
    });
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toMatchObject({
      accepted: true,
      coalesced: true,
      coalesceMs: 900,
    });
    expect(oneShotTimers(bot.rootScope.snapshot())).toContain(`timer:coalesce:${sessionId}`);

    // 热重载：移除 stub_image，旧 MCP 子进程被回收，树里不再有它的 cap:* 子域。
    await writeFile(capabilitiesPath, manifest(["stub_search"]), "utf8");
    const reload = await app.request("/api/capabilities/reload", { method: "POST" });
    expect(reload.status).toBe(200);
    expect(await reload.json()).toMatchObject({ ok: true, changed: true });
    expect(bot.capabilitiesStatus()).toMatchObject({ total: 1, healthy: 1 });
    await waitUntil(() => childProcessCount() - baseline === 1);
    expect(scopeNames(bot.rootScope.snapshot(), "cap:")).toEqual(["cap:stub_search"]);

    // 聚合窗到期后进入 ACTIVE：turn 子域挂非抢占 stall 与 worker 物理超时。
    const current = bot;
    await waitUntil(() =>
      oneShotTimers(current.rootScope.snapshot()).includes("timer:stall-pulse"),
    );
    await sse.waitFor("workers");

    // barge-in：打断即销毁 turn 子域，作用域树不留任何一次性定时器。
    const bargeIn = await app.request(`/api/sessions/${sessionId}/barge-in`, {
      method: "POST",
      body: JSON.stringify({ actualSpokenText: "" }),
    });
    expect(bargeIn.status).toBe(200);
    await waitUntil(() => oneShotTimers(current.rootScope.snapshot()).length === 0);
    const sseNode = flatten(bot.rootScope.snapshot()).find(
      (node) => node.name === `sse:${sessionId}`,
    );
    expect(sseNode?.state).toBe("ACTIVE");
    expect(sseNode?.activeTimers).toBe(1);
    expect(sse.ended()).toBe(false);

    // 停机前再开一个 900ms 聚合窗：它必须被作用域销毁清掉，而不是悬空派发。
    const pending = await app.request(`/api/sessions/${sessionId}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "算了，先这样" }),
    });
    expect(pending.status).toBe(202);
    expect(oneShotTimers(bot.rootScope.snapshot())).toContain(`timer:coalesce:${sessionId}`);

    const handleUserInput = vi.spyOn(bot.kernel, "handleUserInput");
    const startedAt = Date.now();
    await bot.close();
    const elapsedMs = Date.now() - startedAt;

    // 1 秒内干净退出：SSE 流结束、MCP 子进程全部回收、作用域树清空。
    expect(elapsedMs).toBeLessThan(1_000);
    await waitUntil(() => sse.ended(), 1_000);
    await waitUntil(() => childProcessCount() - baseline === 0, 2_000);
    const afterClose = bot.rootScope.snapshot();
    expect(afterClose.state).toBe("DISPOSED");
    expect(afterClose.children).toEqual([]);
    expect(labels(afterClose)).toEqual([]);

    // 聚合窗原定到期后也没有悬空派发；全程无释放超时、无已关库写入、无未捕获异常。
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(handleUserInput).not.toHaveBeenCalled();
    expect(sse.failure()).toBeUndefined();
    expect(errors).toEqual([]);
    expect(uncaught).toEqual([]);
  });
});
