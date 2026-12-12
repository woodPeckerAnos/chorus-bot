import { FakeLlmClient, type FakeLlmClientOptions } from "@chorus-bot/llm";
import type { WebLlm } from "../../../apps/bot-web-server/src/app.js";

/**
 * 组合根可注入的 LLM 测试替身。
 *
 * 真实路由在启动时 fail-fast 校验 models.yaml；E2E 不应依赖真实密钥，因此
 * 直接注入 FakeLlmClient，并补齐 WebLlm 的 status/reload/dispose 三个成员。
 */
export function testLlm(options: FakeLlmClientOptions = {}): WebLlm {
  const fake = new FakeLlmClient(options);
  return Object.assign(fake, {
    status: () => ({
      profiles: [],
      source: "e2e-fake",
      loadedAt: new Date().toISOString(),
      reloadError: null,
      watching: false,
    }),
    reload: async () => ({ ok: true as const, changed: false, profiles: [] }),
    dispose: () => undefined,
  });
}
