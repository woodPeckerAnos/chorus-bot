import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { McpClientLike, McpTransportConfig } from "../mcp-adapter.js";
import { McpClientPool } from "../mcp-client-pool.js";
import { DefaultCapabilityRegistry } from "../registry.js";

interface FakeClient extends McpClientLike {
  closeCalls: number;
  /** 握手时拿到的传输标识；用来把 client 关联回具体能力。 */
  cap: string | undefined;
}

function fakeClient(): FakeClient {
  const client: FakeClient = {
    closeCalls: 0,
    cap: undefined,
    connect: async (transport) => {
      client.cap = (transport as { cap?: string } | null | undefined)?.cap;
    },
    listTools: async () => ({
      tools: [
        { name: "search", description: "Search", inputSchema: { type: "object" } },
        { name: "generate_image", description: "Generate", inputSchema: { type: "object" } },
      ],
    }),
    callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
    close: async () => {
      client.closeCalls += 1;
    },
  };
  return client;
}

const BASE_MANIFEST = `
capabilities:
  - capId: search
    domain: 信息检索
    summaryForRouter: 搜索实时信息
    latencyTier: MEDIUM
    defaultPosture: BRIDGE
    transport:
      type: mcp_stdio
      command: node
      args: [search.mjs]
      allowedTools: [search]
    executionPolicy: { timeoutMs: 1000, probeTimeoutMs: 500 }
    projectionRule: { targetSlot: verified_facts }

  - capId: image_gen
    domain: 图像创作
    summaryForRouter: 绘制插画
    latencyTier: LONG
    defaultPosture: BRIDGE
    transport:
      type: mcp_stdio
      command: node
      args: [image.mjs]
      allowedTools: [generate_image]
    executionPolicy: { timeoutMs: 1000, probeTimeoutMs: 500 }
    projectionRule: { targetSlot: pending_sparks }
`;

const SEARCH_ONLY_MANIFEST = `
capabilities:
  - capId: search
    domain: 信息检索
    summaryForRouter: 搜索实时信息
    latencyTier: MEDIUM
    defaultPosture: BRIDGE
    transport:
      type: mcp_stdio
      command: node
      args: [search.mjs]
      allowedTools: [search]
    executionPolicy: { timeoutMs: 1000, probeTimeoutMs: 500 }
    projectionRule: { targetSlot: verified_facts }
`;

describe("DefaultCapabilityRegistry 热重载的作用域闭环", () => {
  let directory: string;
  let manifestPath: string;
  let pool: McpClientPool;
  let clients: FakeClient[];
  let registry: DefaultCapabilityRegistry;

  const capScopeNames = (): readonly string[] =>
    pool
      .scopesSnapshot()
      .children.map((child) => child.name)
      .sort();
  const clientFor = (cap: string): FakeClient | undefined =>
    clients.find((client) => client.cap === cap);

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "chorus-registry-scope-"));
    manifestPath = path.join(directory, "capabilities.yaml");
    await writeFile(manifestPath, BASE_MANIFEST, "utf8");
    clients = [];
    pool = new McpClientPool({
      clientFactory: () => {
        const client = fakeClient();
        clients.push(client);
        return client;
      },
      transportFactory: (spec: McpTransportConfig) => ({
        cap: spec.type === "mcp_stdio" ? `${spec.command} ${spec.args.join(" ")}` : spec.type,
      }),
      diagnostics: () => undefined,
    });
    registry = new DefaultCapabilityRegistry({ env: {} });
    registry.registerExecutor("mcp_stdio", pool);
    await registry.loadManifestFromYaml(manifestPath);
    await registry.probeAll();
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("destroys the cap scope of a capability removed by reloadFromYaml", async () => {
    expect(capScopeNames()).toEqual(["cap:image_gen", "cap:search"]);

    await writeFile(manifestPath, SEARCH_ONLY_MANIFEST, "utf8");
    const outcome = await registry.reloadFromYaml(manifestPath);

    expect(outcome).toEqual({ ok: true, changed: true });
    expect(capScopeNames()).toEqual(["cap:search"]);
    // 已移除能力的旧子域必须销毁；未变更的健康能力不能被误伤。
    expect(clientFor("node image.mjs")?.closeCalls).toBe(1);
    expect(clientFor("node search.mjs")?.closeCalls).toBe(0);
    expect(registry.status().items.map((item) => item.capId)).toEqual(["search"]);
  });

  it("keeps healthy cap scopes ACTIVE when the reloaded YAML is invalid", async () => {
    const brokenPath = path.join(directory, "broken.yaml");
    await writeFile(brokenPath, "capabilities: [", "utf8");

    const outcome = await registry.reloadFromYaml(brokenPath);

    expect(outcome.ok).toBe(false);
    // 校验失败必须完全不触碰现有条目、健康快照与任何子域。
    expect(capScopeNames()).toEqual(["cap:image_gen", "cap:search"]);
    expect(pool.scopesSnapshot().children.every((child) => child.state === "ACTIVE")).toBe(true);
    expect(clients.every((client) => client.closeCalls === 0)).toBe(true);
    const status = registry.status();
    expect(status.items.map((item) => item.state)).toEqual(["HEALTHY", "HEALTHY"]);
    expect(status.reloadError).toEqual(expect.any(String));
  });

  it("releases every cap scope when the registry scope is disposed", async () => {
    expect(registry.scope.name).toBe("capability-registry");

    await registry.close();

    expect(pool.scopesSnapshot().children).toEqual([]);
    expect(clients.every((client) => client.closeCalls === 1)).toBe(true);
  });
});
