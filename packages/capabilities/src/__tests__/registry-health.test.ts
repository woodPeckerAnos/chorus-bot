import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { CapabilityExecutor, ToolJsonSchema } from "@chorus-bot/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DefaultCapabilityRegistry, type ClosableExecutor } from "../registry.js";

type Behavior = (signal: AbortSignal | undefined) => Promise<readonly ToolJsonSchema[]>;

function tool(name: string): ToolJsonSchema {
  return { name, description: `${name} tool`, inputSchema: { type: "object" } };
}

/** 可控探活执行器：按 capId 决定返回工具、失败或永久挂起，并记录关闭调用。 */
class FakeProbeExecutor implements CapabilityExecutor, ClosableExecutor {
  public readonly closedCapIds: string[] = [];
  public readonly listCalls: string[] = [];
  public closeAllCalls = 0;
  readonly #behaviors: Readonly<Record<string, Behavior>>;

  public constructor(behaviors: Readonly<Record<string, Behavior>>) {
    this.#behaviors = behaviors;
  }

  public async listToolSchemas(
    spec: Parameters<CapabilityExecutor["listToolSchemas"]>[0],
    signal?: AbortSignal,
  ): Promise<readonly ToolJsonSchema[]> {
    this.listCalls.push(spec.capId);
    const behavior = this.#behaviors[spec.capId];
    if (behavior === undefined) {
      throw new Error(`unexpected probe: ${spec.capId}`);
    }
    return behavior(signal);
  }

  public async execute(): Promise<never> {
    throw new Error("not used");
  }

  public async close(capId: string): Promise<void> {
    this.closedCapIds.push(capId);
  }

  public async closeAll(): Promise<void> {
    this.closeAllCalls += 1;
  }
}

const BASE_MANIFEST = `
capabilities:
  - capId: disabled_cap
    enabled: false
    domain: 测试
    summaryForRouter: 已禁用能力
    latencyTier: FAST
    defaultPosture: DIRECT
    transport: { type: mcp_sse, endpoint: "https://example.test/sse", allowedTools: [search] }
    executionPolicy: { timeoutMs: 1000 }
    projectionRule: { targetSlot: verified_facts }

  - capId: search
    domain: 信息检索
    summaryForRouter: 搜索实时信息
    latencyTier: MEDIUM
    defaultPosture: BRIDGE
    transport:
      type: mcp_streamable_http
      endpoint: https://mcp.example.test/mcp
      headers: { Authorization: "Bearer \${TEST_SEARCH_KEY}" }
      allowedTools: [search, extract]
    executionPolicy: { timeoutMs: 1000, probeTimeoutMs: 200 }
    projectionRule: { targetSlot: verified_facts }

  - capId: image_gen
    domain: 图像创作
    summaryForRouter: 绘制插画
    latencyTier: LONG
    defaultPosture: BRIDGE
    transport:
      type: mcp_stdio
      command: npx
      args: ["-y", "@example/image-gen"]
      env: { REPLICATE_API_TOKEN: "\${TEST_IMAGE_TOKEN}" }
      allowedTools: [generate_image]
    executionPolicy: { timeoutMs: 1000, probeTimeoutMs: 200 }
    projectionRule: { targetSlot: pending_sparks, storeArtifact: true }

  - capId: timeout_cap
    domain: 超时
    summaryForRouter: 探活会超时的能力
    latencyTier: MEDIUM
    defaultPosture: BRIDGE
    transport: { type: mcp_sse, endpoint: "https://slow.example.test/sse", allowedTools: [slow] }
    executionPolicy: { timeoutMs: 1000, probeTimeoutMs: 30 }
    projectionRule: { targetSlot: verified_facts }

  - capId: empty_cap
    domain: 空交集
    summaryForRouter: 与服务端工具无交集
    latencyTier: MEDIUM
    defaultPosture: BRIDGE
    transport: { type: mcp_sse, endpoint: "https://empty.example.test/sse", allowedTools: [nothing] }
    executionPolicy: { timeoutMs: 1000, probeTimeoutMs: 200 }
    projectionRule: { targetSlot: verified_facts }

  - capId: local_cap
    domain: 本地
    summaryForRouter: 本地能力
    latencyTier: FAST
    defaultPosture: DIRECT
    transport: { type: local_ts, handlerKey: local, allowedTools: [sleep] }
    executionPolicy: { timeoutMs: 1000 }
    projectionRule: { targetSlot: verified_facts }
`;

