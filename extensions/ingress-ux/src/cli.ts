import {
  startExtensionIpcServer,
  type ExtensionManifest,
  type PreprocessInputParams,
} from "@chorus-bot/contracts";
import { preprocessInputEnvelope } from "./preprocess.js";

const buildRef = process.env.CHORUS_EXT_BUILD_REF ?? "ingress-ux@1.0.0";

const manifest: ExtensionManifest = {
  extensionId: "ingress-ux",
  buildRef,
  hooks: ["hook.preprocess_input"],
  limits: {
    maxRssBytes: 128 * 1024 * 1024,
    defaultTimeoutMs: 3_000,
    maxConcurrency: 16,
  },
};

const server = startExtensionIpcServer({
  manifest,
  handlers: {
    "hook.preprocess_input": async (params) =>
      preprocessInputEnvelope(params as PreprocessInputParams),
  },
});

const shutdown = (): void => {
  server.stop();
  process.exit(0);
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
process.stdin.once("end", shutdown);
