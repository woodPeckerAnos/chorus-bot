import {
  anthropicProvider,
  geminiProvider,
  ModelRouter,
  openAICompatibleProvider,
  openAIProvider,
  type LlmClient,
} from "@chorus-bot/llm";
import { type CostLedger, CostTrackingLlmClient } from "../cost-ledger.js";
import type { RejudgeCliArgs } from "./types.js";

export function createLiveHeteroJudgeClient(
  args: RejudgeCliArgs,
  ledger: CostLedger,
): { readonly client: LlmClient; readonly modelName: string } {
  const modelName =
    args.judgeModel ??
    process.env["LOCOMO_REJUDGE_MODEL"]?.trim() ??
    process.env["LOCOMO_SECONDARY_JUDGE_MODEL"]?.trim();
  if (!modelName) {
    throw new Error(
      "未指定异构裁判模型：请传入 --judge-model <model> 或设置 LOCOMO_REJUDGE_MODEL / LOCOMO_SECONDARY_JUDGE_MODEL。",
    );
  }

  const provider =
    args.judgeProvider ??
    process.env["LOCOMO_REJUDGE_PROVIDER"]?.trim() ??
    process.env["LOCOMO_SECONDARY_JUDGE_PROVIDER"]?.trim() ??
    "openai_compatible";

  const baseUrl =
    args.judgeBaseUrl ??
    process.env["LOCOMO_REJUDGE_BASE_URL"]?.trim() ??
    process.env["LOCOMO_SECONDARY_JUDGE_BASE_URL"]?.trim();

  const apiKey =
    args.judgeApiKeyEnv !== undefined
      ? process.env[args.judgeApiKeyEnv]?.trim()
      : (process.env["LOCOMO_REJUDGE_API_KEY"]?.trim() ??
        process.env["LOCOMO_SECONDARY_JUDGE_API_KEY"]?.trim());
  if (!apiKey) {
    const expectedEnv =
      args.judgeApiKeyEnv ?? "LOCOMO_REJUDGE_API_KEY (或 LOCOMO_SECONDARY_JUDGE_API_KEY)";
    throw new Error(`未找到异构裁判 API Key：请先在环境或 .env 中配置 ${expectedEnv}。`);
  }

  const providerOptions: Record<string, unknown> = {};
  if (args.reasoningEffort !== undefined && args.reasoningEffort !== "none") {
    providerOptions["reasoning_effort"] = args.reasoningEffort;
  }
  if (args.thinking !== undefined) {
    providerOptions["thinking"] = { type: args.thinking };
  }

  const interceptedFetch = ledger.createFetchInterceptor(globalThis.fetch);
  const router = new ModelRouter()
    .registerProvider("openai", openAIProvider)
    .registerProvider("openai_compatible", openAICompatibleProvider)
    .registerProvider("anthropic", anthropicProvider)
    .registerProvider("gemini", geminiProvider);

  router.registerProfile("slow_planner", {
    provider,
    model: modelName,
    apiKey,
    ...(baseUrl ? { baseUrl } : {}),
    ...(Object.keys(providerOptions).length > 0 ? { providerOptions } : {}),
    fetch: interceptedFetch,
  });

  return {
    client: new CostTrackingLlmClient(router, ledger),
    modelName,
  };
}
