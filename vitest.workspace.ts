import { defineWorkspace } from "vitest/config";

export default defineWorkspace([
  {
    extends: "./vitest.shared.ts",
    test: {
      name: "unit",
      include: [
        "packages/*/src/__tests__/**/*.test.ts",
        "plugins/*/src/__tests__/**/*.test.ts",
        "extensions/*/src/__tests__/**/*.test.ts",
        "apps/bot-web-server/src/__tests__/**/*.test.ts",
        "apps/bot-web/src/__tests__/**/*.test.ts",
      ],
    },
  },
  {
    extends: "./vitest.shared.ts",
    test: {
      name: "e2e",
      include: ["tests/e2e/**/*.test.ts"],
      testTimeout: 10_000,
    },
  },
  {
    extends: "./vitest.shared.ts",
    test: {
      name: "benchmark",
      include: ["tests/benchmark/**/*.test.ts"],
      testTimeout: 15_000,
    },
  },
]);
