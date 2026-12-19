import { PassThrough } from "node:stream";

import {
  EffectScope,
  type CapabilityManifestItem,
  type WorkerStepUpdate,
} from "@chorus-bot/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  McpToolNotAllowedError,
  type McpClientLike,
  type McpRequestOptions,
} from "../mcp-adapter.js";
import { McpClientPool } from "../mcp-client-pool.js";
import { flushMicrotasks, makeSpec } from "./fixtures.js";

interface FakeClient extends McpClientLike {
  connectCalls: number;
  listToolsCalls: number;
  callToolCalls: Array<{ name: string; arguments: Record<string, unknown> }>;
  closeCalls: number;
}

interface FakeClientOptions {
  readonly tools?: readonly unknown[];
  readonly connect?: (signal: AbortSignal | undefined) => Promise<void>;
  readonly callTool?: (
    params: { name: string; arguments: Record<string, unknown> },
    signal: AbortSignal | undefined,
  ) => Promise<unknown>;
}

function fakeClient(options: FakeClientOptions = {}): FakeClient {
  const client: FakeClient = {
    connectCalls: 0,
    listToolsCalls: 0,
    callToolCalls: [],
    closeCalls: 0,
    connect: async (_transport, requestOptions?: McpRequestOptions) => {
      client.connectCalls += 1;
      await options.connect?.(requestOptions?.signal);
    },
    listTools: async () => {
      client.listToolsCalls += 1;
      return {
        tools: options.tools ?? [
          { name: "search", description: "Search", inputSchema: { type: "object" } },
          { name: "secret", description: "Hidden", inputSchema: { type: "object" } },
        ],
      };
    },
    callTool: async (params, _schema, requestOptions?: McpRequestOptions) => {
      client.callToolCalls.push(params);
      return options.callTool === undefined
        ? { content: [{ type: "text", text: "ok" }] }
        : options.callTool(params, requestOptions?.signal);
    },
    close: async () => {
      client.closeCalls += 1;
    },
  };
  return client;
}

const quiet = { diagnostics: (): void => undefined };

function mcpSpec(): CapabilityManifestItem {
  const spec = makeSpec("mcp.pool");
  spec.transport = {
    type: "mcp_stdio",
    command: "node",
    args: ["server.mjs"],
    allowedTools: ["search"],
  };
  return spec;
}

function executeInput(
  spec: CapabilityManifestItem,
  signal: AbortSignal,
  toolName = "search",
): Parameters<McpClientPool["execute"]>[0] {
  return { actionId: "action-1", spec, toolName, args: { query: "chorus" }, signal };
}

/** pool 作用域下残留的子域名；零泄漏断言只看这里。 */
function capScopeNames(pool: McpClientPool): readonly string[] {
  return pool.scopesSnapshot().children.map((child) => child.name);
}

