import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelProfile } from "@chorus-bot/llm";
import { createModelRouter, LlmConfigError } from "../model-router.js";

const PROFILES: readonly ModelProfile[] = [
  "step0_fast",
  "slow_planner",
  "talker_chat",
  "sidecar_extract",
];

const ENV_KEYS = [
  "CHORUS_LLM_API_KEY",
  "CHORUS_LLM_BASE_URL",
  "CHORUS_EMBED_API_KEY",
  "CHORUS_EMBED_BASE_URL",
  "CHORUS_EMBED_MODEL",
  "CHORUS_EMBED_DIMENSIONS",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
] as const;

type EnvKey = (typeof ENV_KEYS)[number];

const originalEnvironment = new Map<EnvKey, string | undefined>(
  ENV_KEYS.map((key) => [key, process.env[key]]),
);

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = originalEnvironment.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** 先清空所有相关变量再按用例设置，避免开发机上的真实密钥影响断言。 */
function setEnvironment(values: Partial<Record<EnvKey, string>>): void {
  for (const key of ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) process.env[key] = value;
  }
}

interface ProfileSpec {
  readonly provider: string;
  readonly model: string;
  readonly apiKeyEnv?: string;
  readonly baseUrlEnv?: string;
}

/** 覆盖项；null 表示在 YAML 中不写该字段。 */
interface ProfileOverrides {
  readonly provider?: string;
  readonly model?: string;
  readonly apiKeyEnv?: string | null;
  readonly baseUrlEnv?: string | null;
}

const DEFAULT_SPEC: ProfileSpec = {
  provider: "openai",
  model: "deepseek-flash",
  apiKeyEnv: "CHORUS_LLM_API_KEY",
  baseUrlEnv: "CHORUS_LLM_BASE_URL",
};

function modelsYaml(overrides: Partial<Record<ModelProfile, ProfileOverrides>> = {}): string {
  const lines = ["profiles:"];
  for (const profile of PROFILES) {
    const spec = { ...DEFAULT_SPEC, ...overrides[profile] };
    lines.push(
      `  ${profile}:`,
      `    provider: ${JSON.stringify(spec.provider)}`,
      `    model: ${JSON.stringify(spec.model)}`,
    );
    if (spec.apiKeyEnv != null) lines.push(`    apiKeyEnv: ${spec.apiKeyEnv}`);
    if (spec.baseUrlEnv != null) lines.push(`    baseUrlEnv: ${spec.baseUrlEnv}`);
  }
  return `${lines.join("\n")}\n`;
}

async function writeModels(yaml: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "chorus-models-"));
  const path = join(directory, "models.yaml");
  await writeFile(path, yaml, "utf8");
  return path;
}

async function problemsOf(yaml: string): Promise<readonly string[]> {
  try {
    await createModelRouter(await writeModels(yaml));
  } catch (error) {
    if (error instanceof LlmConfigError) return error.problems;
    throw error;
  }
  throw new Error("期望启动失败，但配置被接受了");
}