const RELOAD_MANIFEST = `
capabilities:
  - capId: search
    domain: 信息检索
    summaryForRouter: 搜索实时信息
    latencyTier: MEDIUM
    defaultPosture: BRIDGE
    transport:
      type: mcp_streamable_http
      endpoint: https://mcp.example.test/mcp
      headers: { Authorization: "Bearer \${TEST_SEARCH_KEY}" }
      allowedTools: [search, extract]
    executionPolicy: { timeoutMs: 1000, probeTimeoutMs: 200 }
    projectionRule: { targetSlot: verified_facts }

  - capId: image_gen
    domain: 图像创作
    summaryForRouter: 绘制插画
    latencyTier: LONG
    defaultPosture: BRIDGE
    transport:
      type: mcp_stdio
      command: npx
      args: ["-y", "@example/image-gen"]
      env: { REPLICATE_API_TOKEN: "\${TEST_IMAGE_TOKEN}" }
      allowedTools: [generate_image]
    executionPolicy: { timeoutMs: 1000, probeTimeoutMs: 200 }
    projectionRule: { targetSlot: pending_sparks, storeArtifact: true }

  - capId: fresh_cap
    domain: 新增
    summaryForRouter: 重载后新增的能力
    latencyTier: FAST
    defaultPosture: DIRECT
    transport: { type: mcp_sse, endpoint: "https://fresh.example.test/sse", allowedTools: [fresh] }
    executionPolicy: { timeoutMs: 1000, probeTimeoutMs: 200 }
    projectionRule: { targetSlot: verified_facts }

  - capId: local_cap
    domain: 本地
    summaryForRouter: 本地能力
    latencyTier: FAST
    defaultPosture: DIRECT
    transport: { type: local_ts, handlerKey: local, allowedTools: [sleep] }
    executionPolicy: { timeoutMs: 1000 }
    projectionRule: { targetSlot: verified_facts }
`;

function behaviors(): Record<string, Behavior> {
  return {
    search: async () => [tool("search"), tool("secret")],
    image_gen: async () => [tool("generate_image")],
    // 刻意忽略 AbortSignal：注册表必须靠 race 限时，而不是指望执行器自觉。
    timeout_cap: () => new Promise<readonly ToolJsonSchema[]>(() => undefined),
    empty_cap: async () => [tool("other")],
    local_cap: async () => [tool("sleep")],
    fresh_cap: async () => [tool("fresh")],
  };
}

