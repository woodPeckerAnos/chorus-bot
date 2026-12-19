import path from "node:path";
import {
  DEFAULT_REJUDGE_CONCURRENCY,
  DEFAULT_REJUDGE_MAX_TOKENS,
  DEFAULT_REJUDGE_SAMPLE_SIZE,
  DEFAULT_REJUDGE_SEED,
  RUN_ORDER,
  type RejudgeCliArgs,
} from "./types.js";
import type { BenchmarkRunId } from "../types.js";

export function parseRejudgeCliArgs(argv: readonly string[]): RejudgeCliArgs {
  let reportDir: string | undefined;
  let runs: BenchmarkRunId[] | undefined;
  let sampleSize: number | "all" = DEFAULT_REJUDGE_SAMPLE_SIZE;
  let seed = DEFAULT_REJUDGE_SEED;
  let judgeModel: string | undefined;
  let judgeProvider: string | undefined;
  let judgeBaseUrl: string | undefined;
  let judgeApiKeyEnv: string | undefined;
  let maxTokens = DEFAULT_REJUDGE_MAX_TOKENS;
  let reasoningEffort: string | undefined;
  let thinking: "disabled" | "enabled" | undefined;
  let concurrency = DEFAULT_REJUDGE_CONCURRENCY;
  let resume = false;
  let dryRun = false;
  let pricingPath: string | undefined;
  let outPrefix = "rejudge-report";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];

    if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "用法：pnpm bench:locomo:rejudge -- --report-dir <dir> [options]",
          "",
          "离线异构裁判重判工具（绝不重跑离线整理、Embedding、检索或 QA，直接消费 raw/*.json）：",
          "  --report-dir <dir>            已有评测目录（如 reports/locomo-full-v2-1-3a）",
          "  --runs <0,A,B>                指定重判的对照组（默认自动重判目录内存在的全部对照组）",
          "  --sample-size <N|all>         按 5 类 × 各对话确定性分层抽样题数（默认 300；传 all 全量重判）",
          "  --seed <int>                  分层抽样固定随机种子（默认 20261216）",
          "  --judge-model <model>         异构裁判模型名（或设置 LOCOMO_REJUDGE_MODEL / LOCOMO_SECONDARY_JUDGE_MODEL）",
          "  --judge-provider <provider>   协议适配（默认 openai_compatible；支持 openai/openai_compatible/anthropic/gemini）",
          "  --judge-base-url <url>        异构裁判 Base URL（或 LOCOMO_REJUDGE_BASE_URL）",
          "  --judge-api-key-env <ENV>     读取 API Key 的环境变量名（默认 LOCOMO_REJUDGE_API_KEY / LOCOMO_SECONDARY_JUDGE_API_KEY）",
          "  --max-tokens <N>              单题判定最大输出 Token（默认 256）",
          "  --reasoning-effort <level>    可选透传推理强度（如 none/minimal/low/medium/high）",
          "  --thinking <disabled|enabled> 可选透传 thinking.type 开关（兼容支持关闭思考的端点）",
          "  --concurrency <N>             重判并发数（默认 4）",
          "  --resume                      启用 <report-dir>/rejudge-cache/ 断点续判缓存",
          "  --dry-run                     仅校验读取、分层抽样与缓存命中，不发起任何 LLM 调用",
          "  --pricing <path>              自定义模型单价 JSON",
          "  --out-prefix <name>           输出报告文件前缀（默认 rejudge-report）",
        ].join("\n"),
      );
      process.exit(0);
    } else if (arg === "--report-dir" && next !== undefined) {
      reportDir = path.resolve(next);
      i += 1;
    } else if (arg === "--runs" && next !== undefined) {
      const parsed = next
        .split(",")
        .map((r) => r.trim().toUpperCase())
        .filter((r): r is BenchmarkRunId => r === "0" || r === "A" || r === "B");
      if (parsed.length > 0) {
        runs = RUN_ORDER.filter((id) => parsed.includes(id));
      }
      i += 1;
    } else if (arg === "--sample-size" && next !== undefined) {
      const trimmed = next.trim().toLowerCase();
      if (trimmed === "all") {
        sampleSize = "all";
      } else {
        const n = Number(trimmed);
        if (Number.isFinite(n) && n >= 1) {
          sampleSize = Math.floor(n);
        }
      }
      i += 1;
    } else if (arg === "--seed" && next !== undefined) {
      const n = Number(next);
      if (Number.isFinite(n)) seed = Math.floor(n);
      i += 1;
    } else if (arg === "--judge-model" && next !== undefined) {
      judgeModel = next.trim();
      i += 1;
    } else if (arg === "--judge-provider" && next !== undefined) {
      judgeProvider = next.trim();
      i += 1;
    } else if (arg === "--judge-base-url" && next !== undefined) {
      judgeBaseUrl = next.trim();
      i += 1;
    } else if (arg === "--judge-api-key-env" && next !== undefined) {
      judgeApiKeyEnv = next.trim();
      i += 1;
    } else if (arg === "--max-tokens" && next !== undefined) {
      const n = Number(next);
      if (Number.isFinite(n) && n >= 32) maxTokens = Math.floor(n);
      i += 1;
    } else if (arg === "--reasoning-effort" && next !== undefined) {
      reasoningEffort = next.trim();
      i += 1;
    } else if (arg === "--thinking" && next !== undefined) {
      const v = next.trim().toLowerCase();
      if (v === "disabled" || v === "enabled") thinking = v;
      i += 1;
    } else if (arg === "--concurrency" && next !== undefined) {
      const n = Number(next);
      if (Number.isFinite(n) && n >= 1) concurrency = Math.floor(n);
      i += 1;
    } else if (arg === "--resume") {
      resume = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--pricing" && next !== undefined) {
      pricingPath = path.resolve(next);
      i += 1;
    } else if (arg === "--out-prefix" && next !== undefined) {
      outPrefix = next.trim() || "rejudge-report";
      i += 1;
    }
  }

  if (reportDir === undefined) {
    throw new Error(
      "必须提供 --report-dir <dir>（例如 --report-dir reports/locomo-full-v2-1-3a）。",
    );
  }

  return {
    reportDir,
    ...(runs !== undefined ? { runs } : {}),
    sampleSize,
    seed,
    ...(judgeModel !== undefined ? { judgeModel } : {}),
    ...(judgeProvider !== undefined ? { judgeProvider } : {}),
    ...(judgeBaseUrl !== undefined ? { judgeBaseUrl } : {}),
    ...(judgeApiKeyEnv !== undefined ? { judgeApiKeyEnv } : {}),
    maxTokens,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    concurrency,
    resume,
    dryRun,
    ...(pricingPath !== undefined ? { pricingPath } : {}),
    outPrefix,
  };
}
