import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  anthropicProvider,
  geminiProvider,
  ModelRouter,
  openAICompatibleProvider,
  openAIProvider,
  type LlmClient,
  type ModelProfile,
} from "@chorus-bot/llm";
import { CostLedger, CostTrackingLlmClient, loadPricingTable } from "./cost-ledger.js";
import { evaluateQaRecords, runDualJudgeCrossCheck } from "./evaluator.js";
import { ingestLocomoConversation, resolveConversationCacheDbPath } from "./ingestion-adapter.js";
import { loadLocomoDataset, LocomoDatasetNotFoundError, selectConversations } from "./loader.js";
import {
  buildReportFromArtifacts,
  formatLocomoReportMarkdown,
  writeLocomoReportBundle,
} from "./reporter.js";
import { DEFAULT_RUN_A_TOP_K, runConversationExperiment } from "./runners.js";
import type { BenchmarkRunId, ConsolidateMode, ConversationRunArtifact } from "./types.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const defaultCacheRoot = path.resolve(repoRoot, "tests/benchmark/locomo/.cache");
const defaultOutRoot = path.resolve(repoRoot, "tests/benchmark/reports");

export interface LocomoCliArgs {
  readonly dataPath?: string;
  readonly runs: readonly BenchmarkRunId[];
  readonly conversations?: string;
  /** 逗号分隔的目标 sample_id 白名单（如 `conv-42,conv-47`），优先级高于 `--conversations`。 */
  readonly sampleIds?: string;
  readonly consolidateMode: ConsolidateMode;
  readonly resume: boolean;
  readonly dualJudge: boolean;
  readonly outDir: string;
  readonly runTag: string;
  readonly pricingPath?: string;
  readonly topK?: number;
  readonly temperature: number;
  readonly qaConcurrency: number;
  readonly skipJudge: boolean;
}

export function parseLocomoCliArgs(argv: readonly string[]): LocomoCliArgs {
  let dataPath: string | undefined;
  let runs: BenchmarkRunId[] = ["0", "A", "B"];
  let conversations: string | undefined;
  let sampleIds: string | undefined;
  let consolidateMode: ConsolidateMode = "session";
  let resume = false;
  let dualJudge = false;
  let outDir: string | undefined;
  let runTag: string | undefined;
  let pricingPath: string | undefined;
  let topK: number | undefined;
  let temperature = 0;
  let qaConcurrency = 4;
  let skipJudge = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];

    if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "用法：pnpm bench:locomo -- [options]",
          "",
          "核心参数：",
          "  --data <path>                 LoCoMo 数据集路径（默认 data/locomo10.json 或 LOCOMO_DATA_PATH）",
          "  --runs 0,A,B                  要运行的对照组（默认 0,A,B）",
          "  --conversations <N|ids>       前 N 段对话（如 2 跑 Pilot）或逗号分隔 sample_id 列表",
          "  --sample-ids <ids>            逗号分隔的精确 sample_id 白名单（例如 conv-42,conv-47）",
          "  --consolidate session|turn|epoch_fork  画布整理粒度：session（默认）、turn（every_n_turns）或 epoch_fork（V2.2 整段 Epoch 同模型整理）",
          "  --resume                      启用 SQLite 建库与每对话 QA 产物断点续跑",
          "  --dual-judge                  启用异构第二裁判对分层抽样 200 题交叉盲评（需配置 LOCOMO_SECONDARY_JUDGE_*）",
          "  --out <dir>                   报告与原始工件输出目录",
          "  --run-tag <tag>               本次实验标签（同时用于 SQLite 缓存隔离目录）",
          "  --pricing <path>              自定义模型每百万 Token 单价 JSON",
          "  --top-k <N>                   冷库检索 Top-K（Run A 与 Run B 均默认 8）",
          "  --temperature <num>           QA 生成温度（默认 0）",
          "  --concurrency <N>             单对话内 QA 并发度（默认 4）",
          "  --skip-judge                  仅跑 QA 与 Token F1，跳过 LLM-as-a-Judge",
        ].join("\n"),
      );
      process.exit(0);
    } else if (arg === "--data" && next !== undefined) {
      dataPath = next;
      i += 1;
    } else if (arg === "--runs" && next !== undefined) {
      const parsedRuns = next
        .split(",")
        .map((r) => r.trim().toUpperCase())
        .filter((r): r is BenchmarkRunId => r === "0" || r === "A" || r === "B");
      if (parsedRuns.length > 0) runs = parsedRuns;
      i += 1;
    } else if (arg === "--conversations" && next !== undefined) {
      conversations = next;
      i += 1;
    } else if (arg === "--sample-ids" && next !== undefined) {
      sampleIds = next;
      i += 1;
    } else if (arg === "--consolidate" && next !== undefined) {
      const v = next.trim().toLowerCase();
      if (v === "epoch_fork" || v === "epoch-fork" || v === "epoch") {
        consolidateMode = "epoch_fork";
      } else if (v === "turn" || v === "every_n_turns") {
        consolidateMode = "every_n_turns";
      } else {
        consolidateMode = "session";
      }
      i += 1;
    } else if (arg === "--resume") {
      resume = true;
    } else if (arg === "--dual-judge") {
      dualJudge = true;
    } else if (arg === "--out" && next !== undefined) {
      outDir = path.resolve(next);
      i += 1;
    } else if (arg === "--run-tag" && next !== undefined) {
      runTag = next.trim();
      i += 1;
    } else if (arg === "--pricing" && next !== undefined) {
      pricingPath = path.resolve(next);
      i += 1;
    } else if (arg === "--top-k" && next !== undefined) {
      const n = Number(next);
      if (Number.isFinite(n) && n >= 1) topK = Math.floor(n);
      i += 1;
    } else if (arg === "--temperature" && next !== undefined) {
      const t = Number(next);
      if (Number.isFinite(t) && t >= 0) temperature = t;
      i += 1;
    } else if (arg === "--concurrency" && next !== undefined) {
      const c = Number(next);
      if (Number.isFinite(c) && c >= 1) qaConcurrency = Math.floor(c);
      i += 1;
    } else if (arg === "--skip-judge") {
      skipJudge = true;
    }
  }

  const effectiveTag =
    runTag ?? `locomo-${consolidateMode}-${new Date().toISOString().slice(0, 10)}`;
  const effectiveOutDir = outDir ?? path.join(defaultOutRoot, effectiveTag);

  return {
    ...(dataPath !== undefined ? { dataPath } : {}),
    runs,
    ...(conversations !== undefined ? { conversations } : {}),
    ...(sampleIds !== undefined ? { sampleIds } : {}),
    consolidateMode,
    resume,
    dualJudge,
    outDir: effectiveOutDir,
    runTag: effectiveTag,
    ...(pricingPath !== undefined ? { pricingPath } : {}),
    ...(topK !== undefined ? { topK } : {}),
    temperature,
    qaConcurrency,
    skipJudge,
  };
}

