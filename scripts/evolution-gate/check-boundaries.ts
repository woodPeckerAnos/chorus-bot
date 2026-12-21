import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 自进化 Gate 1 静态边界与协议流纯净度守卫（`scripts/evolution-gate/check-boundaries.ts`）。
 *
 * 两项核心硬守卫：
 * 1. 变更路径白名单（提供 `--target-ext <ext>` 时激活）：
 *    基于 `git diff --name-only <base-ref>` 校验所有改动文件必须严格落在
 *    `extensions/<target-ext>/**` 目录下，严禁修改 `packages/*`、`apps/*`、`scripts/*`、
 *    `extensions/_harness/*`、其他扩展或根配置文件；
 * 2. `stdout` 协议流纯净度静态扫描（全量扫描 `extensions/*\/src/**`）：
 *    除显式豁免的专用 IPC 传输封装文件外，严禁出现 `console.log`、`console.info`、
 *    `process.stdout.write`，防止任意调试日志污染 NDJSON stdio 协议帧流。
 */

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** 专用 IPC 传输封装文件白名单（仅允许这类传输层文件直接写 stdout 协议帧）。 */
const IPC_TRANSPORT_ALLOWLIST_BASENAMES = new Set(["ipc-transport.ts", "ipc-runtime.ts"]);

const STDOUT_POLLUTION_PATTERNS: readonly { readonly label: string; readonly regex: RegExp }[] = [
  { label: "console.log", regex: /\bconsole\s*\.\s*log\s*\(/u },
  { label: "console.info", regex: /\bconsole\s*\.\s*info\s*\(/u },
  { label: "process.stdout.write", regex: /\bprocess\s*\.\s*stdout\s*\.\s*write\s*\(/u },
];

export interface BoundaryCheckCliOptions {
  readonly baseRef?: string;
  readonly targetExt?: string;
  readonly changedFilesOverride?: readonly string[];
}

export interface StdoutViolation {
  readonly file: string;
  readonly line: number;
  readonly symbol: string;
  readonly excerpt: string;
}

/** 轻量剥离块注释与单行注释，同时保留换行数以确保报错行号精准。 */
function stripCommentsPreservingLines(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, (block) => block.replace(/[^\n]/gu, " "))
    .replace(/(^|[^:])\/\/.*$/gmu, "$1");
}

/** 校验变更文件清单是否严格满足单扩展自进化白名单（仅允许 `extensions/<targetExt>/**`）。 */
export function validateEvolutionDiffPaths(
  changedFiles: readonly string[],
  targetExt: string,
): readonly string[] {
  const normalizedTarget = targetExt
    .trim()
    .replace(/^extensions\//u, "")
    .replace(/\/+$/u, "");
  if (!/^[a-z0-9][a-z0-9-]*$/u.test(normalizedTarget)) {
    return [`非法的 --target-ext 名称："${targetExt}"（仅允许小写字母、数字和连字符）`];
  }
  const allowedPrefix = `extensions/${normalizedTarget}/`;
  const violations: string[] = [];

  for (const rawPath of changedFiles) {
    const filePath = rawPath.replace(/\\/gu, "/").trim();
    if (filePath.length === 0) continue;
    if (!filePath.startsWith(allowedPrefix)) {
      violations.push(
        `越权变更路径 "${filePath}"：单次自进化仅允许修改 "${allowedPrefix}**"，严禁改动 packages/*、apps/*、scripts/* 及根配置`,
      );
    }
  }
  return violations;
}

/** 读取相对 baseRef 的所有变更路径（包含已提交差异、暂存区与未跟踪文件）。 */
export function collectGitChangedFiles(repoRoot: string, baseRef: string): readonly string[] {
  const trackedRaw = execFileSync("git", ["diff", "--name-only", baseRef], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const untrackedRaw = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const files = new Set<string>();
  for (const line of [...trackedRaw.split("\n"), ...untrackedRaw.split("\n")]) {
    const trimmed = line.trim();
    if (trimmed.length > 0) files.add(trimmed);
  }
  return [...files].sort();
}

async function listSourceTsFiles(directory: string): Promise<string[]> {
  if (!existsSync(directory)) return [];
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "__tests__" || entry.name === "dist" || entry.name === "node_modules") {
          return [];
        }
        return listSourceTsFiles(fullPath);
      }
      return entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")
        ? [fullPath]
        : [];
    }),
  );
  return files.flat();
}