describe("DefaultCapabilityRegistry 探活、降级与热重载", () => {
  let directory: string;
  let manifestPath: string;
  let env: Record<string, string | undefined>;
  let executor: FakeProbeExecutor;
  let registry: DefaultCapabilityRegistry;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "chorus-registry-"));
    manifestPath = path.join(directory, "capabilities.yaml");
    await writeFile(manifestPath, BASE_MANIFEST, "utf8");
    env = { TEST_SEARCH_KEY: "tvly-secret-value" };
    executor = new FakeProbeExecutor(behaviors());
    registry = new DefaultCapabilityRegistry({ env });
    registry.registerExecutor("mcp_stdio", executor);
    registry.registerExecutor("mcp_streamable_http", executor);
    registry.registerExecutor("mcp_sse", executor);
    registry.registerExecutor("local_ts", executor);
    await registry.loadManifestFromYaml(manifestPath);
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("启动探活把缺密钥、超时、空交集与禁用逐项分类，且只暴露变量名", async () => {
    const summary = await registry.probeAll();

    expect(summary).toMatchObject({ total: 6, healthy: 2, degraded: 3, disabled: 1 });
    expect(summary.reloadError).toBeUndefined();
    const byId = new Map(summary.items.map((item) => [item.capId, item]));

    expect(byId.get("search")).toMatchObject({
      state: "HEALTHY",
      transportType: "mcp_streamable_http",
      enabled: true,
      requiredEnvVars: ["TEST_SEARCH_KEY"],
      missingEnvVars: [],
      exposedTools: ["search"],
    });
    expect(byId.get("search")?.latencyMs).toBeGreaterThanOrEqual(0);
    expect(byId.get("search")?.error).toBeUndefined();
    expect(byId.get("disabled_cap")).toMatchObject({
      state: "DISABLED",
      enabled: false,
      exposedTools: [],
    });
    expect(byId.get("image_gen")).toMatchObject({
      state: "DEGRADED",
      transportType: "mcp_stdio",
      requiredEnvVars: ["TEST_IMAGE_TOKEN"],
      missingEnvVars: ["TEST_IMAGE_TOKEN"],
      exposedTools: [],
    });
    expect(byId.get("image_gen")?.error).toContain("缺少环境变量: TEST_IMAGE_TOKEN");
    expect(byId.get("timeout_cap")?.error).toContain("探活超时");
    expect(byId.get("empty_cap")?.error).toContain("无交集");
    expect(JSON.stringify(summary)).not.toContain("tvly-secret-value");

    // 缺密钥与已禁用的能力既不发起网络请求，也不 spawn 子进程。
    expect(executor.listCalls).not.toContain("image_gen");
    expect(executor.listCalls).not.toContain("disabled_cap");
    // 失败连接必须被关闭，不能留下半开句柄。
    expect(executor.closedCapIds).toContain("timeout_cap");
    expect(executor.closedCapIds).toContain("empty_cap");
  });

  it("解析后的密钥只进入 Tier 2 spec，不进入 Tier 1 名片", () => {
    const spec = registry.getSpec("search");
    expect(
      spec.transport.type === "mcp_streamable_http"
        ? spec.transport.headers?.["Authorization"]
        : undefined,
    ).toBe("Bearer tvly-secret-value");
    expect(JSON.stringify(registry.listRouterCards())).not.toContain("tvly-secret-value");
  });

  it("降级能力自动从 Tier 1 剔除，hasCapability 返回 false", async () => {
    // 探活前保持“已登记即可路由”的既有语义（仅排除显式 enabled:false）。
    expect(registry.listRouterCards().map((card) => card.capId)).toEqual([
      "search",
      "image_gen",
      "timeout_cap",
      "empty_cap",
      "local_cap",
    ]);
    expect(registry.hasCapability("image_gen")).toBe(true);

    await registry.probeAll();

    expect(registry.listRouterCards().map((card) => card.capId)).toEqual(["search", "local_cap"]);
    expect(registry.hasCapability("image_gen")).toBe(false);
    expect(registry.hasCapability("timeout_cap")).toBe(false);
    expect(registry.hasCapability("disabled_cap")).toBe(false);
    expect(registry.listUnavailableCards().map((card) => card.capId)).toEqual([
      "disabled_cap",
      "image_gen",
      "timeout_cap",
      "empty_cap",
    ]);
  });

  it("YAML 语法或 Zod 校验失败时保留旧路由与旧连接，仅记录 reloadError", async () => {
    await registry.probeAll();
    const closedBefore = [...executor.closedCapIds];

    const brokenPath = path.join(directory, "broken.yaml");
    await writeFile(brokenPath, "capabilities: [", "utf8");
    const syntax = await registry.reloadFromYaml(brokenPath);
    expect(syntax.ok).toBe(false);

    const schemaPath = path.join(directory, "schema.yaml");
    await writeFile(
      schemaPath,
      "capabilities:\n  - capId: broken\n    domain: x\n    summaryForRouter: y\n    latencyTier: FAST\n    defaultPosture: DIRECT\n    transport: { type: local_ts, handlerKey: h, allowedTools: [a] }\n    executionPolicy: { timeoutMs: -1 }\n    projectionRule: { targetSlot: verified_facts }\n",
      "utf8",
    );
    const schema = await registry.reloadFromYaml(schemaPath);
    expect(schema).toEqual({ ok: false, error: expect.any(String) });

    expect(registry.listRouterCards().map((card) => card.capId)).toEqual(["search", "local_cap"]);
    expect(registry.status().reloadError).toEqual(expect.any(String));
    expect(executor.closedCapIds).toEqual(closedBefore);
  });

  it("校验通过时原子替换视图、关闭已移除连接并重新探活未变更的降级能力", async () => {
    const initial = await registry.probeAll();
    expect(initial.items.find((item) => item.capId === "image_gen")?.state).toBe("DEGRADED");
    executor.closedCapIds.length = 0;

    // 用户补完环境变量后一键重载：未变更但此前 DEGRADED 的能力必须恢复。
    env["TEST_IMAGE_TOKEN"] = "r8-token";
    await writeFile(manifestPath, RELOAD_MANIFEST, "utf8");
    const outcome = await registry.reloadFromYaml(manifestPath);

    expect(outcome).toEqual({ ok: true, changed: true });
    expect(registry.listRouterCards().map((card) => card.capId)).toEqual([
      "search",
      "image_gen",
      "fresh_cap",
      "local_cap",
    ]);
    const status = registry.status();
    expect(status.reloadError).toBeUndefined();
    expect(status.lastReloadAt).toEqual(expect.any(String));
    expect(status.items.find((item) => item.capId === "image_gen")).toMatchObject({
      state: "HEALTHY",
      missingEnvVars: [],
      exposedTools: ["generate_image"],
    });
    expect(executor.closedCapIds).toContain("timeout_cap");
    expect(executor.closedCapIds).toContain("empty_cap");
    expect(() => registry.getSpec("timeout_cap")).toThrow("Unknown capability");
  });

  it("内容未变更时报告 changed:false 并保持健康连接", async () => {
    await registry.probeAll();
    executor.closedCapIds.length = 0;
    executor.listCalls.length = 0;

    expect(await registry.reloadFromYaml(manifestPath)).toEqual({ ok: true, changed: false });
    // 未变更的健康能力不关闭连接；只有本来就失败的探活才继续清理。
    expect(executor.closedCapIds).not.toContain("search");
    expect(executor.closedCapIds).not.toContain("local_cap");
    expect(new Set(executor.closedCapIds)).toEqual(new Set(["timeout_cap", "empty_cap"]));
    // 仍然重新探活：补完环境变量或拉起本地服务后可以一键恢复。
    expect(executor.listCalls).toContain("search");
  });

  it("常驻连接意外退出时 markDegraded 立即把能力移出 Tier 1", async () => {
    await registry.probeAll();
    expect(registry.hasCapability("search")).toBe(true);

    registry.markDegraded("search", "MCP 连接已关闭");

    expect(registry.hasCapability("search")).toBe(false);
    expect(registry.listRouterCards().map((card) => card.capId)).toEqual(["local_cap"]);
    expect(registry.status().items.find((item) => item.capId === "search")).toMatchObject({
      state: "DEGRADED",
      error: "MCP 连接已关闭",
    });
  });

  it("close() 关闭全部常驻连接", async () => {
    await registry.probeAll();
    await registry.close();
    expect(executor.closeAllCalls).toBe(1);
  });
});
