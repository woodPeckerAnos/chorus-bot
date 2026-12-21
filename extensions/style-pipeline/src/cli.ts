import {
  startExtensionIpcServer,
  type DecoratePromptParams,
  type ExtensionManifest,
} from "@chorus-bot/contracts";
import { CharacterCardStore } from "./card-store.js";
import { decoratePrompt } from "./decorate.js";

const buildRef = process.env.CHORUS_EXT_BUILD_REF ?? "style-pipeline@2.0.0";
const cardStore = new CharacterCardStore();
await cardStore.init();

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
      const card = await cardStore.resolveForDecorate(params.activeCardId);
      return decoratePrompt(params, { card });
    },
    "card.list": async (rawParams) => cardStore.listCards(rawParams),
    "card.activate": async (rawParams) => cardStore.activateCard(rawParams),
  },
});

const shutdown = (): void => {
  server.stop();
  process.exit(0);
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
process.stdin.once("end", shutdown);