/** 扫描所有 `extensions/*\/src/**` 源码中的 stdout 污染调用。 */
export async function scanExtensionsStdoutPurity(
  repoRoot: string,
  targetExt?: string,
): Promise<readonly StdoutViolation[]> {
  const extensionsRoot = join(repoRoot, "extensions");
  if (!existsSync(extensionsRoot)) return [];

  const dirs = await readdir(extensionsRoot, { withFileTypes: true });
  const extNames = dirs
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_"))
    .map((entry) => entry.name)
    .filter((name) => (targetExt === undefined ? true : name === targetExt));

  const violations: StdoutViolation[] = [];

  for (const extName of extNames) {
    const srcDir = join(extensionsRoot, extName, "src");
    const files = await listSourceTsFiles(srcDir);
    for (const filePath of files) {
      if (IPC_TRANSPORT_ALLOWLIST_BASENAMES.has(basename(filePath))) continue;
      const raw = await readFile(filePath, "utf8");
      const cleaned = stripCommentsPreservingLines(raw);
      const lines = cleaned.split("\n");

      for (let i = 0; i < lines.length; i += 1) {
        const lineText = lines[i] ?? "";
        for (const { label, regex } of STDOUT_POLLUTION_PATTERNS) {
          if (regex.test(lineText)) {
            violations.push({
              file: relative(repoRoot, filePath),
              line: i + 1,
              symbol: label,
              excerpt: lineText.trim().slice(0, 120),
            });
          }
        }
      }
    }
  }

  return violations;
}

export function parseBoundaryCliArgs(argv: readonly string[]): BoundaryCheckCliOptions {
  let baseRef: string | undefined;
  let targetExt: string | undefined;
  let changedFilesOverride: readonly string[] | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--base-ref" && argv[i + 1] !== undefined) {
      baseRef = argv[++i];
    } else if (arg?.startsWith("--base-ref=")) {
      baseRef = arg.slice("--base-ref=".length);
    } else if (arg === "--target-ext" && argv[i + 1] !== undefined) {
      targetExt = argv[++i];
    } else if (arg?.startsWith("--target-ext=")) {
      targetExt = arg.slice("--target-ext=".length);
    } else if (arg === "--changed-files" && argv[i + 1] !== undefined) {
      changedFilesOverride = argv[++i]!.split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
    }
  }

  return {
    ...(baseRef === undefined ? {} : { baseRef }),
    ...(targetExt === undefined ? {} : { targetExt }),
    ...(changedFilesOverride === undefined ? {} : { changedFilesOverride }),
  };
}

export async function runBoundaryGate(
  options: BoundaryCheckCliOptions,
  repoRoot = REPO_ROOT,
): Promise<{
  readonly ok: boolean;
  readonly diffViolations: readonly string[];
  readonly stdoutViolations: readonly StdoutViolation[];
}> {
  const diffViolations: string[] = [];

  if (options.targetExt !== undefined) {
    const baseRef = options.baseRef ?? "HEAD";
    const changedFiles = options.changedFilesOverride ?? collectGitChangedFiles(repoRoot, baseRef);
    diffViolations.push(...validateEvolutionDiffPaths(changedFiles, options.targetExt));
  } else if (options.baseRef !== undefined) {
    diffViolations.push("指定了 --base-ref 但缺少 --target-ext，无法确定允许改动的单扩展白名单");
  }

  const stdoutViolations = await scanExtensionsStdoutPurity(repoRoot, options.targetExt);
  return {
    ok: diffViolations.length === 0 && stdoutViolations.length === 0,
    diffViolations,
    stdoutViolations,
  };
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === join(process.cwd(), relative(process.cwd(), process.argv[1]));

if (isEntrypoint) {
  const options = parseBoundaryCliArgs(process.argv.slice(2));
  const report = await runBoundaryGate(options);

  if (!report.ok) {
    const lines = ["Gate 1 自进化边界守卫校验失败："];
    for (const msg of report.diffViolations) {
      lines.push(`  - [DIFF] ${msg}`);
    }
    for (const item of report.stdoutViolations) {
      lines.push(
        `  - [STDOUT] ${item.file}:${item.line} 禁止使用 ${item.symbol}（${item.excerpt}）`,
      );
    }
    console.error(lines.join("\n"));
    process.exitCode = 1;
  } else {
    const scopeDesc =
      options.targetExt !== undefined
        ? `目标扩展 ${options.targetExt}（base=${options.baseRef ?? "HEAD"}）变更路径白名单 + stdout 纯净度通过`
        : "全部 extensions/*/src/** stdout 协议流纯净度校验通过（零 console.log / console.info / process.stdout.write）";
    console.log(`Gate 1 边界守卫通过：${scopeDesc}。`);
  }
}
