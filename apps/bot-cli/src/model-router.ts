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

const profiles: readonly ModelProfile[] = [
  "step0_fast",
  "slow_planner",
  "talker_chat",
  "sidecar_extract",
];

interface YamlProfile {
  readonly provider: string;
  readonly model: string;
  readonly baseUrlEnv?: string;
  readonly apiKeyEnv?: string;
  readonly dimensions?: number;
  readonly timeoutMs?: number;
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
    if (
      !isRecord(value) ||
      typeof value["provider"] !== "string" ||
      typeof value["model"] !== "string"
    ) {
      throw new Error(`models.yaml 缺少有效档位 ${profile}。`);
    }
    const config: YamlProfile = {
      provider: value["provider"],
      model: value["model"],
      ...(typeof value["baseUrlEnv"] === "string" ? { baseUrlEnv: value["baseUrlEnv"] } : {}),
      ...(typeof value["apiKeyEnv"] === "string" ? { apiKeyEnv: value["apiKeyEnv"] } : {}),
    };
    const apiKey =
      readEnvironment(config.apiKeyEnv) ?? readEnvironment(defaultApiKeyEnv(config.provider));
    const baseUrl = readEnvironment(config.baseUrlEnv);
    router.registerProfile(profile, {
      provider: config.provider,
      model: config.model,
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(baseUrl === undefined ? {} : { baseUrl }),
    });
  }

  // memory_embed 为可选档位：缺失或未配置密钥时跳过注册，让记忆层平滑降级字面检索。
  // 与 bot-web-server 保持一致：支持 CHORUS_EMBED_MODEL 覆盖默认模型名并规避不兼容 dimensions。
  const embedRaw = yamlProfiles["memory_embed"];
  if (
    isRecord(embedRaw) &&
    typeof embedRaw["provider"] === "string" &&
    typeof embedRaw["model"] === "string"
  ) {
    const apiKeyEnv = typeof embedRaw["apiKeyEnv"] === "string" ? embedRaw["apiKeyEnv"] : undefined;
    const baseUrlEnv =
      typeof embedRaw["baseUrlEnv"] === "string" ? embedRaw["baseUrlEnv"] : undefined;
    const modelEnv =
      typeof embedRaw["modelEnv"] === "string" ? embedRaw["modelEnv"] : "CHORUS_EMBED_MODEL";
    const envEmbedModel = readEnvironment(modelEnv);
    const model = envEmbedModel ?? embedRaw["model"].trim();
    const apiKey = readEnvironment(apiKeyEnv);
    const baseUrl = readEnvironment(baseUrlEnv);
    const yamlDimensions =
      typeof embedRaw["dimensions"] === "number" && Number.isFinite(embedRaw["dimensions"])
        ? embedRaw["dimensions"]
        : undefined;
    const envDimensionsRaw = readEnvironment("CHORUS_EMBED_DIMENSIONS");
    const envDimensionsParsed =
      envDimensionsRaw === undefined ? undefined : Number(envDimensionsRaw);
    const envDimensions =
      envDimensionsParsed !== undefined &&
      Number.isInteger(envDimensionsParsed) &&
      envDimensionsParsed > 0
        ? envDimensionsParsed
        : undefined;
    const dimensions =
      envEmbedModel !== undefined ? envDimensions : (envDimensions ?? yamlDimensions);
    const timeoutMs =
      typeof embedRaw["timeoutMs"] === "number" && Number.isFinite(embedRaw["timeoutMs"])
        ? embedRaw["timeoutMs"]
        : undefined;
    if (apiKey !== undefined && model.length > 0) {
      router.registerProfile("memory_embed", {
        provider: embedRaw["provider"],
        model,
        apiKey,
        ...(baseUrl === undefined ? {} : { baseUrl }),
        ...(dimensions === undefined ? {} : { dimensions }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
    }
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
