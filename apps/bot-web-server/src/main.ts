import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { createWebBot } from "./app.js";
import { formatErrorForConsole } from "./errors.js";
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
const configDirectory = resolve(process.env["CHORUS_CONFIG_DIR"] ?? resolve(repoRoot, "config"));
const dataDirectory = resolve(process.env["CHORUS_DATA_DIR"] ?? resolve(repoRoot, ".chorus"));
const port = Number(process.env["CHORUS_WEB_PORT"] ?? "8973");

if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  throw new Error("CHORUS_WEB_PORT 必须是 1-65535 的整数");
}

const reportError = (error: unknown): void => {
  console.error(`[后台错误] ${formatErrorForConsole(error)}`);
};

let bot: Awaited<ReturnType<typeof createWebBot>>;
try {
  bot = await createWebBot({ configDirectory, dataDirectory, onError: reportError });
} catch (error) {
  if (error instanceof LlmConfigError) {
    // 配置错误必须停在启动阶段：带着残缺路由继续跑只会把“配错了”伪装成“模型挂了”。
    console.error(`[启动失败] ${error.message}`);
    console.error("提示：bot-web-server 不会自动加载 .env，请先 `set -a; source .env; set +a` 再启动。");
    process.exit(1);
  }
  throw error;
}

const app = new Hono();
app.route("/", createHttpApp(bot));
// LocalArtifactStore 的 publicBaseUrl 是 /artifacts；落盘目录按 sessionId 分桶。
app.use(
  "/artifacts/*",
  serveStatic({
    root: bot.artifactsDirectory,
    rewriteRequestPath: (path) => path.replace(/^\/artifacts/, ""),
  }),
);

// 与 CLI 相同的冷场心跳：驱动 SpeechGate 的 IDLE_PUSH / Spark 破冰路径。
const idleTimer = setInterval(() => {
  for (const session of bot.sessions.list()) {
    void bot.mindStates
      .get(session.sessionId)
      .then((state) =>
        bot.gate.onIdleTick(session.sessionId, Date.now() - session.lastActivity, state),
      )
      .catch(reportError);
  }
}, 1000);

const server = serve({ fetch: app.fetch, port }, (info) => {
  console.log(`chorus-bot Web 调试台后端已就绪：http://localhost:${info.port}`);
  console.log(`前端开发服务器：pnpm dev:web（默认 http://localhost:5173，已代理 /api）`);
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

const shutdown = async (): Promise<void> => {
  clearInterval(idleTimer);
  server.close();
  await bot.dispose();
  process.exit(0);
};
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
