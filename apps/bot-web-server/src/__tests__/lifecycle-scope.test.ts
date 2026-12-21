import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ScopeSnapshot } from "@chorus-bot/contracts";
import { FakeLlmClient } from "@chorus-bot/llm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWebBot, type WebBot, type WebLlm } from "../app.js";
import { createHttpApp } from "../routes.js";

/** 故意带密钥的清单：探活关闭，绝不联网；用于证明诊断端点只吐元信息。 */
const MANIFEST = `
capabilities:
  - capId: secret_search
    domain: 信息检索
    summaryForRouter: 测试检索
    latencyTier: MEDIUM
    defaultPosture: BRIDGE
    transport:
      type: mcp_streamable_http
      endpoint: https://mcp.example.test/mcp
      headers: { Authorization: "Bearer super-secret-value" }
      allowedTools: [search]
    executionPolicy: { timeoutMs: 2000 }
    projectionRule: { targetSlot: verified_facts }
`;

const SNAPSHOT_KEYS = [
  "aborted",
  "activeCleanups",
  "activeTimers",
  "children",
  "cleanupLabels",
  "createdAt",
  "id",
  "name",
  "state",
  "uptimeMs",
];

function testLlm(): WebLlm & { readonly dispose: () => void } {
  const fake = new FakeLlmClient({
    onStructured: (request) =>
      request.profile === "step0_fast"
        ? {
            speech: { kind: "UTTER", mode: "initial", requiredFactIds: [] },
            work: [],
            rationale: "lifecycle fixture",
          }
        : { shouldRemember: false, category: "REJECTED", fact: "", evidenceQuote: "" },
    onStreamChat: () => ["好的。"],
  });
  return Object.assign(fake, {
    status: () => ({
      profiles: [],
      source: "unit-fake",
      loadedAt: new Date().toISOString(),
      reloadError: null,
      watching: false,
    }),
    reload: async () => ({ ok: true as const, changed: false, profiles: [] }),
    dispose: vi.fn(() => undefined),
  });
}

function flatten(node: ScopeSnapshot): readonly ScopeSnapshot[] {
  return [node, ...node.children.flatMap((child) => flatten(child))];
}

function labels(node: ScopeSnapshot): readonly string[] {
  return flatten(node).flatMap((entry) => entry.cleanupLabels);
}

/** 读 SSE 直到出现指定事件名；流提前结束则抛出，避免测试悄悄读到空串。 */
async function readUntilEvent(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  eventName: string,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for (let attempt = 0; attempt < 50 && !text.includes(`event: ${eventName}`); attempt += 1) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error(`流在 ${eventName} 之前结束`);
    text += decoder.decode(chunk.value);
  }
  return text;
}

/** 等待流结束；超时返回 false，让断言给出明确失败而不是挂死。 */
async function streamEndsWithin(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), timeoutMs)),
    ]);
    if (chunk === "timeout") return false;
    if (chunk.done) return true;
  }
  return false;
}

function isClosedDatabaseError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /sqlite|not open|closed|misuse/iu.test(message);
}

