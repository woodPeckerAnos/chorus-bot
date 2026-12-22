import { readFile } from "node:fs/promises";
import {
  anthropicProvider,
  geminiProvider,
  ModelRouter,
  openAICompatibleProvider,
  openAIProvider,
  type LlmProviderFactory,
  type ModelProfile,
} from "@chorus-bot/llm";
import { parse } from "yaml";

const profiles: readonly ModelProfile[] = [
  "step0_fast",
  "slow_planner",
  "talker_chat",
  "sidecar_extract",
];

const PROVIDERS: Readonly<Record<string, LlmProviderFactory>> = {
  openai: openAIProvider,
  openai_compatible: openAICompatibleProvider,
  anthropic: anthropicProvider,
  gemini: geminiProvider,
};

/**
 * 这些 provider 在缺 baseUrl 时会默认打到 api.openai.com。曾经的静默回退把
 * “没配端点”伪装成“模型不可用”，因此启动时必须显式提供，不再兜底。
 */
const REQUIRES_EXPLICIT_BASE_URL = new Set(["openai", "openai_compatible"]);

/** 厂商官方端点；只用于 anthropic / gemini 这类不会串到别家服务的默认值。 */
const VENDOR_DEFAULT_BASE_URLS: Readonly<Record<string, string>> = {
  anthropic: "https://api.anthropic.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
};

interface YamlProfile {
  readonly provider: string;
  readonly model: string;
  readonly baseUrlEnv?: string;
  readonly apiKeyEnv?: string;
}

/** 单个档位最终生效的路由；只含环境变量名与端点，绝不含密钥值。 */
export interface ResolvedProfile {
  readonly profile: ModelProfile;
  readonly provider: string;
  readonly model: string;
  readonly apiKeyEnv: string;
  readonly baseUrlEnv?: string;
  /** 实际请求端点（已去掉尾部斜杠）。 */
  readonly baseUrl: string;
}

export interface ModelRouterSetup {
  readonly router: ModelRouter;
  readonly profiles: readonly ResolvedProfile[];
}

/** 启动期配置错误：聚合所有档位的问题一次性报出，避免逐个修。 */
export class LlmConfigError extends Error {
  public readonly problems: readonly string[];

  public constructor(problems: readonly string[]) {
    super(
      `LLM 配置无效（config/models.yaml + 环境变量）：\n${problems.map((problem) => `  - ${problem}`).join("\n")}`,
    );
    this.name = "LlmConfigError";
    this.problems = problems;
  }
}

/**
 * 与 apps/bot-cli 相同的 ModelRouter 构造，但把密钥/端点缺失改为启动即失败：
 * 不再回退到 OPENAI_API_KEY 或 api.openai.com。密钥只从环境变量读取。
 */
