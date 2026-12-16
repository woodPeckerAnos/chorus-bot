import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { LlmClient, ModelRouter } from "@chorus-bot/llm";
import { createModelRouter } from "../../../../apps/bot-cli/src/model-router.js";

export type BenchmarkRunMode = "mock" | "live";

const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));

/**
 * 为 Live 模式装载 ModelRouter（复用 `.env` 与 `CHORUS_EMBED_*` 环境变量约定）。
 * 与 `scripts/smoke-memory-v2.ts` 保持完全一致的配置解析，避免任何私有配置分叉。
 */
export async function loadLiveModelRouter(): Promise<ModelRouter> {
  const envPath = resolve(repoRoot, ".env");
  if (existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }
  const configDirectory = resolve(process.env["CHORUS_CONFIG_DIR"] ?? resolve(repoRoot, "config"));
  const router = await createModelRouter(resolve(configDirectory, "models.yaml"));

  const embedModel = process.env["CHORUS_EMBED_MODEL"]?.trim();
  if (embedModel !== undefined && embedModel.length > 0) {
    const embedApiKey = process.env["CHORUS_EMBED_API_KEY"]?.trim();
    const embedBaseUrl = process.env["CHORUS_EMBED_BASE_URL"]?.trim();
    router.registerProfile("memory_embed", {
      provider: "openai",
      model: embedModel,
      ...(embedApiKey !== undefined && embedApiKey.length > 0 ? { apiKey: embedApiKey } : {}),
      ...(embedBaseUrl !== undefined && embedBaseUrl.length > 0 ? { baseUrl: embedBaseUrl } : {}),
    });
  }
  return router;
}

export async function withLiveRetry<T>(
  label: string,
  fn: () => Promise<T>,
  attempts = 2,
): Promise<T> {
  let lastError: unknown;
  for (let i = 1; i <= attempts; i += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (i < attempts) {
        const msg = error instanceof Error ? error.message : String(error);
        console.warn(`[retry:${label}] attempt ${i} failed: ${msg}`);
        await new Promise((r) => setTimeout(r, 800 * i));
      }
    }
  }
  throw lastError;
}

export interface SuiteRunOptions {
  readonly mode: BenchmarkRunMode;
  readonly liveLlm?: LlmClient;
}