/** 极简两层 YAML 解析器，专用于读取 `config/models.yaml` 的 `profiles` 映射，零外部依赖。 */
function parseSimpleModelsYaml(content: string): Record<string, Record<string, string | number>> {
  const profiles: Record<string, Record<string, string | number>> = {};
  let inProfiles = false;
  let currentProfile: string | undefined;

  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.replace(/#.*$/u, "");
    if (line.trim().length === 0) continue;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();

    if (indent === 0) {
      inProfiles = trimmed === "profiles:";
      currentProfile = undefined;
      continue;
    }
    if (!inProfiles) continue;

    if (indent === 2 && trimmed.endsWith(":")) {
      currentProfile = trimmed.slice(0, -1).trim();
      profiles[currentProfile] = {};
      continue;
    }
    if (indent >= 4 && currentProfile !== undefined) {
      const colonIdx = trimmed.indexOf(":");
      if (colonIdx <= 0) continue;
      const key = trimmed.slice(0, colonIdx).trim();
      const rawVal = trimmed
        .slice(colonIdx + 1)
        .trim()
        .replace(/^["']|["']$/g, "");
      const num = Number(rawVal);
      profiles[currentProfile]![key] =
        rawVal.length > 0 && Number.isFinite(num) && /^\d+(?:\.\d+)?$/.test(rawVal) ? num : rawVal;
    }
  }
  return profiles;
}

/**
 * 装载带 HTTP Usage 拦截器的真实 ModelRouter（零修改 `packages/llm` 生产代码）。
 * 自动复用 `.env`、`/config/models.yaml` 与 `CHORUS_EMBED_*` 环境变量。
 */
async function createTrackedLiveRouter(ledger: CostLedger): Promise<{
  readonly router: ModelRouter;
  readonly client: CostTrackingLlmClient;
  readonly qaModelName: string;
  readonly primaryJudgeModelName: string;
  readonly configuredEmbedModelName: string;
  readonly secondaryJudge?: { readonly client: LlmClient; readonly modelName: string };
}> {
  const envPath = path.resolve(repoRoot, ".env");
  if (existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }

  const configDirectory = path.resolve(
    process.env["CHORUS_CONFIG_DIR"] ?? path.resolve(repoRoot, "config"),
  );
  const modelsYamlPath = path.resolve(configDirectory, "models.yaml");
  const yamlProfiles = parseSimpleModelsYaml(readFileSync(modelsYamlPath, "utf8"));

  const interceptedFetch = ledger.createFetchInterceptor(globalThis.fetch);
  const router = new ModelRouter()
    .registerProvider("openai", openAIProvider)
    .registerProvider("openai_compatible", openAICompatibleProvider)
    .registerProvider("anthropic", anthropicProvider)
    .registerProvider("gemini", geminiProvider);

  const coreProfiles: readonly ModelProfile[] = [
    "step0_fast",
    "slow_planner",
    "talker_chat",
    "sidecar_extract",
  ];
  let qaModelName = "unknown";
  let primaryJudgeModelName = "unknown";

  for (const profile of coreProfiles) {
    const raw = yamlProfiles[profile];
    if (
      raw === undefined ||
      typeof raw["provider"] !== "string" ||
      typeof raw["model"] !== "string"
    ) {
      throw new Error(`models.yaml 缺少有效档位 ${profile}。`);
    }
    const apiKeyEnv = typeof raw["apiKeyEnv"] === "string" ? raw["apiKeyEnv"] : undefined;
    const baseUrlEnv = typeof raw["baseUrlEnv"] === "string" ? raw["baseUrlEnv"] : undefined;
    const apiKey = apiKeyEnv !== undefined ? process.env[apiKeyEnv]?.trim() : undefined;
    const baseUrl = baseUrlEnv !== undefined ? process.env[baseUrlEnv]?.trim() : undefined;

    router.registerProfile(profile, {
      provider: raw["provider"],
      model: raw["model"],
      ...(apiKey ? { apiKey } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      fetch: interceptedFetch,
    });
    if (profile === "talker_chat") qaModelName = raw["model"];
    if (profile === "slow_planner") primaryJudgeModelName = raw["model"];
  }

  // 注册 memory_embed 档位（优先读取 CHORUS_EMBED_MODEL，其次回退 models.yaml）。
  const yamlEmbed = yamlProfiles["memory_embed"];
  const embedModel =
    process.env["CHORUS_EMBED_MODEL"]?.trim() ||
    (typeof yamlEmbed?.["model"] === "string" ? yamlEmbed["model"] : "");
  const embedApiKey = process.env["CHORUS_EMBED_API_KEY"]?.trim();
  const embedBaseUrl = process.env["CHORUS_EMBED_BASE_URL"]?.trim();
  const configuredEmbedModelName = embedModel || "none";

  if (embedModel.length > 0 && embedApiKey) {
    const dimensions =
      typeof yamlEmbed?.["dimensions"] === "number" ? yamlEmbed["dimensions"] : undefined;
    router.registerProfile("memory_embed", {
      provider: "openai",
      model: embedModel,
      apiKey: embedApiKey,
      ...(embedBaseUrl ? { baseUrl: embedBaseUrl } : {}),
      ...(dimensions !== undefined && !process.env["CHORUS_EMBED_MODEL"] ? { dimensions } : {}),
      timeoutMs: 15_000,
      fetch: interceptedFetch,
    });
  }

  // 可选：异构第二裁判配置（LOCOMO_SECONDARY_JUDGE_MODEL / API_KEY / BASE_URL / PROVIDER）。
  let secondaryJudge: { readonly client: LlmClient; readonly modelName: string } | undefined;
  const secondaryModel = process.env["LOCOMO_SECONDARY_JUDGE_MODEL"]?.trim();
  if (secondaryModel) {
    const secondaryProvider = process.env["LOCOMO_SECONDARY_JUDGE_PROVIDER"]?.trim() || "openai";
    const secondaryApiKey =
      process.env["LOCOMO_SECONDARY_JUDGE_API_KEY"]?.trim() ||
      process.env["CHORUS_LLM_API_KEY"]?.trim();
    const secondaryBaseUrl =
      process.env["LOCOMO_SECONDARY_JUDGE_BASE_URL"]?.trim() ||
      process.env["CHORUS_LLM_BASE_URL"]?.trim();

    const secRouter = new ModelRouter()
      .registerProvider("openai", openAIProvider)
      .registerProvider("openai_compatible", openAICompatibleProvider)
      .registerProvider("anthropic", anthropicProvider)
      .registerProvider("gemini", geminiProvider);
    secRouter.registerProfile("slow_planner", {
      provider: secondaryProvider,
      model: secondaryModel,
      ...(secondaryApiKey ? { apiKey: secondaryApiKey } : {}),
      ...(secondaryBaseUrl ? { baseUrl: secondaryBaseUrl } : {}),
      fetch: interceptedFetch,
    });
    secondaryJudge = {
      client: new CostTrackingLlmClient(secRouter, ledger),
      modelName: secondaryModel,
    };
  }

  return {
    router,
    client: new CostTrackingLlmClient(router, ledger),
    qaModelName,
    primaryJudgeModelName,
    configuredEmbedModelName,
    ...(secondaryJudge !== undefined ? { secondaryJudge } : {}),
  };
}

function resolveRawArtifactPath(outDir: string, sampleId: string, runId: BenchmarkRunId): string {
  const safeSample = sampleId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(outDir, "raw", `${safeSample}.run-${runId}.json`);
}

async function main(): Promise<void> {
  const args = parseLocomoCliArgs(process.argv.slice(2));

  let dataset: ReturnType<typeof loadLocomoDataset>;
  try {
    dataset = loadLocomoDataset(args.dataPath);
  } catch (error) {
    if (error instanceof LocomoDatasetNotFoundError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }

  const selectedSamples = selectConversations(
    dataset.samples,
    args.sampleIds ?? args.conversations,
  );
  const pricingTable = loadPricingTable(args.pricingPath);
  const ledger = new CostLedger();
  const live = await createTrackedLiveRouter(ledger);

  // 运行时探测并校验实际返回的精确 Embedding 模型版本（例如 doubao-embedding-vision-251215）。
  let verifiedEmbedModel = live.configuredEmbedModelName;
  if (live.client.isEmbeddingConfigured()) {
    try {
      const probe = await live.client.embed({
        profile: "memory_embed",
        input: "locomo embedding model version probe",
        timeoutMs: 10_000,
      });
      if (probe.model.trim().length > 0) {
        verifiedEmbedModel = probe.model.trim();
        ledger.recordEmbedModel(verifiedEmbedModel);
      }
      console.log(
        `[locomo] 在线 Embedding 探活成功：model=${verifiedEmbedModel}, dim=${probe.dimensions}`,
      );
    } catch (error) {
      console.warn(
        `[locomo] 在线 Embedding 探活失败，将在检索时平滑降级字面模式：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    console.warn("[locomo] 未配置在线 Embedding（CHORUS_EMBED_API_KEY），将使用字面检索模式。");
  }

  mkdirSync(path.join(args.outDir, "raw"), { recursive: true });
  const needsCold = args.runs.includes("A") || args.runs.includes("B");
  const needsCanvas = args.runs.includes("B");
  const artifacts: ConversationRunArtifact[] = [];

  console.log(
    `[locomo] 启动评测：runTag=${args.runTag}, conversations=${selectedSamples.length}/${dataset.samples.length}, runs=${args.runs.join(",")}, consolidate=${args.consolidateMode}, resume=${args.resume}`,
  );

  for (const sample of selectedSamples) {
    console.log(
      `\n[locomo] === 对话 ${sample.sampleId} (${sample.speakerA} & ${sample.speakerB}, sessions=${sample.sessions.length}, qa=${sample.qa.length}) ===`,
    );

    let dbHandle: Awaited<ReturnType<typeof ingestLocomoConversation>> | undefined;
    if (needsCold) {
      const dbPath = resolveConversationCacheDbPath(defaultCacheRoot, args.runTag, sample.sampleId);
      console.log(`[locomo] 建库/加载缓存 SQLite: ${dbPath}`);
      dbHandle = await ingestLocomoConversation({
        sample,
        dbPath,
        llmClient: live.client,
        ledger,
        llmModelName: live.qaModelName,
        fallbackEmbedModelName: verifiedEmbedModel,
        buildWorkingCanvas: needsCanvas,
        consolidateMode: args.consolidateMode,
        resume: args.resume,
      });
      if (dbHandle.summary.embedModel !== "none") {
        verifiedEmbedModel = dbHandle.summary.embedModel;
      }
      console.log(
        `[locomo] 建库完成：coldWindows=${dbHandle.summary.coldWindowCount} (cache=${dbHandle.summary.coldIngestedFromCache}), canvasCache=${dbHandle.summary.canvasIngestedFromCache}, finalCanvasChars=${dbHandle.summary.v2CanvasStats?.finalCanvasChars ?? 0}, chapters=${dbHandle.summary.v2CanvasStats?.chapterCount ?? 0} (voluntary=${dbHandle.summary.v2CanvasStats?.voluntaryForkCount ?? 0}, safetyValve=${dbHandle.summary.v2CanvasStats?.safetyValveForkCount ?? 0}), rollbacks=${dbHandle.summary.v2CanvasStats?.hardLimitRollbackCount ?? 0}`,
      );
    }

    try {
      for (const runId of args.runs) {
        const rawPath = resolveRawArtifactPath(args.outDir, sample.sampleId, runId);
        let artifact: ConversationRunArtifact;

        if (args.resume && existsSync(rawPath)) {
          artifact = JSON.parse(readFileSync(rawPath, "utf8")) as ConversationRunArtifact;
          console.log(`[locomo] [Run ${runId}] --resume 复用已有工件：${rawPath}`);
        } else {
          console.log(`[locomo] [Run ${runId}] 开始执行 ${sample.qa.length} 道 QA...`);
          artifact = await runConversationExperiment({
            runId,
            runTag: args.runTag,
            sample,
            llmClient: live.client,
            ledger,
            qaModelName: live.qaModelName,
            embedModelName: verifiedEmbedModel,
            temperature: args.temperature,
            ...(dbHandle !== undefined ? { db: dbHandle.db, ingestion: dbHandle.summary } : {}),
            ...(args.topK !== undefined ? { topK: args.topK } : {}),
            qaConcurrency: args.qaConcurrency,
            onProgress: (done, total) => {
              if (done % 25 === 0 || done === total) {
                console.log(`[locomo] [Run ${runId}] ${sample.sampleId}: ${done}/${total}`);
              }
            },
          });
        }

        // 补充 Token F1 与主裁判 LLM-as-a-Judge 判定。
        const evaluatedRecords = await evaluateQaRecords({
          records: artifact.records,
          primaryJudgeClient: live.client,
          primaryJudgeModelName: live.primaryJudgeModelName,
          ledger,
          concurrency: args.qaConcurrency,
          skipJudge: args.skipJudge,
        });

        const updatedArtifact: ConversationRunArtifact = Object.freeze({
          ...artifact,
          records: evaluatedRecords,
        });
        writeFileSync(rawPath, JSON.stringify(updatedArtifact, null, 2), "utf8");
        artifacts.push(updatedArtifact);
      }
    } finally {
      dbHandle?.db.close();
    }
  }

  // 可选：双裁判交叉抽检（--dual-judge）。
  let dualJudgeAgreement: Awaited<ReturnType<typeof runDualJudgeCrossCheck>>["stats"] | undefined;
  if (args.dualJudge && !args.skipJudge) {
    if (live.secondaryJudge === undefined) {
      console.warn(
        "[locomo] 已指定 --dual-judge，但未配置 LOCOMO_SECONDARY_JUDGE_MODEL 环境变量，跳过交叉抽检。",
      );
    } else {
      const allRecords = artifacts.flatMap((a) => a.records);
      console.log(
        `[locomo] 开始双裁判交叉盲评（model=${live.secondaryJudge.modelName}, 最多 200 题分层抽样）...`,
      );
      const dualResult = await runDualJudgeCrossCheck({
        records: allRecords,
        secondaryJudgeClient: live.secondaryJudge.client,
        secondaryJudgeModelName: live.secondaryJudge.modelName,
        primaryJudgeModelName: live.primaryJudgeModelName,
        ledger,
        sampleSize: 200,
        concurrency: args.qaConcurrency,
      });
      dualJudgeAgreement = dualResult.stats;
    }
  }

  const report = buildReportFromArtifacts({
    runTag: args.runTag,
    dataPath: dataset.dataPath,
    totalConversationsInDataset: dataset.samples.length,
    runs: args.runs,
    consolidateMode: args.consolidateMode,
    topK: args.topK ?? DEFAULT_RUN_A_TOP_K,
    temperature: args.temperature,
    qaModel: live.qaModelName,
    embedModel: verifiedEmbedModel,
    primaryJudgeModel: live.primaryJudgeModelName,
    ...(live.secondaryJudge !== undefined
      ? { secondaryJudgeModel: live.secondaryJudge.modelName }
      : {}),
    artifacts,
    pricingTable,
    ...(dualJudgeAgreement !== undefined ? { dualJudgeAgreement } : {}),
  });

  const paths = writeLocomoReportBundle({
    outDir: args.outDir,
    report,
    artifacts,
  });

  console.log("\n" + formatLocomoReportMarkdown(report));
  console.log(
    `\n[locomo] 工件已落盘：\n  - ${paths.reportMdPath}\n  - ${paths.reportJsonPath}\n  - ${paths.errorAutopsyPath}`,
  );
}

const isDirectExecution =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((error) => {
    console.error("LOCOMO_BENCHMARK_FAILED:", error);
    process.exit(1);
  });
}
