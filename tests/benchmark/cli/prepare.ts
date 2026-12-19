#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CATEGORY_QUOTAS,
  DEFAULT_REAL_CAPS,
  loadOrCreateAnonymizationKey,
  prepareGoldenSet,
} from "../src/prepare.js";
import { BENCHMARK_CATEGORIES, type BenchmarkCategory } from "../src/schema.js";
import { readQqInput, readQqStdin, type QqInputSpec, type QqSourceData } from "../src/qq-logs.js";

const projectRoot = fileURLToPath(new URL("../../..", import.meta.url));
const defaultOutput = fileURLToPath(new URL("../golden/golden.jsonl", import.meta.url));
const defaultSelection = fileURLToPath(new URL("../golden/selection.json", import.meta.url));
const defaultSalt = resolve(projectRoot, ".chorus/benchmark/anonymization.key");

interface CliOptions {
  readonly inputs: readonly QqInputSpec[];
  readonly stdin: boolean;
  readonly stdinName: string;
  readonly saltFile: string;
  readonly output: string;
  readonly selection: string;
  readonly includePrivate: boolean;
  readonly allowSynthetic: boolean;
  readonly quotas: Readonly<Record<BenchmarkCategory, number>>;
  readonly realCaps: Partial<Record<BenchmarkCategory, number>>;
}

async function main(): Promise<void> {
  const options = parseArguments(process.argv.slice(2));
  if (options.inputs.length === 0 && !options.stdin)
    throw new Error("至少指定一个 --input，或用 --stdin 接收已导出 JSONL");
  const sources: QqSourceData[] = [];
  for (const input of options.inputs) sources.push(await readQqInput(input));
  if (options.stdin) sources.push(await readQqStdin(process.stdin, options.stdinName));
  const salt = await loadOrCreateAnonymizationKey(options.saltFile);
  const prepared = prepareGoldenSet({
    sources,
    salt,
    quotas: options.quotas,
    realCaps: options.realCaps,
    includePrivate: options.includePrivate,
    allowSynthetic: options.allowSynthetic,
  });
  await mkdir(dirname(options.output), { recursive: true });
  await mkdir(dirname(options.selection), { recursive: true });
  await writeFile(options.output, prepared.goldenJsonl, "utf8");
  await writeFile(options.selection, prepared.selectionJson, "utf8");
  const stats = prepared.selection["byProvenance"];
  process.stdout.write(
    `${JSON.stringify({
      output: options.output,
      selection: options.selection,
      scenarios: prepared.scenarios.length,
      byProvenance: stats,
      goldenSha256: prepared.selection["goldenSha256"],
    })}\n`,
  );
}

export function parseArguments(args: readonly string[]): CliOptions {
  const inputs: QqInputSpec[] = [];
  const quotas = { ...DEFAULT_CATEGORY_QUOTAS };
  let stdin = false;
  let stdinName = "stdin";
  let saltFile = defaultSalt;
  let output = defaultOutput;
  let selection = defaultSelection;
  let includePrivate = false;
  let allowSynthetic = true;
  const realCaps: Partial<Record<BenchmarkCategory, number>> = { ...DEFAULT_REAL_CAPS };
  // pnpm 12 会把脚本前的 `--` 原样传入；两种调用形式都必须可用。
  const normalized = args[0] === "--" ? args.slice(1) : args;
  for (let index = 0; index < normalized.length; index += 1) {
    const argument = normalized[index];
    const value = (): string => {
      const next = normalized[index + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`${argument} 缺少参数`);
      index += 1;
      return next;
    };
    switch (argument) {
      case "--input": {
        const raw = value();
        const separator = raw.indexOf("=");
        inputs.push(
          separator > 0
            ? { name: raw.slice(0, separator), path: raw.slice(separator + 1) }
            : { path: raw },
        );
        break;
      }
      case "--stdin":
        stdin = true;
        break;
      case "--stdin-name":
        stdinName = value();
        break;
      case "--salt-file":
        saltFile = resolve(value());
        break;
      case "--output":
        output = resolve(value());
        break;
      case "--selection":
        selection = resolve(value());
        break;
      case "--real-cap": {
        const [category, rawCount, ...extra] = value().split("=");
        if (extra.length > 0 || !BENCHMARK_CATEGORIES.includes(category as BenchmarkCategory)) {
          throw new Error("--real-cap 需要 category=count，且 category 属于六类");
        }
        const count = Number(rawCount);
        if (!Number.isSafeInteger(count) || count < 0)
          throw new Error("--real-cap count 必须是非负整数");
        realCaps[category as BenchmarkCategory] = count;
        break;
      }
      case "--include-private":
        includePrivate = true;
        break;
      case "--no-synthetic":
        allowSynthetic = false;
        break;
      case "--quota": {
        const [category, rawCount, ...extra] = value().split("=");
        if (extra.length > 0 || !BENCHMARK_CATEGORIES.includes(category as BenchmarkCategory)) {
          throw new Error("--quota 需要 category=count，且 category 属于六类");
        }
        const count = Number(rawCount);
        if (!Number.isSafeInteger(count) || count < 0)
          throw new Error("--quota count 必须是非负整数");
        quotas[category as BenchmarkCategory] = count;
        break;
      }
      case "--help": {
        process.stdout.write(helpText());
        return process.exit(0);
      }
      default:
        throw new Error(`未知参数: ${argument}`);
    }
  }
  return {
    inputs,
    stdin,
    stdinName,
    saltFile,
    output,
    selection,
    includePrivate,
    allowSynthetic,
    quotas,
    realCaps,
  };
}

function helpText(): string {
  return `用法：
  tsx tests/benchmark/cli/prepare.ts --input [name=]导出文件或目录 [选项]

输入可重复。--stdin 用于 tar -xO 或 docker exec cat 的管道；代码不依赖 qqbot 项目位置。
默认只使用群会话；--include-private 可显式纳入私聊。默认真实不足时生成明确 synthetic 补片。

选项：
  --input PATH         JSONL 文件或递归导出的目录；可用 name=PATH 指定来源标签
  --stdin              从标准输入读取串联 JSONL
  --stdin-name NAME    stdin 来源标签（默认 stdin）
  --salt-file PATH     默认项目 .chorus/benchmark/anonymization.key；新建为 0600
  --output PATH        默认 tests/benchmark/golden/golden.jsonl
  --selection PATH     默认 tests/benchmark/golden/selection.json
  --quota C=N          覆盖单类配额，可重复；默认 ${BENCHMARK_CATEGORIES.map((category) => `${category}=${DEFAULT_CATEGORY_QUOTAS[category]}`).join(",")}
  --real-cap C=N       每类最多选用的真实候选数，可重复；默认 ${BENCHMARK_CATEGORIES.map((category) => `${category}=${DEFAULT_REAL_CAPS[category] ?? "配额"}`).join(",")}
  --include-private    纳入私聊（默认过滤以降低隐私风险）
  --no-synthetic       真实候选不足即失败，不生成补片
`;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    process.stderr.write(
      `prepare failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
