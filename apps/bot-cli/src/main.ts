import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { createCliBot } from "./app.js";
import { InputCoalescer } from "./input-coalescer.js";

const root = process.cwd();
const configDirectory = resolve(process.env["CHORUS_CONFIG_DIR"] ?? resolve(root, "config"));
const dataDirectory = resolve(process.env["CHORUS_DATA_DIR"] ?? resolve(root, ".chorus"));
const sessionId = process.env["CHORUS_SESSION_ID"] ?? "cli-local";
let lastActivity = Date.now();

const bot = await createCliBot({
  configDirectory,
  dataDirectory,
  write: (text) => {
    lastActivity = Date.now();
    process.stdout.write(text);
  },
  onError: (error) => {
    console.error("\n[后台错误]", error instanceof Error ? error.message : error);
  },
});

const coalescer = new InputCoalescer({
  windowMs: nonNegativeEnvironmentMs(process.env["CHORUS_COALESCE_MS"], 900),
  dispatch: async (input) => {
    process.stdout.write("和弦> ");
    return await bot.kernel.handleUserInput(input);
  },
});

const readline = createInterface({ input: process.stdin, output: process.stdout });
console.log(
  "Chorus Bot CLI 已就绪。输入 /exit 退出，/state 查看只读 MindState，/events 查看事件数。",
);
let running = true;
const idleTimer = setInterval(() => {
  if (!running) return;
  void bot.mindStates
    .get(sessionId)
    .then((state) => bot.gate.onIdleTick(sessionId, Date.now() - lastActivity, state))
    .catch((error: unknown) => console.error(error));
}, 1000);

const shutdown = async (): Promise<void> => {
  if (!running) return;
  running = false;
  clearInterval(idleTimer);
  readline.close();
  await coalescer.flushAll();
  await bot.dispose();
};
process.once("SIGINT", () => void shutdown());

try {
  while (running) {
    const line = await readline.question("你> ");
    const userText = line.trim();
    if (userText.length === 0) continue;
    if (userText === "/exit") break;
    if (userText === "/state") {
      await coalescer.flushAll();
      console.log(JSON.stringify(await bot.mindStates.get(sessionId), null, 2));
      continue;
    }
    if (userText === "/events") {
      console.log(`当前 session 共 ${(await bot.eventLog.replay(sessionId)).length} 条领域事件。`);
      continue;
    }

    lastActivity = Date.now();
    // 收片后不等待 Step 0，下一条连发可以进入同一个 trailing 防抖窗。
    void coalescer
      .push({
        sessionId,
        turnId: randomUUID(),
        userText,
        modality: "text",
      })
      .catch((error: unknown) => {
        console.error("\n[输入处理错误]", error instanceof Error ? error.message : error);
      });
  }
} finally {
  await shutdown();
}

function nonNegativeEnvironmentMs(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error("CHORUS_COALESCE_MS 必须是非负有限毫秒数");
  }
  return value;
}
