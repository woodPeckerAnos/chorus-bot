/**
 * `.env` 自动加载（不覆盖已有环境变量）与带 ISO 时间戳的轮转落盘日志单测。
 */
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadRootEnvFile } from "../env-loader.js";
import { installServerFileLogger } from "../logger.js";

describe("loadRootEnvFile & installServerFileLogger", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("自动加载仓库根 .env 且严格不覆盖进程已传环境变量", async () => {
    const dir = await mkdtemp(join(tmpdir(), "chorus-env-"));
    dirs.push(dir);
    await writeFile(
      join(dir, ".env"),
      [
        "# 注释行",
        "CHORUS_TEST_A=from_dotenv",
        'export CHORUS_TEST_B="quoted value"',
        "CHORUS_TEST_EXISTING=should_not_override",
      ].join("\n"),
      "utf8",
    );

    const targetEnv: NodeJS.ProcessEnv = {
      CHORUS_TEST_EXISTING: "from_process",
    };
    const res = loadRootEnvFile(dir, targetEnv);
    expect(res.found).toBe(true);
    expect(targetEnv["CHORUS_TEST_A"]).toBe("from_dotenv");
    expect(targetEnv["CHORUS_TEST_B"]).toBe("quoted value");
    expect(targetEnv["CHORUS_TEST_EXISTING"]).toBe("from_process");
    expect(res.loadedKeys).toEqual(["CHORUS_TEST_A", "CHORUS_TEST_B"]);
    expect(res.skippedExistingKeys).toEqual(["CHORUS_TEST_EXISTING"]);
  });

  it("日志按 ISO 时间戳落盘并在超出阈值时自动轮转", async () => {
    const dir = await mkdtemp(join(tmpdir(), "chorus-log-"));
    dirs.push(dir);
    const logPath = join(dir, "logs", "bot-web-server.log");
    const restore = installServerFileLogger({
      logFilePath: logPath,
      maxBytes: 4_096,
      maxBackups: 2,
    });
    try {
      for (let i = 0; i < 40; i += 1) {
        console.log(`line-${i} ${"x".repeat(160)}`);
      }
      console.error("fatal-sample");
    } finally {
      restore();
    }

    expect(existsSync(logPath)).toBe(true);
    expect(existsSync(`${logPath}.1`)).toBe(true);
    const latest = await readFile(logPath, "utf8");
    expect(latest).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[(?:INFO|ERROR)\]/mu);
    expect(latest).toContain("[ERROR] fatal-sample");
  });
});
