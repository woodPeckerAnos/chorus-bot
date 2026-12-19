import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { LlmClient } from "@chorus-bot/llm";
import { createModelRouter } from "../../../apps/bot-cli/src/model-router.js";
import { replayScenario } from "../src/replay.js";
import { buildBenchmarkReport, renderMarkdownReport } from "../src/report.js";
import { evaluateRedlines } from "../src/redlines.js";
import { countReviewedLabels, loadGoldenSet } from "../src/golden-set.js";
import { BENCHMARK_CATEGORIES, goldenSetStats, type BenchmarkCategory } from "../src/schema.js";
import { COMPRESSED_GAP_MS, LONG_GAP_THRESHOLD_MS } from "../src/timeline.js";
import type { RunConfiguration, ScenarioRun } from "../src/trace.js";

const root = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const rawArgs = process.argv.slice(2);
const options = parseArgs({
  args: rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs,
  options: {
    golden: { type: "string", default: "tests/benchmark/golden/golden.jsonl" },
    out: { type: "string" },
    "report-dir": { type: "string" },
    mode: { type: "string", default: "controlled" },
    llm: { type: "string" },
    "coalesce-ms": { type: "string", default: "900" },
    category: { type: "string" },
    scenario: { type: "string" },
    limit: { type: "string" },
    "settle-timeout-ms": { type: "string" },
    concurrency: { type: "string" },
    reviewed: { type: "string" },
    "env-file": { type: "string", default: ".chorus/benchmark/live.env" },
    model: { type: "string" },
    "base-url": { type: "string" },
    "fail-on-redline": { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false },
  },
  strict: true,
  allowPositionals: false,
}).values;

const workerMode = enumValue(options.mode, ["controlled", "e2e"] as const, "--mode");
const llmMode = enumValue(
  options.llm ?? (workerMode === "e2e" ? "live" : "annotated"),
  ["annotated", "live"] as const,
  "--llm",
);
if (workerMode === "e2e" && llmMode !== "live")
  throw new Error("Mode B (--mode e2e) 必须使用 --llm live");
const coalesceMs = nonNegativeInteger(options["coalesce-ms"], "--coalesce-ms");
const configuration: RunConfiguration = {
  llmMode,
  workerMode,
  coalesceMs,
  longGapThresholdMs: LONG_GAP_THRESHOLD_MS,
  compressedGapMs: COMPRESSED_GAP_MS,
  idlePushThresholdMs: 15_000,
  idleTickIntervalMs: 1_000,
  ...(options.model === undefined ? {} : { llmModel: options.model }),
  ...(options["base-url"] === undefined ? {} : { llmBaseUrl: options["base-url"] }),
};
if (options["base-url"] !== undefined && options.model === undefined) {
  throw new Error("--base-url 需要与 --model 一起使用，避免误把生产模型路由到不兼容服务");
}
// 人工复核结论（reviewed.jsonl）在加载时覆盖预标注；缺失时直接使用预标注。
const golden = await loadGoldenSet({
  goldenPath: resolve(options.golden),
  ...(options.reviewed === undefined ? {} : { reviewedPath: resolve(options.reviewed) }),
});
const allScenarios = golden.scenarios;
for (const warning of golden.warnings) console.warn(`warning: ${warning}`);
const categories =
  options.category === undefined
    ? undefined
    : new Set(
        options.category
          .split(",")
          .map((value) =>
            enumValue(value, BENCHMARK_CATEGORIES, "--category"),
          ) as BenchmarkCategory[],
      );
const scenarioIds =
  options.scenario === undefined ? undefined : new Set(options.scenario.split(","));
const limit = options.limit === undefined ? undefined : positiveInteger(options.limit, "--limit");
let scenarios = allScenarios.filter(
  (scenario) =>
    (categories === undefined || categories.has(scenario.category)) &&
    (scenarioIds === undefined || scenarioIds.has(scenario.scenarioId)),
);
if (limit !== undefined) scenarios = scenarios.slice(0, limit);
if (scenarios.length === 0) throw new Error("过滤后没有可回放场景");

// live 默认串行，避免并发扭曲真实模型 API 的时延；annotated 时延只代表本地管线，可并行。
const concurrency =
  options.concurrency === undefined
    ? llmMode === "annotated"
      ? 6
      : 1
    : positiveInteger(options.concurrency, "--concurrency");