describe("McpClientPool", () => {
  it("reuses one connection per capId and caches the allowedTools intersection", async () => {
    const client = fakeClient();
    const pool = new McpClientPool({
      clientFactory: () => client,
      transportFactory: () => ({}),
      ...quiet,
    });
    const spec = mcpSpec();

    expect(await pool.listToolSchemas(spec)).toEqual([
      { name: "search", description: "Search", inputSchema: { type: "object" } },
    ]);
    expect(await pool.listToolSchemas(spec)).toHaveLength(1);
    const update = await pool.execute(executeInput(spec, new AbortController().signal));

    expect(update).toMatchObject({
      actionId: "action-1",
      capId: "mcp.pool",
      status: "DONE",
      summary: "ok",
    });
    expect(client.connectCalls).toBe(1);
    expect(client.listToolsCalls).toBe(1);
    expect(pool.connectedCapIds()).toEqual(["mcp.pool"]);
  });

  it("routes stdio stderr to the diagnostics logger instead of the parent process", async () => {
    const stderr = new PassThrough();
    const diagnostics: string[] = [];
    const pool = new McpClientPool({
      clientFactory: () => fakeClient(),
      transportFactory: () => ({ stderr }),
      diagnostics: (capId, message) => diagnostics.push(`${capId}:${message}`),
    });

    await pool.listToolSchemas(mcpSpec());
    stderr.write("boom on stderr\n");
    await flushMicrotasks();

    expect(diagnostics).toContain("mcp.pool:[stderr] boom on stderr");
  });

  it("drops the handle and reports DEGRADED-worthy loss when the child exits unexpectedly", async () => {
    const clients: FakeClient[] = [];
    const lost: Array<[string, string]> = [];
    const pool = new McpClientPool({
      clientFactory: () => {
        const client = fakeClient();
        clients.push(client);
        return client;
      },
      transportFactory: () => ({}),
      ...quiet,
      onConnectionLost: (capId, reason) => lost.push([capId, reason]),
    });
    const spec = mcpSpec();

    await pool.listToolSchemas(spec);
    expect(pool.connectedCapIds()).toEqual(["mcp.pool"]);

    clients[0]?.onclose?.();
    expect(pool.connectedCapIds()).toEqual([]);
    expect(lost).toEqual([["mcp.pool", "MCP 连接已关闭"]]);

    // 下一次使用必须重建连接，而不是复用已经退出的子进程。
    await pool.listToolSchemas(spec);
    expect(clients).toHaveLength(2);
    expect(clients[0]?.closeCalls).toBe(0);
  });

  it("returns CANCELLED immediately on abort and discards the late remote result", async () => {
    let release!: (value: unknown) => void;
    const client = fakeClient({
      callTool: () =>
        new Promise<unknown>((resolve) => {
          release = resolve;
        }),
    });
    const pool = new McpClientPool({
      clientFactory: () => client,
      transportFactory: () => ({}),
      ...quiet,
    });
    const controller = new AbortController();

    const pending = pool.execute(executeInput(mcpSpec(), controller.signal));
    await vi.waitFor(() => expect(client.callToolCalls).toHaveLength(1));
    controller.abort("用户改口");

    const update = await pending;
    expect(update).toMatchObject({ status: "CANCELLED", errorCode: "CANCELLED" });

    // 滞回结果到达后不得再产生任何 DONE，也不得形成 unhandled rejection。
    release({ content: [{ type: "text", text: "滞回结果" }] });
    await flushMicrotasks();
    expect(pool.connectedCapIds()).toEqual(["mcp.pool"]);
  });

  it("decodes image content blocks into artifacts and strips Base64 from summary and payload", async () => {
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const base64 = Buffer.from(png).toString("base64");
    const client = fakeClient({
      callTool: async () => ({
        content: [
          { type: "image", data: base64, mimeType: "image/png" },
          { type: "text", text: "图片已生成" },
        ],
      }),
    });
    const pool = new McpClientPool({
      clientFactory: () => client,
      transportFactory: () => ({}),
      ...quiet,
    });

    const update = await pool.execute(executeInput(mcpSpec(), new AbortController().signal));

    expect(update.status).toBe("DONE");
    expect(update.summary).toBe("图片已生成");
    expect(update.artifact?.mimeType).toBe("image/png");
    expect(Array.from(update.artifact?.bytes ?? [])).toEqual(Array.from(png));
    expect(JSON.stringify(update.rawPayload)).not.toContain(base64);
  });

  it("extracts data URLs embedded in text and removes them from the summary", async () => {
    const png = Uint8Array.from([1, 2, 3, 4]);
    const base64 = Buffer.from(png).toString("base64");
    const client = fakeClient({
      callTool: async () => ({
        content: [{ type: "text", text: `结果如下\ndata:image/png;base64,${base64}\n完成` }],
      }),
    });
    const pool = new McpClientPool({
      clientFactory: () => client,
      transportFactory: () => ({}),
      ...quiet,
    });

    const update = await pool.execute(executeInput(mcpSpec(), new AbortController().signal));

    expect(update.artifact?.mimeType).toBe("image/png");
    expect(Array.from(update.artifact?.bytes ?? [])).toEqual(Array.from(png));
    expect(update.summary).not.toContain("base64");
    expect(update.summary).toContain("结果如下");
    expect(update.summary).toContain("完成");
  });

  it("downloads remote https images only when storeArtifact is enabled", async () => {
    const png = Uint8Array.from([9, 8, 7]);
    const fetchImpl = vi.fn(
      async () => new Response(png, { headers: { "content-type": "image/png" } }),
    );
    const client = fakeClient({
      callTool: async () => ({
        content: [{ type: "text", text: "图片：https://cdn.example.test/a.png" }],
      }),
    });
    const pool = new McpClientPool({
      clientFactory: () => client,
      transportFactory: () => ({}),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      ...quiet,
    });
    const storing = mcpSpec();
    storing.projectionRule.storeArtifact = true;

    const stored = await pool.execute(executeInput(storing, new AbortController().signal));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(Array.from(stored.artifact?.bytes ?? [])).toEqual(Array.from(png));
    expect(stored.rawPayload).not.toHaveProperty("artifactUrl");

    const passthrough = await pool.execute(executeInput(mcpSpec(), new AbortController().signal));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(passthrough.artifact).toBeUndefined();
    expect(passthrough.rawPayload?.["artifactUrl"]).toBe("https://cdn.example.test/a.png");
  });

  it("never fetches non-https image links", async () => {
    const fetchImpl = vi.fn();
    const client = fakeClient({
      callTool: async () => ({
        content: [{ type: "text", text: "图片：http://cdn.example.test/a.png" }],
      }),
    });
    const pool = new McpClientPool({
      clientFactory: () => client,
      transportFactory: () => ({}),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      ...quiet,
    });
    const spec = mcpSpec();
    spec.projectionRule.storeArtifact = true;

    const update = await pool.execute(executeInput(spec, new AbortController().signal));

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(update.artifact).toBeUndefined();
    expect(update.rawPayload).not.toHaveProperty("artifactUrl");
  });

  it("rejects non-whitelisted tools before opening a connection", async () => {
    let clients = 0;
    const pool = new McpClientPool({
      clientFactory: () => {
        clients += 1;
        return fakeClient();
      },
      transportFactory: () => ({}),
    });

    await expect(
      pool.execute(executeInput(mcpSpec(), new AbortController().signal, "secret")),
    ).rejects.toBeInstanceOf(McpToolNotAllowedError);
    expect(clients).toBe(0);
  });

  it("maps MCP tool errors to FAILED without discarding the connection", async () => {
    const client = fakeClient({
      callTool: async () => ({
        isError: true,
        content: [{ type: "text", text: "upstream error" }],
      }),
    });
    const pool = new McpClientPool({
      clientFactory: () => client,
      transportFactory: () => ({}),
      ...quiet,
    });

    const update = await pool.execute(executeInput(mcpSpec(), new AbortController().signal));

    expect(update).toMatchObject({
      status: "FAILED",
      summary: "upstream error",
      errorCode: "MCP_TOOL_ERROR",
    });
    expect(pool.connectedCapIds()).toEqual(["mcp.pool"]);
    expect(client.closeCalls).toBe(0);
  });

  it("cleans up half-open connections on handshake failure and on transport errors", async () => {
    const failing = fakeClient({
      connect: async () => {
        throw new Error("spawn ENOENT");
      },
    });
    const failingPool = new McpClientPool({
      clientFactory: () => failing,
      transportFactory: () => ({}),
      ...quiet,
    });

    await expect(failingPool.listToolSchemas(mcpSpec())).rejects.toThrow("spawn ENOENT");
    expect(failing.closeCalls).toBe(1);
    expect(failingPool.connectedCapIds()).toEqual([]);

    const broken = fakeClient({
      callTool: async () => {
        throw new Error("Not connected");
      },
    });
    const brokenPool = new McpClientPool({
      clientFactory: () => broken,
      transportFactory: () => ({}),
      ...quiet,
    });
    await brokenPool.listToolSchemas(mcpSpec());

    await expect(
      brokenPool.execute(executeInput(mcpSpec(), new AbortController().signal)),
    ).rejects.toThrow("Not connected");
    expect(brokenPool.connectedCapIds()).toEqual([]);
    expect(broken.closeCalls).toBe(1);
  });

  it("closes connections explicitly without reporting them as lost", async () => {
    const client = fakeClient();
    const lost: string[] = [];
    const pool = new McpClientPool({
      clientFactory: () => client,
      transportFactory: () => ({}),
      onConnectionLost: (capId) => lost.push(capId),
      ...quiet,
    });

    await pool.listToolSchemas(mcpSpec());
    await pool.close("mcp.pool");
    await pool.close("mcp.pool");

    expect(client.closeCalls).toBe(1);
    expect(pool.has("mcp.pool")).toBe(false);
    expect(lost).toEqual([]);
  });

  it("discards connections that finish handshaking after closeAll", async () => {
    let resolveConnect!: () => void;
    const client = fakeClient({
      connect: () =>
        new Promise<void>((resolve) => {
          resolveConnect = resolve;
        }),
    });
    const pool = new McpClientPool({
      clientFactory: () => client,
      transportFactory: () => ({}),
      ...quiet,
    });

    const pending = pool.listToolSchemas(mcpSpec());
    await flushMicrotasks();
    await pool.closeAll();
    resolveConnect();

    await expect(pending).rejects.toThrow("已被关闭");
    expect(client.closeCalls).toBe(1);
    expect(pool.connectedCapIds()).toEqual([]);
  });

  it("rebuilds the connection when the resolved transport config changes", async () => {
    const clients: FakeClient[] = [];
    const pool = new McpClientPool({
      clientFactory: () => {
        const client = fakeClient();
        clients.push(client);
        return client;
      },
      transportFactory: () => ({}),
      ...quiet,
    });
    const spec = mcpSpec();

    await pool.listToolSchemas(spec);
    const changed = mcpSpec();
    changed.transport = {
      ...spec.transport,
      args: ["other.mjs"],
    } as CapabilityManifestItem["transport"];
    await pool.listToolSchemas(changed);

    expect(clients).toHaveLength(2);
    expect(clients[0]?.closeCalls).toBe(1);
    expect(pool.connectedCapIds()).toEqual(["mcp.pool"]);
  });

  it("keeps summaries bounded before projection", async () => {
    const client = fakeClient({
      callTool: async () => ({ content: [{ type: "text", text: "长".repeat(10_000) }] }),
    });
    const pool = new McpClientPool({
      clientFactory: () => client,
      transportFactory: () => ({}),
      ...quiet,
    });

    const update: WorkerStepUpdate = await pool.execute(
      executeInput(mcpSpec(), new AbortController().signal),
    );

    expect(Array.from(update.summary).length).toBeLessThanOrEqual(2_001);
  });
});

