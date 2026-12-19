import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createWebBot, type WebBot } from "../../apps/bot-web-server/src/app.js";
import { createHttpApp } from "../../apps/bot-web-server/src/routes.js";
import { waitUntil } from "./helpers/harness.js";
import { testLlm } from "./helpers/web-bot.js";

const configDirectory = fileURLToPath(new URL("./fixtures/config", import.meta.url));
const stubPath = fileURLToPath(new URL("./fixtures/stub-mcp-server.mjs", import.meta.url));
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const nodeCommand = JSON.stringify(process.execPath);
const stubArgs = `[${JSON.stringify(stubPath)}]`;

/** 缺密钥 / 不可达 / 禁用的清单：三项都不得阻断进程启动。 */
const DEGRADE_MANIFEST = `
capabilities:
  - capId: stub_search
    domain: 信息检索
    summaryForRouter: 测试检索
    latencyTier: MEDIUM
    defaultPosture: BRIDGE
    transport:
      type: mcp_stdio
      command: ${nodeCommand}
      args: ${stubArgs}
      env: { STUB_MCP_DELAY_MS: "10" }
      allowedTools: [search, extract]
    executionPolicy: { timeoutMs: 5000, probeTimeoutMs: 3000 }
    projectionRule: { targetSlot: verified_facts, maxSummaryChars: 50 }

  - capId: stub_image
    domain: 图像创作
    summaryForRouter: 测试生图
    latencyTier: LONG
    defaultPosture: BRIDGE
    holdFallbackMs: 0
    transport:
      type: mcp_stdio
      command: ${nodeCommand}
      args: ${stubArgs}
      env: { REPLICATE_API_TOKEN: "\${MISSING_STUB_TOKEN}" }
      allowedTools: [generate_image]
    executionPolicy: { timeoutMs: 5000, probeTimeoutMs: 3000 }
    projectionRule: { targetSlot: pending_sparks, storeArtifact: true }

  - capId: unreachable_cap
    domain: 不可达
    summaryForRouter: 永远连不上
    latencyTier: MEDIUM
    defaultPosture: BRIDGE
    transport:
      type: mcp_stdio
      command: chorus-missing-mcp-binary
      args: []
      allowedTools: [whatever]
    executionPolicy: { timeoutMs: 2000, probeTimeoutMs: 1500 }
    projectionRule: { targetSlot: verified_facts }

  - capId: disabled_cap
    enabled: false
    domain: 已禁用
    summaryForRouter: 显式关闭
    latencyTier: FAST
    defaultPosture: DIRECT
    transport:
      type: mcp_stdio
      command: ${nodeCommand}
      args: ${stubArgs}
      allowedTools: [search]
    executionPolicy: { timeoutMs: 2000 }
    projectionRule: { targetSlot: verified_facts }
`;

/** 两项能力都指向本地 stub：用于验证真实 MCP 调用、产物落盘与冷场推送。 */
const HEALTHY_MANIFEST = `
capabilities:
  - capId: stub_search
    domain: 信息检索
    summaryForRouter: 测试检索
    latencyTier: MEDIUM
    defaultPosture: BRIDGE
    transport:
      type: mcp_stdio
      command: ${nodeCommand}
      args: ${stubArgs}
      env: { STUB_MCP_DELAY_MS: "10" }
      allowedTools: [search]
    executionPolicy: { timeoutMs: 5000, probeTimeoutMs: 3000 }
    projectionRule: { targetSlot: verified_facts, maxSummaryChars: 50 }

  - capId: stub_image
    domain: 图像创作
    summaryForRouter: 测试生图
    latencyTier: LONG
    defaultPosture: BRIDGE
    holdFallbackMs: 0
    transport:
      type: mcp_stdio
      command: ${nodeCommand}
      args: ${stubArgs}
      env: { STUB_MCP_DELAY_MS: "10" }
      allowedTools: [generate_image]
    executionPolicy: { timeoutMs: 5000, probeTimeoutMs: 3000 }
    projectionRule: { targetSlot: pending_sparks, storeArtifact: true, maxSummaryChars: 50 }
`;