export async function createModelRouter(modelsYamlPath: string): Promise<ModelRouterSetup> {
  const document = parse(await readFile(modelsYamlPath, "utf8")) as unknown;
  if (!isRecord(document) || !isRecord(document["profiles"])) {
    throw new Error("models.yaml 必须包含 profiles 映射。");
  }
  const yamlProfiles = document["profiles"];
  const router = new ModelRouter();
  for (const [name, factory] of Object.entries(PROVIDERS)) {
    router.registerProvider(name, factory);
  }

  const problems: string[] = [];
  const resolved: ResolvedProfile[] = [];

  for (const profile of profiles) {
    const value = yamlProfiles[profile];
    if (
      !isRecord(value) ||
      typeof value["provider"] !== "string" ||
      typeof value["model"] !== "string"
    ) {
      problems.push(`${profile}：缺少有效的 provider / model`);
      continue;
    }
    const config: YamlProfile = {
      provider: value["provider"],
      model: value["model"],
      ...(typeof value["baseUrlEnv"] === "string" ? { baseUrlEnv: value["baseUrlEnv"] } : {}),
      ...(typeof value["apiKeyEnv"] === "string" ? { apiKeyEnv: value["apiKeyEnv"] } : {}),
    };

    if (!(config.provider in PROVIDERS)) {
      problems.push(
        `${profile}：未注册的 provider "${config.provider}"（可选：${Object.keys(PROVIDERS).join(" / ")}）`,
      );
      continue;
    }
    if (config.model.trim().length === 0) {
      problems.push(`${profile}：model 不能为空`);
      continue;
    }

    const apiKey = readEnvironment(config.apiKeyEnv);
    if (apiKey === undefined) {
      problems.push(
        config.apiKeyEnv === undefined
          ? `${profile}：未配置 apiKeyEnv`
          : `${profile}：环境变量 ${config.apiKeyEnv} 未设置或为空`,
      );
    }

    const configuredBaseUrl = readEnvironment(config.baseUrlEnv);
    let baseUrl: string | undefined;
    if (configuredBaseUrl !== undefined) {
      const normalized = configuredBaseUrl.replace(/\/+$/, "");
      if (isHttpUrl(normalized)) {
        baseUrl = normalized;
      } else {
        problems.push(
          `${profile}：${config.baseUrlEnv ?? "baseUrl"} 不是合法的 http(s) URL（${configuredBaseUrl}）`,
        );
      }
    } else if (REQUIRES_EXPLICIT_BASE_URL.has(config.provider)) {
      problems.push(
        config.baseUrlEnv === undefined
          ? `${profile}：provider ${config.provider} 必须配置 baseUrlEnv（不再默认 api.openai.com）`
          : `${profile}：环境变量 ${config.baseUrlEnv} 未设置或为空（provider ${config.provider} 不再默认 api.openai.com）`,
      );
    } else {
      baseUrl = VENDOR_DEFAULT_BASE_URLS[config.provider];
    }

    if (apiKey === undefined || config.apiKeyEnv === undefined || baseUrl === undefined) continue;
    router.registerProfile(profile, {
      provider: config.provider,
      model: config.model,
      apiKey,
      baseUrl,
    });
    resolved.push({
      profile,
      provider: config.provider,
      model: config.model,
      apiKeyEnv: config.apiKeyEnv,
      ...(config.baseUrlEnv === undefined ? {} : { baseUrlEnv: config.baseUrlEnv }),
      baseUrl,
    });
  }

  // memory_embed 为可选档位：未配置 Key/URL 时静默跳过，不触发启动失败；
  // 记忆模块据此通过 router.isEmbeddingConfigured() 自动降级字面检索。
  // 支持通过环境变量 CHORUS_EMBED_MODEL（或 YAML 中的 modelEnv）覆盖默认模型名，
  // 避免火山方舟/自托管端点误用 OpenAI 默认模型名或不支持的 dimensions 参数触发 404/400 刷屏。
  const embedRaw = yamlProfiles["memory_embed"];
  if (
    isRecord(embedRaw) &&
    typeof embedRaw["provider"] === "string" &&
    typeof embedRaw["model"] === "string"
  ) {
    const provider = embedRaw["provider"];
    const modelEnv =
      typeof embedRaw["modelEnv"] === "string" ? embedRaw["modelEnv"] : "CHORUS_EMBED_MODEL";
    const envEmbedModel = readEnvironment(modelEnv);
    const model = envEmbedModel ?? embedRaw["model"].trim();
    const apiKeyEnv = typeof embedRaw["apiKeyEnv"] === "string" ? embedRaw["apiKeyEnv"] : undefined;
    const baseUrlEnv =
      typeof embedRaw["baseUrlEnv"] === "string" ? embedRaw["baseUrlEnv"] : undefined;
    const apiKey = readEnvironment(apiKeyEnv);
    const configuredBaseUrl = readEnvironment(baseUrlEnv);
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
    // 当通过 CHORUS_EMBED_MODEL 切换为异构嵌入模型时，除非显式设置了 CHORUS_EMBED_DIMENSIONS，
    // 否则省略 models.yaml 针对 OpenAI 写的默认 dimensions，防止上游端点拒收该参数。
    const dimensions =
      envEmbedModel !== undefined ? envDimensions : (envDimensions ?? yamlDimensions);
    const timeoutMs =
      typeof embedRaw["timeoutMs"] === "number" && Number.isFinite(embedRaw["timeoutMs"])
        ? embedRaw["timeoutMs"]
        : undefined;
    if (
      provider in PROVIDERS &&
      model.length > 0 &&
      apiKey !== undefined &&
      apiKeyEnv !== undefined
    ) {
      const normalizedUrl = configuredBaseUrl?.replace(/\/+$/, "");
      const baseUrl =
        normalizedUrl !== undefined && isHttpUrl(normalizedUrl)
          ? normalizedUrl
          : !REQUIRES_EXPLICIT_BASE_URL.has(provider)
            ? VENDOR_DEFAULT_BASE_URLS[provider]
            : undefined;
      if (baseUrl !== undefined) {
        router.registerProfile("memory_embed", {
          provider,
          model,
          apiKey,
          baseUrl,
          ...(dimensions === undefined ? {} : { dimensions }),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        });
        resolved.push({
          profile: "memory_embed",
          provider,
          model,
          apiKeyEnv,
          ...(baseUrlEnv === undefined ? {} : { baseUrlEnv }),
          baseUrl,
        });
      }
    }
  }

  if (problems.length > 0) throw new LlmConfigError(problems);
  return { router, profiles: resolved };
}

function readEnvironment(name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const value = process.env[name]?.trim();
  return value === "" ? undefined : value;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