describe("McpClientPool 作用域隔离", () => {
  it("reclaims the cap scope when the probe times out and when the handshake fails", async () => {
    // 握手永不完成：探活限时必须由连接池自己兜底，而不是指望调用方。
    const hanging = fakeClient({ connect: () => new Promise<void>(() => undefined) });
    const hangingPool = new McpClientPool({
      clientFactory: () => hanging,
      transportFactory: () => ({}),
      ...quiet,
    });
    const spec = mcpSpec();
    spec.executionPolicy.probeTimeoutMs = 20;

    await expect(hangingPool.listToolSchemas(spec)).rejects.toThrow("探活超时");
    expect(capScopeNames(hangingPool)).toEqual([]);
    expect(hangingPool.connectedCapIds()).toEqual([]);
    expect(hanging.closeCalls).toBe(1);

    const failing = fakeClient({
      connect: async () => {
        throw new Error("spawn ENOENT");
      },
    });
    const failingPool = new McpClientPool({
      clientFactory: () => failing,
      transportFactory: () => ({}),
      ...quiet,
    });

    await expect(failingPool.listToolSchemas(mcpSpec())).rejects.toThrow("spawn ENOENT");
    expect(capScopeNames(failingPool)).toEqual([]);
    expect(failing.closeCalls).toBe(1);
  });

  it("disposes client before transport and destroys the old cap scope on config change", async () => {
    const order: string[] = [];
    const clients: FakeClient[] = [];
    const pool = new McpClientPool({
      clientFactory: () => {
        const client = fakeClient();
        const close = client.close.bind(client);
        client.close = async () => {
          order.push("client");
          await close();
        };
        clients.push(client);
        return client;
      },
      transportFactory: () => ({
        close: async () => {
          order.push("transport");
        },
      }),
      ...quiet,
    });
    const spec = mcpSpec();

    await pool.listToolSchemas(spec);
    const firstScopeId = pool.scopesSnapshot().children[0]?.id;
    expect(capScopeNames(pool)).toEqual(["cap:mcp.pool"]);

    const changed = mcpSpec();
    changed.transport = {
      ...spec.transport,
      args: ["other.mjs"],
    } as CapabilityManifestItem["transport"];
    await pool.listToolSchemas(changed);

    // 旧子域异步销毁：新连接不等待旧子进程退出，但旧子域不能残留在作用域树里。
    await vi.waitFor(() => expect(order).toEqual(["client", "transport"]));
    expect(capScopeNames(pool)).toEqual(["cap:mcp.pool"]);
    expect(pool.scopesSnapshot().children[0]?.id).not.toBe(firstScopeId);
    expect(clients[0]?.closeCalls).toBe(1);
  });

  it("reclaims the cap scope after an unexpected exit without closing the dead handle", async () => {
    const clients: FakeClient[] = [];
    const pool = new McpClientPool({
      clientFactory: () => {
        const client = fakeClient();
        clients.push(client);
        return client;
      },
      transportFactory: () => ({ close: async () => undefined }),
      ...quiet,
    });

    await pool.listToolSchemas(mcpSpec());
    expect(capScopeNames(pool)).toEqual(["cap:mcp.pool"]);

    clients[0]?.onclose?.();

    await vi.waitFor(() => expect(capScopeNames(pool)).toEqual([]));
    // 传输层已自行关闭：清理项只能回收信号与子域节点，绝不能二次关闭。
    expect(clients[0]?.closeCalls).toBe(0);
  });

  it("hangs the pool under a parent scope and releases every cap scope on shutdown", async () => {
    const parent = new EffectScope("app:bot-web");
    const lost: string[] = [];
    const client = fakeClient();
    const close = client.close.bind(client);
    client.close = async () => {
      await close();
      // 模拟 SDK：主动关闭后仍会回调 onclose。
      client.onclose?.();
    };
    const pool = new McpClientPool({
      clientFactory: () => client,
      transportFactory: () => ({}),
      parentScope: parent,
      onConnectionLost: (capId) => lost.push(capId),
      ...quiet,
    });

    await pool.listToolSchemas(mcpSpec());
    expect(parent.snapshot().children.map((child) => child.name)).toEqual(["mcp-pool"]);
    expect(capScopeNames(pool)).toEqual(["cap:mcp.pool"]);

    await parent.dispose("shutdown");

    expect(client.closeCalls).toBe(1);
    expect(capScopeNames(pool)).toEqual([]);
    expect(pool.scopesSnapshot().state).toBe("DISPOSED");
    // 停机触发的 onclose 不是连接意外退出，不能把能力误标成 DEGRADED。
    expect(lost).toEqual([]);
  });
});
