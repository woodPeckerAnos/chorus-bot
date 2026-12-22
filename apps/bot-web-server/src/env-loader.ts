/**
 * 仓库根目录 `.env` 零依赖自动加载器。
 *
 * 铁律：绝不覆盖进程启动前已显式传入 `process.env` 的环境变量，
 * 保证 CI、容器与命令行临时覆写始终高于本地 `.env` 文件。
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface LoadEnvFileResult {
  readonly path: string;
  readonly found: boolean;
  readonly loadedKeys: readonly string[];
  readonly skippedExistingKeys: readonly string[];
}

/** 解析单行 `.env` 值（支持单引号、双引号与行内 `#` 注释）。 */
function parseEnvValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed
      .slice(1, -1)
      .replace(/\\n/gu, "\n")
      .replace(/\\r/gu, "\r")
      .replace(/\\t/gu, "\t")
      .replace(/\\"/gu, '"')
      .replace(/\\\\/gu, "\\");
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  const commentIdx = trimmed.indexOf(" #");
  return (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
}

/**
 * 自动读取 `<repoRoot>/.env` 并注入尚未存在于 `targetEnv` 中的变量。
 */
export function loadRootEnvFile(
  repoRoot: string,
  targetEnv: NodeJS.ProcessEnv = process.env,
): LoadEnvFileResult {
  const envPath = resolve(repoRoot, ".env");
  if (!existsSync(envPath)) {
    return { path: envPath, found: false, loadedKeys: [], skippedExistingKeys: [] };
  }

  const content = readFileSync(envPath, "utf8");
  const loadedKeys: string[] = [];
  const skippedExistingKeys: string[] = [];

  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const normalized = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const eqIdx = normalized.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = normalized.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) continue;

    if (targetEnv[key] !== undefined) {
      skippedExistingKeys.push(key);
      continue;
    }
    targetEnv[key] = parseEnvValue(normalized.slice(eqIdx + 1));
    loadedKeys.push(key);
  }

  return {
    path: envPath,
    found: true,
    loadedKeys: Object.freeze(loadedKeys),
    skippedExistingKeys: Object.freeze(skippedExistingKeys),
  };
}
