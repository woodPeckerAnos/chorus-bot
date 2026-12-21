import {
  DecoratePromptParamsSchema,
  type ChannelCapabilities,
  type DecoratePromptParams,
  type DecoratePromptResult,
} from "@chorus-bot/contracts";
import { ANTI_AI_FEW_SHOTS, ANTI_AI_STYLE_DIRECTIVES } from "./anti-ai-style.js";
import { DEFAULT_CHARACTER_CARD, type CharacterCard } from "./character-card.js";

export interface DecoratePromptOptions {
  readonly card?: CharacterCard;
}

/**
 * 严格根据声明式 ChannelCapabilities 动态生成格式提示（绝不判断具体平台名）。
 * 这样同一份管线即可无缝适配全能力 Web 端与极简纯文本 IM 端。
 */
export function buildCapabilityFormatHints(capabilities: ChannelCapabilities): readonly string[] {
  const hints: string[] = [];

  if (capabilities.markdown === "plain_text") {
    hints.push(
      "目标端仅支持纯文本：禁止使用 Markdown 表格、多级标题或复杂嵌套列表，优先用自然段落和简短条目表达。",
    );
  } else if (capabilities.markdown === "subset") {
    hints.push("目标端仅支持精简格式：可使用粗体、行内代码和简单列表，避免宽表格与深层标题嵌套。");
  } else {
    hints.push("目标端支持完整 Markdown：仅在确实提升可读性时使用代码块或清晰条目，勿过度排版。");
  }

  if (capabilities.maxMessageChars <= 600) {
    hints.push(
      `单条消息长度上限较紧（${capabilities.maxMessageChars} 字）：务必精炼，先给结论再补关键细节。`,
    );
  } else {
    hints.push(`单条消息长度上限为 ${capabilities.maxMessageChars} 字，按自然语流控制篇幅。`);
  }

  if (capabilities.thinkingChannel === "drop") {
    hints.push("目标端不展示思考过程：直接输出最终口语答复，勿暴露内部推理步骤。");
  }

  if (capabilities.interactionUI === "numbered_text") {
    hints.push("如需向用户确认选项，保持选项简短清晰，便于终端转为编号回复交互。");
  }

  return hints;
}

/**
 * `hook.decorate_prompt` 核心实现：
 * 串联外置角色卡 + 结构化“去 AI 味”禁令 + Few-Shot 样本 + 能力矩阵格式提示。
 */
export function decoratePrompt(
  rawParams: DecoratePromptParams,
  options: DecoratePromptOptions = {},
): DecoratePromptResult {
  const params = DecoratePromptParamsSchema.parse(rawParams);
  const card = options.card ?? DEFAULT_CHARACTER_CARD;
  const capabilityHints = buildCapabilityFormatHints(params.capabilities);
  const styleDirectives = [...ANTI_AI_STYLE_DIRECTIVES, ...card.taboos, ...capabilityHints];

  const fewShotSection = ANTI_AI_FEW_SHOTS.map(
    (sample, index) => `示例 ${index + 1}\n用户：${sample.user}\n回复：${sample.assistant}`,
  ).join("\n\n");

  const sections = [
    params.baseSystemPrompt.trim(),
    `# 角色设定（${card.name}）\n- 语感：${card.voice}\n- 节奏：${card.cadence}\n${card.traits
      .map((trait) => `- 特质：${trait}`)
      .join("\n")}`,
    `# 表达禁令与节奏（去 AI 味）\n${ANTI_AI_STYLE_DIRECTIVES.map((rule) => `- ${rule}`).join("\n")}\n${card.taboos
      .map((taboo) => `- ${taboo}`)
      .join("\n")}`,
    `# 终端能力适配提示\n${capabilityHints.map((hint) => `- ${hint}`).join("\n")}`,
    `# 风格对照示例\n${fewShotSection}`,
  ].filter((section) => section.length > 0);

  return {
    systemPrompt: sections.join("\n\n"),
    styleDirectives,
    fewShots: [...ANTI_AI_FEW_SHOTS],
  };
}
