import {
  startExtensionIpcServer,
  type ExtensionManifest,
  type RenderEgressParams,
} from "@chorus-bot/contracts";
import { renderEgress } from "./renderer.js";

const buildRef = process.env.CHORUS_EXT_BUILD_REF ?? "platform-render@1.0.0";

const manifest: ExtensionManifest = {
  extensionId: "platform-render",
  buildRef,
  hooks: ["hook.render_egress"],
  limits: {
    maxRssBytes: 128 * 1024 * 1024,
    defaultTimeoutMs: 500,
    maxConcurrency: 32,
  },
};

const server = startExtensionIpcServer({
  manifest,
  handlers: {
    "hook.render_egress": (params) => renderEgress(params as RenderEgressParams),
  },
});

const shutdown = (): void => {
  server.stop();
  process.exit(0);
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
process.stdin.once("end", shutdown);