describe("MCP 降级与 idleTick Spark 推送 E2E", () => {
  let directory: string;
  let dataDirectory: string;
  let capabilitiesPath: string;
  let bot: WebBot | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "chorus-e2e-mcp-"));
    dataDirectory = path.join(directory, "data");
    capabilitiesPath = path.join(directory, "capabilities.yaml");
  });

  afterEach(async () => {
    // 必须关闭组合根：否则常驻 stdio 子进程会一直留在进程组里。
    await bot?.close();
    bot = undefined;
    await rm(directory, { recursive: true, force: true });
  });

  it("缺密钥、不可达与禁用的能力只降级自身，服务秒启且如实报告", async () => {
    await writeFile(capabilitiesPath, DEGRADE_MANIFEST, "utf8");

    bot = await createWebBot({
      configDirectory,
      capabilitiesPath,
      dataDirectory,
      llm: testLlm(),
      env: {},
      idleTickIntervalMs: 0,
      watchModels: false,
    });
    const app = createHttpApp(bot);

    const status = bot.capabilitiesStatus();
    expect(status).toMatchObject({ total: 4, healthy: 1, degraded: 2, disabled: 1 });
    const byId = new Map(status.items.map((item) => [item.capId, item]));
    expect(byId.get("stub_search")).toMatchObject({
      state: "HEALTHY",
      transportType: "mcp_stdio",
      exposedTools: ["search"],
    });
    expect(byId.get("stub_image")).toMatchObject({
      state: "DEGRADED",
      missingEnvVars: ["MISSING_STUB_TOKEN"],
      exposedTools: [],
    });
    expect(byId.get("stub_image")?.error).toContain("缺少环境变量: MISSING_STUB_TOKEN");
    expect(byId.get("unreachable_cap")?.state).toBe("DEGRADED");
    expect(byId.get("disabled_cap")).toMatchObject({ state: "DISABLED", enabled: false });

    // Tier 1 只剩健康能力；降级能力绝不接收必败任务。
    expect(bot.registry.listRouterCards().map((card) => card.capId)).toEqual(["stub_search"]);
    expect(bot.registry.hasCapability("stub_image")).toBe(false);
    expect(bot.registry.listUnavailableCards?.().map((card) => card.capId)).toEqual([
      "stub_image",
      "unreachable_cap",
      "disabled_cap",
    ]);

    const health = await app.request("/api/health");
    expect(health.status).toBe(200);
    const healthBody = (await health.json()) as { capabilities: { degraded: number } };
    expect(healthBody.capabilities.degraded).toBe(2);

    const capabilities = await app.request("/api/capabilities");
    const capabilityBody = (await capabilities.json()) as {
      capabilities: Array<{ state: string }>;
    };
    expect(capabilityBody.capabilities.map((item) => item.state)).toEqual([
      "HEALTHY",
      "DEGRADED",
      "DEGRADED",
      "DISABLED",
    ]);
  });

  it("生图结果落盘为产物，冷场 idleTick 主动推送一次且不重复播报", async () => {
    await writeFile(capabilitiesPath, HEALTHY_MANIFEST, "utf8");
    const sessionId = "e2e-mcp";

    bot = await createWebBot({
      configDirectory,
      capabilitiesPath,
      dataDirectory,
      llm: testLlm({
        onStructured: (request) =>
          request.profile === "step0_fast"
            ? {
                posture: "BRIDGE",
                intentNature: "EXPLICIT_TOOL_REQUEST",
                actionsToSpawn: [
                  {
                    actionId: "img-1",
                    capId: "stub_image",
                    intent: "画一张插画",
                    triggerEvidence: "画一张图",
                  },
                ],
              }
            : { shouldRemember: false, category: "REJECTED", fact: "", evidenceQuote: "" },
        onToolPlan: () => ({
          toolCalls: [{ id: "call-1", name: "generate_image", arguments: {} }],
        }),
        onStreamChat: (request) =>
          request.dynamicSystemContext?.includes("turnId=spark:") === true
            ? ["插画好了，", "给你看看。"]
            : ["我先接着聊，", "稍等。"],
      }),
      env: {},
      idleTickIntervalMs: 0,
      idlePushThresholdMs: 50,
      watchModels: false,
    });
    expect(bot.capabilitiesStatus()).toMatchObject({ healthy: 2, degraded: 0 });
    const app = createHttpApp(bot);

    const response = await app.request(`/api/sessions/${sessionId}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "帮我画一张图", coalesceMs: 0 }),
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { stance: { posture: string } }).stance.posture).toBe(
      "BRIDGE",
    );

    // 慢任务完成后，Spark 只带短 artifactUrl，Base64 不进入 MindState。
    const current = bot;
    await waitUntil(async () => (await current.mindStates.get(sessionId)).pendingSparks.length > 0);
    const spark = (await bot.mindStates.get(sessionId)).pendingSparks[0];
    expect(spark?.artifactUrl).toMatch(/^\/api\/artifacts\/[a-zA-Z0-9_-]+$/u);
    expect(spark?.summary).not.toContain("base64");
    const artifactUrl = spark?.artifactUrl ?? "";
    const artifactId = artifactUrl.split("/").pop() ?? "";

    const artifact = await bot.artifacts.read(artifactId);
    expect(artifact?.mimeType).toBe("image/png");
    expect(Buffer.from(artifact?.bytes ?? new Uint8Array()).toString("base64")).toBe(PNG_BASE64);
    expect(await readdir(path.join(dataDirectory, "artifacts"))).toContain(`${artifactId}.png`);

    const httpArtifact = await app.request(artifactUrl);
    expect(httpArtifact.status).toBe(200);
    expect(httpArtifact.headers.get("content-type")).toBe("image/png");

    // 等 BRIDGE 暖场说完，再让会话冷场超过阈值，驱动一次 idleTick。
    await waitUntil(async () =>
      (await current.eventLog.replay(sessionId)).some((event) => event.type === "BOT_SPOKE"),
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    await bot.runIdleTick();

    await waitUntil(
      async () =>
        (await current.eventLog.replay(sessionId)).filter((event) => event.type === "BOT_SPOKE")
          .length >= 2,
    );
    const spoken = (await bot.eventLog.replay(sessionId)).filter(
      (event) => event.type === "BOT_SPOKE",
    );
    expect(spoken[1]?.type === "BOT_SPOKE" ? spoken[1].consumedSparkIds : []).toEqual([
      spark?.sparkId,
    ]);
    expect((await bot.mindStates.get(sessionId)).pendingSparks).toEqual([]);

    // 同一个 Spark 绝不重复播报。
    await bot.runIdleTick();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      (await bot.eventLog.replay(sessionId)).filter((event) => event.type === "BOT_SPOKE"),
    ).toHaveLength(2);

    // 刷新后不丢图：内核在消费 Spark 之前把产物地址固化进 BOT_SPOKE。
    expect(spoken[1]?.type === "BOT_SPOKE" ? spoken[1].artifactUrls : undefined).toEqual([
      artifactUrl,
    ]);

    // 重启组合根后重放历史：pendingSparks 已空，图片只能来自事件自身。
    await bot.close();
    bot = undefined;
    const restarted = await createWebBot({
      configDirectory,
      capabilitiesPath,
      dataDirectory,
      llm: testLlm(),
      env: {},
      idleTickIntervalMs: 0,
      watchModels: false,
      probeCapabilities: false,
    });
    bot = restarted;
    const restartedApp = createHttpApp(restarted);

    const replay = await restartedApp.request(`/api/sessions/${sessionId}/events`);
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as {
      events: Array<{ type: string; artifactUrls?: readonly string[] }>;
    };
    const replayedSpoke = replayBody.events.filter((event) => event.type === "BOT_SPOKE").at(-1);
    expect(replayedSpoke?.artifactUrls).toEqual([artifactUrl]);
    expect((await restarted.mindStates.get(sessionId)).pendingSparks).toEqual([]);

    const replayedArtifact = await restartedApp.request(artifactUrl);
    expect(replayedArtifact.status).toBe(200);
    expect(replayedArtifact.headers.get("content-type")).toBe("image/png");
  });
});