describe("createModelRouter", () => {
  it("全部档位解析成功时返回路由报告：含变量名与端点，不含密钥", async () => {
    setEnvironment({
      CHORUS_LLM_API_KEY: "sk-test-0123456789abcdef",
      CHORUS_LLM_BASE_URL: "https://api.deepseek.com/",
    });

    const { router, profiles } = await createModelRouter(await writeModels(modelsYaml()));

    expect(profiles).toEqual(
      PROFILES.map((profile) => ({
        profile,
        provider: "openai",
        model: "deepseek-flash",
        apiKeyEnv: "CHORUS_LLM_API_KEY",
        baseUrlEnv: "CHORUS_LLM_BASE_URL",
        baseUrl: "https://api.deepseek.com",
      })),
    );
    expect(JSON.stringify(profiles)).not.toContain("sk-test");
    // 四个档位都能取到真实 provider client，而不是在第一次请求时才暴露问题。
    for (const profile of PROFILES) expect(router.getClient(profile)).toBeDefined();
  });

  it("缺少配置的 key 时启动即失败，不再回退到 OPENAI_API_KEY", async () => {
    setEnvironment({
      OPENAI_API_KEY: "sk-openai-0123456789abcdef",
      CHORUS_LLM_BASE_URL: "https://api.deepseek.com",
    });

    const problems = await problemsOf(modelsYaml());

    expect(problems).toHaveLength(PROFILES.length);
    for (const profile of PROFILES) {
      expect(problems).toContain(`${profile}：环境变量 CHORUS_LLM_API_KEY 未设置或为空`);
    }
  });

  it("openai 系缺少 baseUrl 时启动即失败，不再默认 api.openai.com", async () => {
    setEnvironment({ CHORUS_LLM_API_KEY: "sk-test-0123456789abcdef" });

    const problems = await problemsOf(modelsYaml());

    expect(problems).toHaveLength(PROFILES.length);
    for (const problem of problems) expect(problem).toContain("不再默认 api.openai.com");
  });

  it("空白环境变量等同未设置", async () => {
    setEnvironment({ CHORUS_LLM_API_KEY: "   ", CHORUS_LLM_BASE_URL: "  " });

    const problems = await problemsOf(modelsYaml());

    expect(problems).toHaveLength(PROFILES.length * 2);
  });

  it("anthropic / gemini 允许使用厂商官方默认端点", async () => {
    setEnvironment({
      CHORUS_LLM_API_KEY: "sk-test-0123456789abcdef",
      CHORUS_LLM_BASE_URL: "https://api.deepseek.com",
      ANTHROPIC_API_KEY: "sk-ant-0123456789abcdef",
      GEMINI_API_KEY: "gemini-0123456789abcdef",
    });

    const { profiles } = await createModelRouter(
      await writeModels(
        modelsYaml({
          step0_fast: {
            provider: "anthropic",
            model: "claude-sonnet-4",
            apiKeyEnv: "ANTHROPIC_API_KEY",
            baseUrlEnv: null,
          },
          talker_chat: {
            provider: "gemini",
            model: "gemini-2.5-flash",
            apiKeyEnv: "GEMINI_API_KEY",
            baseUrlEnv: null,
          },
        }),
      ),
    );

    expect(profiles.find((entry) => entry.profile === "step0_fast")).toMatchObject({
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
    });
    expect(profiles.find((entry) => entry.profile === "talker_chat")).toMatchObject({
      provider: "gemini",
      apiKeyEnv: "GEMINI_API_KEY",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    });
  });

  it("聚合所有档位的问题一次性报出", async () => {
    setEnvironment({
      CHORUS_LLM_API_KEY: "sk-test-0123456789abcdef",
      CHORUS_LLM_BASE_URL: "https://api.deepseek.com",
    });

    const problems = await problemsOf(
      modelsYaml({
        step0_fast: { provider: "bedrock" },
        slow_planner: { baseUrlEnv: "CHORUS_LLM_BASE_URL_TYPO" },
        talker_chat: { model: "  " },
      }),
    );

    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain('未注册的 provider "bedrock"');
    expect(problems[1]).toContain("CHORUS_LLM_BASE_URL_TYPO 未设置或为空");
    expect(problems[2]).toContain("model 不能为空");
  });

  it("端点不是 http(s) URL 时启动即失败", async () => {
    setEnvironment({
      CHORUS_LLM_API_KEY: "sk-test-0123456789abcdef",
      CHORUS_LLM_BASE_URL: "api.deepseek.com",
    });

    const problems = await problemsOf(modelsYaml());

    expect(problems).toHaveLength(PROFILES.length);
    for (const problem of problems) expect(problem).toContain("不是合法的 http(s) URL");
  });

  it("models.yaml 缺少 profiles 映射时直接报错", async () => {
    await expect(createModelRouter(await writeModels("providers: {}\n"))).rejects.toThrow(
      "models.yaml 必须包含 profiles 映射。",
    );
  });

  it("读取 CHORUS_EMBED_MODEL 覆盖 memory_embed 默认模型名，避免异构端点 404", async () => {
    setEnvironment({
      CHORUS_LLM_API_KEY: "sk-test-0123456789abcdef",
      CHORUS_LLM_BASE_URL: "https://api.deepseek.com",
      CHORUS_EMBED_API_KEY: "ark-embed-key-0123456789",
      CHORUS_EMBED_BASE_URL: "https://ark.cn-beijing.volces.com/api/v3",
      CHORUS_EMBED_MODEL: "doubao-embedding-text-240715",
    });

    const yamlWithEmbed = [
      modelsYaml().trimEnd(),
      "  memory_embed:",
      "    provider: openai",
      "    model: text-embedding-3-small",
      "    baseUrlEnv: CHORUS_EMBED_BASE_URL",
      "    apiKeyEnv: CHORUS_EMBED_API_KEY",
      "    dimensions: 1536",
      "",
    ].join("\n");

    const { router, profiles } = await createModelRouter(await writeModels(yamlWithEmbed));
    expect(router.isEmbeddingConfigured()).toBe(true);
    expect(profiles.find((entry) => entry.profile === "memory_embed")).toEqual({
      profile: "memory_embed",
      provider: "openai",
      model: "doubao-embedding-text-240715",
      apiKeyEnv: "CHORUS_EMBED_API_KEY",
      baseUrlEnv: "CHORUS_EMBED_BASE_URL",
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    });
  });
});