if (options["dry-run"]) {
  console.log(
    JSON.stringify(
      {
        configuration,
        concurrency,
        reviewedLabels: countReviewedLabels(allScenarios),
        selected: goldenSetStats(scenarios),
        fullGoldenSet: goldenSetStats(allScenarios),
      },
      null,
      2,
    ),
  );
} else {
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
  const outDirectory = resolve(options.out ?? `tests/benchmark/runs/${stamp}`);
  await mkdir(outDirectory, { recursive: true });
  let liveLlm: LlmClient | undefined;
  if (llmMode === "live") {
    await loadEnvironmentFile(resolve(options["env-file"] ?? ".chorus/benchmark/live.env"));
    const apiKey = process.env["CHORUS_LLM_API_KEY"] ?? process.env["OPENAI_API_KEY"];
    if (apiKey === undefined || apiKey.trim().length === 0) {
      throw new Error(
        "live 模式缺少 API key：请设置 CHORUS_LLM_API_KEY，或写入 .chorus/benchmark/live.env",
      );
    }
    const router = await createModelRouter(resolve(root, "config/models.yaml"));
    if (options.model !== undefined) {
      const baseUrl = options["base-url"] ?? process.env["CHORUS_LLM_BASE_URL"];
      // 只覆盖模型与端点，不改生产 models.yaml；四个 profile 都使用同一指定模型。
      for (const profile of [
        "step0_fast",
        "slow_planner",
        "talker_chat",
        "sidecar_extract",
      ] as const) {
        router.registerProfile(profile, {
          provider: "openai_compatible",
          model: options.model,
          apiKey,
          ...(baseUrl === undefined ? {} : { baseUrl }),
        });
      }
    }
    liveLlm = router;
  }
  const settleTimeoutMs =
    options["settle-timeout-ms"] === undefined
      ? undefined
      : positiveInteger(options["settle-timeout-ms"], "--settle-timeout-ms");
  const results: Array<ScenarioRun | undefined> = new Array(scenarios.length);
  let nextIndex = 0;
  const replayOne = async (): Promise<void> => {
    while (nextIndex < scenarios.length) {
      const index = nextIndex;
      nextIndex += 1;
      const scenario = scenarios[index];
      if (scenario === undefined) continue;
      const run = await replayScenario(scenario, {
        configuration,
        ...(liveLlm === undefined ? {} : { liveLlm }),
        ...(settleTimeoutMs === undefined ? {} : { settleTimeoutMs }),
      });
      results[index] = run;
      await writeRun(outDirectory, run, index);
      console.log(
        `[${index + 1}/${scenarios.length}] ${scenario.scenarioId} (${scenario.category}, ${scenario.provenance}) ${(run.durationMs / 1000).toFixed(2)}s, ${run.domainEvents.length} events, ${run.errors.length} errors`,
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, scenarios.length) }, replayOne));
  const runs = results.filter((run): run is ScenarioRun => run !== undefined);
  const report = buildBenchmarkReport(runs);
  const markdown = renderMarkdownReport(report);
  await writeReport(outDirectory, report, markdown);
  if (options["report-dir"] !== undefined) {
    const reportDirectory = resolve(options["report-dir"]);
    if (reportDirectory !== outDirectory) await writeReport(reportDirectory, report, markdown);
  }
  const redlineViolationCount = runs.reduce(
    (total, run) => total + evaluateRedlines(run).violations.length,
    0,
  );
  console.log(`\n完成 ${runs.length} 段；红线违规 ${redlineViolationCount}；轨迹 ${outDirectory}`);
  if (options["fail-on-redline"] && redlineViolationCount > 0) process.exitCode = 1;
}

async function writeRun(directory: string, run: ScenarioRun, index: number): Promise<void> {
  const safeId = run.scenario.scenarioId.replaceAll(/[^A-Za-z0-9._-]/g, "_");
  const scenarioDirectory = resolve(directory, `${String(index + 1).padStart(3, "0")}-${safeId}`);
  await mkdir(scenarioDirectory, { recursive: true });
  await Promise.all([
    writeFile(resolve(scenarioDirectory, "run.json"), `${JSON.stringify(run, null, 2)}\n`, "utf8"),
    writeFile(resolve(scenarioDirectory, "events.jsonl"), jsonl(run.domainEvents), "utf8"),
    writeFile(resolve(scenarioDirectory, "timeline.jsonl"), jsonl(run.timeline), "utf8"),
  ]);
}

async function writeReport(directory: string, report: unknown, markdown: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await Promise.all([
    writeFile(resolve(directory, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8"),
    writeFile(resolve(directory, "report.md"), markdown, "utf8"),
  ]);
}

/** 读取 KEY=VALUE 环境文件；不覆盖已有环境变量，也绝不把内容写进日志。 */
async function loadEnvironmentFile(path: string): Promise<void> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const [index, rawLine] of text.split(/\r?\n/u).entries()) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(line);
    if (match === null) throw new Error(`${path} 第 ${index + 1} 行不是 KEY=VALUE`);
    const key = match[1] as string;
    let value = (match[2] ?? "").trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function jsonl(values: readonly unknown[]): string {
  return values.length === 0 ? "" : `${values.map((value) => JSON.stringify(value)).join("\n")}\n`;
}
function nonNegativeInteger(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`${name} 必须是非负整数`);
  return parsed;
}
function positiveInteger(value: string, name: string): number {
  const parsed = nonNegativeInteger(value, name);
  if (parsed === 0) throw new Error(`${name} 必须大于 0`);
  return parsed;
}
function enumValue<const T extends readonly string[]>(
  value: string,
  allowed: T,
  name: string,
): T[number] {
  if (!allowed.includes(value)) throw new Error(`${name} 必须是 ${allowed.join("/")} 之一`);
  return value as T[number];
}
