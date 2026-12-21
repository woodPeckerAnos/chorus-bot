import {
  startExtensionIpcServer,
  type DecoratePromptParams,
  type ExtensionManifest,
} from "@chorus-bot/contracts";
import {
  DEFAULT_CHARACTER_CARD,
  loadCharacterCardFromFile,
  type CharacterCard,
} from "./character-card.js";
import { decoratePrompt } from "./decorate.js";

const buildRef = process.env.CHORUS_EXT_BUILD_REF ?? "style-pipeline@1.0.0";
const cardPath = process.env.CHORUS_CHARACTER_CARD_PATH;

let activeCard: CharacterCard = DEFAULT_CHARACTER_CARD;
if (cardPath !== undefined && cardPath.trim().length > 0) {
  try {
    activeCard = await loadCharacterCardFromFile(cardPath);
  } catch (error: unknown) {
    process.stderr.write(
      `[style-pipeline] failed to load character card at "${cardPath}", using default: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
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
    "hook.decorate_prompt": (params) =>
      decoratePrompt(params as DecoratePromptParams, { card: activeCard }),
  },
});

const shutdown = (): void => {
  server.stop();
  process.exit(0);
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
process.stdin.once("end", shutdown);
