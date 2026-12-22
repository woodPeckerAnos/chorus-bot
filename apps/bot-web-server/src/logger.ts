/**
 * `logs/bot-web-server.log` 带 ISO 时间戳的自动轮转落盘日志器。
 *
 * 功能：
 * - 自动确保 `logs/` 目录存在；
 * - 透明拦截 `console.log` / `console.warn` / `console.error`，在保留原终端输出的同时，
 *   为每条日志加上 ISO 8601 时间戳与级别标签并追加写入 `logs/bot-web-server.log`；
 * - 文件超过 `maxBytes`（默认 5 MiB）时自动执行 `.1`..`.maxBackups` 轮转，防止单文件无限膨胀。
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { format } from "node:util";

export interface FileLoggerOptions {
  readonly logFilePath: string;
  readonly maxBytes?: number;
  readonly maxBackups?: number;
}

const DEFAULT_MAX_LOG_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_LOG_BACKUPS = 5;

function rotateIfNeeded(logFilePath: string, maxBytes: number, maxBackups: number): void {
  try {
    if (!existsSync(logFilePath)) return;
    const stats = statSync(logFilePath);
    if (stats.size < maxBytes) return;

    const oldest = `${logFilePath}.${maxBackups}`;
    if (existsSync(oldest)) {
      unlinkSync(oldest);
    }
    for (let i = maxBackups - 1; i >= 1; i -= 1) {
      const from = `${logFilePath}.${i}`;
      const to = `${logFilePath}.${i + 1}`;
      if (existsSync(from)) {
        renameSync(from, to);
      }
    }
    renameSync(logFilePath, `${logFilePath}.1`);
  } catch {
    // 轮转失败不阻断进程主流程。
  }
}

/**
 * 安装进程级控制台镜像落盘日志器，返回卸载恢复函数（便于测试隔离）。
 */
export function installServerFileLogger(options: FileLoggerOptions): () => void {
  const maxBytes = Math.max(4_096, Math.floor(options.maxBytes ?? DEFAULT_MAX_LOG_BYTES));
  const maxBackups = Math.max(1, Math.floor(options.maxBackups ?? DEFAULT_MAX_LOG_BACKUPS));
  const logFilePath = options.logFilePath;

  mkdirSync(dirname(logFilePath), { recursive: true });

  const origLog = console.log.bind(console);
  const origWarn = console.warn.bind(console);
  const origError = console.error.bind(console);

  const writeRecord = (level: "INFO" | "WARN" | "ERROR", args: readonly unknown[]): void => {
    try {
      rotateIfNeeded(logFilePath, maxBytes, maxBackups);
      const ts = new Date().toISOString();
      const body = format(...args);
      const lines = body.split(/\r?\n/u).map((line) => `${ts} [${level}] ${line}`);
      appendFileSync(logFilePath, `${lines.join("\n")}\n`, "utf8");
    } catch {
      // 文件系统写入失败不反向触发异常循环。
    }
  };

  console.log = (...args: unknown[]) => {
    origLog(...args);
    writeRecord("INFO", args);
  };
  console.warn = (...args: unknown[]) => {
    origWarn(...args);
    writeRecord("WARN", args);
  };
  console.error = (...args: unknown[]) => {
    origError(...args);
    writeRecord("ERROR", args);
  };

  return () => {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  };
}
