import { fileURLToPath } from "node:url";
import type { ChannelCapabilities } from "@chorus-bot/contracts";
import { describe, expect, it } from "vitest";
import { decoratePrompt, loadCharacterCardFromFile } from "../index.js";

describe("extensions/style-pipeline", () => {
  it("加载外置 YAML 角色卡并按 ChannelCapabilities 动态注入去 AI 味规范与 Few-Shot", async () => {
    const cardPath = fileURLToPath(new URL("../../cards/default.yaml", import.meta.url));
    const card = await loadCharacterCardFromFile(cardPath);
    expect(card.name).toBe("Chorus");
    expect(card.traits.length).toBeGreaterThanOrEqual(3);

    const plainImCapabilities: ChannelCapabilities = {
      streamingEdit: "none",
      markdown: "plain_text",
      thinkingChannel: "drop",
      interactionUI: "numbered_text",
      maxMessageChars: 400,
      mediaInbound: ["image", "audio"],
    };

    const result = decoratePrompt(
      {
        sessionId: "s1",
        turnId: "t1",
        baseSystemPrompt: "基础核心提示词。",
        capabilities: plainImCapabilities,
      },
      { card },
    );

    expect(result.systemPrompt).toContain("基础核心提示词。");
    expect(result.systemPrompt).toContain("禁止总-分-总八股结构");
    expect(result.systemPrompt).toContain("目标端仅支持纯文本");
    expect(result.systemPrompt).toContain("400 字");
    expect(result.fewShots?.length).toBeGreaterThanOrEqual(3);
  });
});
