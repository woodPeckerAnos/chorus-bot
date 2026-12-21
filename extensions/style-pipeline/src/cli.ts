import { stat } from "node:fs/promises";
import {
  startExtensionIpcServer,
  type DecoratePromptParams,
  type ExtensionManifest,
} from "@chorus-bot/contracts";
import {
  DEFAULT_CHARACTER_CARD,
  loadDefaultStyleCard,
  loadStyleCardFromFile,
  type StyleCard,
} from "./character-card.js";
import { decoratePrompt } from "./decorate.js";

const buildRef = process.env.CHORUS_EXT_BUILD_REF ?? "style-pipeline@2.0.0";
const configuredCardPath = process.env.CHORUS_CHARACTER_CARD_PATH;

let activeCard: StyleCard = {
  format: "legacy_yaml",
  sourceFormat: "yaml",
  card: DEFAULT_CHARACTER_CARD,
};

async function loadInitialCard(): Promise<void> {
  if (configuredCardPath !== undefined && configuredCardPath.trim().length > 0) {
    try {
      activeCard = await loadStyleCardFromFile(configuredCardPath);
      return;
    } catch (error: unknown) {
      process.stderr.write(
        `[style-pipeline] failed to load character card at "${configuredCardPath}", falling back to default.v2.json: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
    }
  }
  try {
    activeCard = await loadDefaultStyleCard();
  } catch (error: unknown) {
    process.stderr.write(
      `[style-pipeline] failed to load default.v2.json, using in-memory fallback card: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
  }
}

await loadInitialCard();

/** 按文件路径 + mtime 轻量缓存可选请求级卡片覆盖，兼顾热更新与低延迟预算。 */
const cachedOverrides = new Map<string, { readonly mtimeMs: number; readonly card: StyleCard }>();

async function resolveCardForRequest(params: DecoratePromptParams): Promise<StyleCard> {
  const rawOverride = params.metadata?.["cardPath"];
  if (typeof rawOverride !== "string" || rawOverride.trim().length === 0) {
    return activeCard;
  }
  const overridePath = rawOverride.trim();
  try {
    const info = await stat(overridePath);
    const cached = cachedOverrides.get(overridePath);
    if (cached !== undefined && cached.mtimeMs === info.mtimeMs) {
      return cached.card;
    }
    const loaded = await loadStyleCardFromFile(overridePath);
    if (cachedOverrides.size > 16) cachedOverrides.clear();
    cachedOverrides.set(overridePath, { mtimeMs: info.mtimeMs, card: loaded });
    return loaded;
  } catch (error: unknown) {
    process.stderr.write(
      `[style-pipeline] failed to load override card "${overridePath}", using active card: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
    return activeCard;
  }
}

const manifest: ExtensionManifest = {
  extensionId: "style-pipeline",
  buildRef,
  hooks: ["hook.decorate_prompt"],
  limits: {
    maxRssBytes: 128 * 1024 * 1024,
    defaultTimeoutMs: 300,
    maxConcurrency: 32,
  },
};

const server = startExtensionIpcServer({
  manifest,
  handlers: {
    "hook.decorate_prompt": async (rawParams) => {
      const params = rawParams as DecoratePromptParams;
      const card = await resolveCardForRequest(params);
      return decoratePrompt(params, { card });
    },
  },
});

const shutdown = (): void => {
  server.stop();
  process.exit(0);
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
process.stdin.once("end", shutdown);
