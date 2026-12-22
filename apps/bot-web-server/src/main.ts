import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import type { ExtensionProcessSpec } from "@chorus-bot/kernel";
import { Hono } from "hono";
import { createWebBot } from "./app.js";
import { loadRootEnvFile } from "./env-loader.js";
import { formatErrorForConsole } from "./errors.js";
import { installServerFileLogger } from "./logger.js";
import { LlmConfigError } from "./model-router.js";
import { createHttpApp } from "./routes.js";

/**
 * pnpm --filter 运行脚本时 cwd 是包目录而非仓库根；从 cwd 与模块位置分别
 * 向上查找 config/models.yaml，保证两种启动方式都能找到仓库根。
 */
function resolveRepoRoot(): string {
  const candidates = [process.cwd(), dirname(fileURLToPath(import.meta.url))];
  for (const start of candidates) {
    let current = start;
    for (let depth = 0; depth < 6; depth += 1) {
      if (existsSync(resolve(current, "config/models.yaml"))) return current;
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return process.cwd();
}

const repoRoot = resolveRepoRoot();
// 启动即自动加载仓库根 .env（严格不覆盖进程已显式传入的环境变量），并开启 ISO 时间戳轮转日志落盘。
const loadedEnv = loadRootEnvFile(repoRoot);
installServerFileLogger({ logFilePath: resolve(repoRoot, "logs/bot-web-server.log") });
if (loadedEnv.found) {
  console.log(
    `[env] 已加载 ${loadedEnv.path}（新注入 ${loadedEnv.loadedKeys.length} 项，保留进程已有 ${loadedEnv.skippedExistingKeys.length} 项）`,
  );
}
const configDirectory = resolve(process.env["CHORUS_CONFIG_DIR"] ?? resolve(repoRoot, "config"));
// SQLite 主库 chorus.db、产物目录 artifacts/ 与长期记忆 memory.db 都落在这里。
const dataDirectory = resolve(process.env["CHORUS_DATA_DIR"] ?? resolve(repoRoot, "data"));
const port = Number(process.env["CHORUS_WEB_PORT"] ?? "8973");

if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  throw new Error("CHORUS_WEB_PORT 必须是 1-65535 的整数");
}

const reportError = (error: unknown): void => {
  console.error(`[后台错误] ${formatErrorForConsole(error)}`);
};

/** 发现已编译的 Ring 2/3 参考外层子进程入口（未编译时平滑跳过，不阻断核心启动）。 */
function discoverBuiltExtensionSpecs(root: string): ExtensionProcessSpec[] {
  const candidates = [
    {
      extensionId: "ingress-ux",
      buildRef: "ingress-ux@1.0.0",
      entry: "extensions/ingress-ux/dist/cli.js",
    },
    {
      extensionId: "style-pipeline",
      buildRef: "style-pipeline@2.0.0",
      entry: "extensions/style-pipeline/dist/cli.js",
    },
    {
      extensionId: "platform-render",
      buildRef: "platform-render@1.0.0",
      entry: "extensions/platform-render/dist/cli.js",
    },
  ];
  return candidates
    .map((item) => ({ ...item, absPath: resolve(root, item.entry) }))
    .filter((item) => existsSync(item.absPath))
    .map((item) => ({
      extensionId: item.extensionId,
      buildRef: item.buildRef,
      command: process.execPath,
      args: [item.absPath],
      cwd: root,
    }));
}

let bot: Awaited<ReturnType<typeof createWebBot>>;
try {
  bot = await createWebBot({
    configDirectory,
    dataDirectory,
    extensionSpecs: discoverBuiltExtensionSpecs(repoRoot),
    onError: reportError,
  });
} catch (error) {
  if (error instanceof LlmConfigError) {
    // 配置错误必须停在启动阶段：带着残缺路由继续跑只会把“配错了”伪装成“模型挂了”。
    console.error(`[启动失败] ${error.message}`);
    console.error("提示：请检查仓库根目录 .env 或进程环境变量中的 LLM 端点与密钥配置。");
    process.exit(1);
  }
  throw error;
}

const app = new Hono();
app.route("/", createHttpApp(bot));

const server = serve({ fetch: app.fetch, port }, (info) => {
  console.log(`chorus-bot Web 调试台后端已就绪：http://localhost:${info.port}`);
  console.log(`前端开发服务器：pnpm dev:web（默认 http://localhost:5173，已代理 /api）`);
  console.log(`数据目录：${dataDirectory}（chorus.db / memory.db / artifacts/）`);
  const health = bot.runtimeHealth?.();
  if (health !== undefined) {
    console.log(
      `运行态健康：${health.runtimeState} | embeddingStatus=${health.embeddingStatus}${
        health.degradedReasons.length > 0 ? ` | degraded=[${health.degradedReasons.join(", ")}]` : ""
      }`,
    );
  }
  const status = bot.llm.status();
  console.log(
    `LLM 路由（${status.source}${status.watching ? "，保存即热重载" : ""}；密钥只在启动时读取，密钥只显示变量名）：`,
  );
  for (const profile of status.profiles) {
    console.log(
      `  ${profile.profile} → ${profile.provider}/${profile.model} @ ${profile.baseUrl}（key: ${profile.apiKeyEnv}）`,
    );
  }
});

// 退出顺序由组合根统一负责：停 idleTick → 取消 Worker → 关 MCP 子进程 → 关 SQLite。
const shutdown = async (): Promise<void> => {
  server.close();
  await bot.close();
  process.exit(0);
};
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
