/**
 * WebBot E2E 可注入 LLM 测试替身（适配 FreehandExecutiveLoop + DecoupledSpeechQueue）。
 */
import { FakeLlmClient, type FakeLlmClientOptions } from "@chorus-bot/llm";
import type { WebLlm } from "../../../apps/bot-web-server/src/app.js";

export function testLlm(options: FakeLlmClientOptions = {}): WebLlm {
  const fake = new FakeLlmClient({
    ...options,
    ...(options.onStreamCompletion === undefined && options.streamCompletion === undefined
      ? {
          onStreamCompletion: () => ({
            toolCalls: [
              {
                id: `exec_${Date.now()}`,
                name: "bash",
                arguments: { command: `chorus speak --intent "自然回复用户" --facts "已收到" --yield` },
              },
            ],
          }),
        }
      : {}),
  });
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
