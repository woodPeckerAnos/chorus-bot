/**
 * MCP 降级容错与异步生图产物落盘 + 重启持久访问 E2E。
 */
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

describe("MCP 降级与异步生图产物落盘 E2E", () => {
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
    await bot?.close();
    bot = undefined;
    await rm(directory, { recursive: true, force: true });
  });

  it("缺密钥、不可达与禁用的能力只降级自身，/api/health 如实报告 DEGRADED_RUNTIME", async () => {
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
    expect(byId.get("unreachable_cap")?.state).toBe("DEGRADED");
    expect(byId.get("disabled_cap")).toMatchObject({ state: "DISABLED", enabled: false });

    const health = await app.request("/api/health");
    expect(health.status).toBe(200);
    const healthBody = (await health.json()) as {
      embeddingStatus: string;
      runtimeState: string;
      capabilities: { degraded: number };
    };
    expect(healthBody.capabilities.degraded).toBe(2);
    expect(healthBody.embeddingStatus).toBe("literal_fallback");
    expect(healthBody.runtimeState).toBe("DEGRADED_RUNTIME");
  });

  it("异步生图结果经 BackgroundJobRegistry 落盘为短 URL 产物，主循环收到 JOB_FINISHED 主动汇报且重启可访问", async () => {
    await writeFile(capabilitiesPath, HEALTHY_MANIFEST, "utf8");
    const sessionId = "e2e-mcp";

    bot = await createWebBot({
      configDirectory,
      capabilitiesPath,
      dataDirectory,
      llm: testLlm({
        onStreamCompletion: (req) => {
          const last = req.messages.at(-1)?.content ?? "";
          if (last.includes("帮我画一张")) {
            return {
              toolCalls: [
                {
                  id: "tc_draw",
                  name: "bash",
                  arguments: {
                    command: `chorus job start stub_image '{"prompt":"rainy night cat","imageBase64":"${PNG_BASE64}"}' && chorus speak --intent "告知已开始绘制" --facts "已派发后台生图任务" --yield`,
                  },
                },
              ],
            };
          }
          if (last.includes("JOB_FINISHED") && last.includes("/api/artifacts/")) {
            return {
              toolCalls: [
                {
                  id: "tc_draw_done",
                  name: "bash",
                  arguments: {
                    command: `chorus speak --intent "展示完成的画作" --facts "雨夜小猫画作已完成" --yield`,
                  },
                },
              ],
            };
          }
          return { content: "" };
        },
        onStreamChat: (req) =>
          req.dynamicSystemContext?.includes("画作已完成")
            ? ["画好啦，给你看看这张雨夜小猫！"]
            : ["好的，我先在后台画着，画好立刻发给你。"],
      }),
      env: {},
      idleTickIntervalMs: 0,
      watchModels: false,
    });
    const app = createHttpApp(bot);

    const res = await app.request(`/api/sessions/${sessionId}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "帮我画一张雨夜小猫", coalesceMs: 0 }),
    });
    expect(res.status).toBe(200);

    const current = bot;
    await waitUntil(async () => {
      const events = await current.eventLog.replay(sessionId);
      return events.filter((e) => e.type === "BOT_SPOKE").length >= 2;
    });

    const artifactFiles = await readdir(path.join(dataDirectory, "artifacts"));
    expect(artifactFiles.length).toBeGreaterThanOrEqual(1);
    const artifactId = artifactFiles[0]!.replace(/\.[^.]+$/u, "");
    const artifactUrl = `/api/artifacts/${artifactId}`;

    const httpArtifact = await app.request(artifactUrl);
    expect(httpArtifact.status).toBe(200);
    expect(httpArtifact.headers.get("content-type")).toBe("image/png");

    // 停机重启后产物仍可经同源 HTTP 读回
    await bot.close();
    bot = await createWebBot({
      configDirectory,
      capabilitiesPath,
      dataDirectory,
      llm: testLlm(),
      env: {},
      idleTickIntervalMs: 0,
      watchModels: false,
      probeCapabilities: false,
    });
    const restartedApp = createHttpApp(bot);
    const afterRestart = await restartedApp.request(artifactUrl);
    expect(afterRestart.status).toBe(200);
    expect(afterRestart.headers.get("content-type")).toBe("image/png");
  });
});