describe("WebBot 作用域树", () => {
  let directory: string;
  let dataDirectory: string;
  let bot: WebBot | undefined;
  let errors: unknown[];
  let unhandled: unknown[];

  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "chorus-unit-scope-"));
    dataDirectory = path.join(directory, "data");
    errors = [];
    unhandled = [];
    process.on("unhandledRejection", onUnhandled);
    await writeFile(path.join(directory, "persona.md"), "你是测试用的表达器。", "utf8");
    await writeFile(path.join(directory, "capabilities.yaml"), MANIFEST, "utf8");
  });

  afterEach(async () => {
    await bot?.close();
    bot = undefined;
    process.off("unhandledRejection", onUnhandled);
    await rm(directory, { recursive: true, force: true });
  });

  const createBot = async (): Promise<WebBot> =>
    createWebBot({
      configDirectory: directory,
      dataDirectory,
      llm: testLlm(),
      env: { CHORUS_LLM_API_KEY: "sk-unit-secret-value" },
      probeCapabilities: false,
      watchModels: false,
      idleTickIntervalMs: 10,
      onError: (error) => errors.push(error),
    });

  it("GET /api/debug/scopes 返回完整作用域树，且只含元信息", async () => {
    bot = await createBot();
    const app = createHttpApp(bot);

    const response = await app.request("/api/debug/scopes");
    expect(response.status).toBe(200);
    const tree = (await response.json()) as ScopeSnapshot;

    expect(tree.name).toBe("app:bot-web");
    expect(tree.state).toBe("ACTIVE");
    expect(tree.aborted).toBe(false);
    // 底层持久化最先登记，后台循环最后登记；LIFO 保证停机时顺序正好相反。
    expect(tree.cleanupLabels).toEqual([
      "sqlite-main",
      "sidecar-memory-db",
      "llm",
      "interval:idle-tick",
      "drain-idle-ticks",
    ]);
    expect(tree.children.map((child) => child.name)).toEqual([
      "capabilities",
      "plugins",
      "speech",
      "sessions",
      "extensions",
    ]);
    const sessions = tree.children.find((child) => child.name === "sessions");
    expect(sessions?.children.map((child) => child.name)).toEqual(["kernel", "ingress"]);

    // 每个节点只能出现 ScopeSnapshot 约定的元信息字段。
    for (const node of flatten(tree)) {
      expect(Object.keys(node).sort()).toEqual(SNAPSHOT_KEYS);
    }
    const serialized = JSON.stringify(tree);
    expect(serialized).not.toContain("super-secret-value");
    expect(serialized).not.toContain("sk-");
    expect(serialized).not.toContain("Authorization");
  });

  it("活跃 SSE 连接与待发聚合窗下 close() 迅速收口，且没有已关库写入", async () => {
    bot = await createBot();
    const app = createHttpApp(bot);

    const stream = await app.request("/api/stream?sessionId=s1");
    const reader = stream.body!.getReader();
    await readUntilEvent(reader, "snapshot");

    const accepted = await app.request("/api/sessions/s1/messages", {
      method: "POST",
      body: JSON.stringify({ text: "稍后再答", coalesceMs: 200 }),
    });
    expect(accepted.status).toBe(202);

    // 关闭前：SSE 子域与聚合窗定时器都真实挂在树上。
    const before = bot.rootScope.snapshot();
    expect(
      before.children
        .find((child) => child.name === "sessions")
        ?.children.map((child) => child.name),
    ).toEqual(["kernel", "ingress", "sse:s1"]);
    expect(labels(before)).toContain("timer:coalesce:s1");
    expect(labels(before)).toContain("interval:sse-heartbeat");
    expect(labels(before)).toContain("bus-subscribe");

    const handleUserInput = vi.spyOn(bot.kernel, "handleUserInput");
    const startedAt = Date.now();
    await bot.close();
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(1_000);
    expect(await streamEndsWithin(reader, 1_000)).toBe(true);

    const after = bot.rootScope.snapshot();
    expect(after.state).toBe("DISPOSED");
    expect(after.aborted).toBe(true);
    expect(after.activeTimers).toBe(0);
    expect(after.activeCleanups).toBe(0);
    expect(after.children).toEqual([]);

    // 幂等：重复 close 复用同一个 dispose Promise。
    await expect(bot.close()).resolves.toBeUndefined();

    // 停机后的手动 tick 被闸栏挡住；聚合窗原定到期后也不再有悬空派发。
    await expect(bot.runIdleTick()).resolves.toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(handleUserInput).not.toHaveBeenCalled();
    expect(errors.filter(isClosedDatabaseError)).toEqual([]);
    expect(errors).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it("bootstrap 中途失败时回收已登记资源，不留下监听与句柄", async () => {
    const llm = testLlm();
    await rm(path.join(directory, "persona.md"));

    await expect(
      createWebBot({
        configDirectory: directory,
        dataDirectory,
        llm,
        env: {},
        probeCapabilities: false,
        watchModels: false,
        onError: (error) => errors.push(error),
      }),
    ).rejects.toThrow(/persona\.md/u);
    expect(llm.dispose).toHaveBeenCalledTimes(1);
    expect(unhandled).toEqual([]);
  });
});
