import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL(".", import.meta.url));
const source = (packageName: string): string => `${root}packages/${packageName}/src/index.ts`;

export default defineConfig({
  resolve: {
    // 测试直接运行于源码，避免“先 build 才能 test”在干净 CI 中形成循环依赖；
    // 包构建仍通过 package exports 验证真实的 dist 产物。
    alias: [
      { find: /^@chorus-bot\/contracts$/, replacement: source("contracts") },
      { find: /^@chorus-bot\/llm$/, replacement: source("llm") },
      { find: /^@chorus-bot\/store$/, replacement: source("store") },
      {
        find: /^@chorus-bot\/capabilities\/testing$/,
        replacement: `${root}packages/capabilities/src/testing.ts`,
      },
      { find: /^@chorus-bot\/capabilities$/, replacement: source("capabilities") },
      { find: /^@chorus-bot\/kernel$/, replacement: source("kernel") },
      {
        find: /^@chorus-bot\/speech\/testing$/,
        replacement: `${root}packages/speech/src/testing.ts`,
      },
      { find: /^@chorus-bot\/speech$/, replacement: source("speech") },
      {
        find: /^@chorus-bot\/plugin-memory$/,
        replacement: `${root}plugins/sidecar-memory/src/index.ts`,
      },
      {
        find: /^@chorus-bot\/plugin-emotion$/,
        replacement: `${root}plugins/sidecar-emotion/src/index.ts`,
      },
      {
        find: /^@chorus-bot\/plugin-trigger$/,
        replacement: `${root}plugins/trigger-scheduler/src/index.ts`,
      },
      {
        find: /^@chorus-bot\/ext-ingress-ux$/,
        replacement: `${root}extensions/ingress-ux/src/index.ts`,
      },
      {
        find: /^@chorus-bot\/ext-style-pipeline$/,
        replacement: `${root}extensions/style-pipeline/src/index.ts`,
      },
      {
        find: /^@chorus-bot\/ext-platform-render$/,
        replacement: `${root}extensions/platform-render/src/index.ts`,
      },
    ],
  },
  test: {
    environment: "node",
    globals: false,
    clearMocks: true,
    restoreMocks: true,
    reporters: ["default"],
  },
});
