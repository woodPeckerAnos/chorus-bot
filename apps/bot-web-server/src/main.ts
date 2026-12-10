import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { createWebBot } from "./app.js";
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
const port = Number(process.env["CHORUS_WEB_PORT"] ?? "8787");

if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  throw new Error("CHORUS_WEB_PORT 必须是 1-65535 的整数");
}

const llmConfigured = ["CHORUS_LLM_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"]
  .some((name) => (process.env[name] ?? "").trim().length > 0);

const reportError = (error: unknown): void => {
  console.error("[后台错误]", error instanceof Error ? error.message : error);
};

const bot = await createWebBot({ configDirectory, dataDirectory, onError: reportError });

const app = new Hono();
app.route("/", createHttpApp(bot, { llmConfigured }));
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
  if (!llmConfigured) {
    console.warn("[警告] 未检测到任何 LLM API Key 环境变量，对话请求将失败。");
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
