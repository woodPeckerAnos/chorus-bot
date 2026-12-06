import { readFile } from "node:fs/promises";
import {
  anthropicProvider,
  geminiProvider,
  ModelRouter,
  openAICompatibleProvider,
  openAIProvider,
  type ModelProfile,
} from "@chorus-bot/llm";
import { parse } from "yaml";

const profiles: readonly ModelProfile[] = ["step0_fast", "slow_planner", "talker_chat", "sidecar_extract"];

interface YamlProfile {
  readonly provider: string;
  readonly model: string;
  readonly baseUrlEnv?: string;
  readonly apiKeyEnv?: string;
}

/** 从热加载友好的 YAML 构造 ModelRouter；密钥只从环境变量读取，永不写入状态或日志。 */
export async function createModelRouter(modelsYamlPath: string): Promise<ModelRouter> {
  const document = parse(await readFile(modelsYamlPath, "utf8")) as unknown;
  if (!isRecord(document) || !isRecord(document["profiles"])) {
    throw new Error("models.yaml 必须包含 profiles 映射。");
  }
  const yamlProfiles = document["profiles"];
  const router = new ModelRouter()
    .registerProvider("openai", openAIProvider)
    .registerProvider("openai_compatible", openAICompatibleProvider)
    .registerProvider("anthropic", anthropicProvider)
    .registerProvider("gemini", geminiProvider);

  for (const profile of profiles) {
    const value = yamlProfiles[profile];
    if (!isRecord(value) || typeof value["provider"] !== "string" || typeof value["model"] !== "string") {
      throw new Error(`models.yaml 缺少有效档位 ${profile}。`);
    }
    const config: YamlProfile = {
      provider: value["provider"],
      model: value["model"],
      ...(typeof value["baseUrlEnv"] === "string" ? { baseUrlEnv: value["baseUrlEnv"] } : {}),
      ...(typeof value["apiKeyEnv"] === "string" ? { apiKeyEnv: value["apiKeyEnv"] } : {}),
    };
    const apiKey = readEnvironment(config.apiKeyEnv) ?? readEnvironment(defaultApiKeyEnv(config.provider));
    const baseUrl = readEnvironment(config.baseUrlEnv);
    router.registerProfile(profile, {
      provider: config.provider,
      model: config.model,
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(baseUrl === undefined ? {} : { baseUrl }),
    });
  }
  return router;
}

function readEnvironment(name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const value = process.env[name]?.trim();
  return value === "" ? undefined : value;
}

function defaultApiKeyEnv(provider: string): string | undefined {
  switch (provider) {
    case "openai":
    case "openai_compatible":
      return "OPENAI_API_KEY";
    case "anthropic":
      return "ANTHROPIC_API_KEY";
    case "gemini":
      return "GEMINI_API_KEY";
    default:
      return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
