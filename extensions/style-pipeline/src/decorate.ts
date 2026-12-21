import {
  DecoratePromptParamsSchema,
  type ChannelCapabilities,
  type DecoratePromptParams,
  type DecoratePromptResult,
  type PromptFewShot,
} from "@chorus-bot/contracts";
import { ANTI_AI_FEW_SHOTS, ANTI_AI_STYLE_DIRECTIVES } from "./anti-ai-style.js";
import {
  DEFAULT_CHARACTER_CARD,
  legacyCardToSillyTavernV2,
  type CharacterCard,
  type StyleCard,
} from "./character-card.js";
import {
  compileSillyTavernCard,
  isSillyTavernCardObject,
  type SillyTavernCard,
} from "./sillytavern-card.js";

export interface DecoratePromptOptions {
  /** 支持旧版 CharacterCard、原生 SillyTavernCard 或统一 StyleCard。 */
  readonly card?: CharacterCard | SillyTavernCard | StyleCard;
  /** 覆盖对话扫描上下文（未传入时自动从 `params.metadata.recentMessages` 读取）。 */
  readonly recentMessages?: readonly string[];
  /** 覆盖 `{{user}}` 名称（未传入时自动从 `params.metadata.userName` 读取）。 */
  readonly userName?: string;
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

function isStyleCard(input: CharacterCard | SillyTavernCard | StyleCard): input is StyleCard {
  return (
    "format" in input &&
    (input.format === "sillytavern" || input.format === "legacy_yaml") &&
    "card" in input
  );
}

function resolveCardInput(input: DecoratePromptOptions["card"]): {
  readonly stCard: SillyTavernCard;
  readonly legacyTaboos: readonly string[];
} {
  if (input === undefined) {
    return {
      stCard: legacyCardToSillyTavernV2(DEFAULT_CHARACTER_CARD),
      legacyTaboos: DEFAULT_CHARACTER_CARD.taboos,
    };
  }
  if (isSillyTavernCardObject(input)) {
    return { stCard: input as SillyTavernCard, legacyTaboos: [] };
  }
  if (isStyleCard(input)) {
    if (input.format === "sillytavern") {
      const extTaboos = input.card.data.extensions["chorus_legacy_taboos"];
      const legacyTaboos = Array.isArray(extTaboos)
        ? extTaboos.filter(
            (item): item is string => typeof item === "string" && item.trim().length > 0,
          )
        : [];
      return { stCard: input.card, legacyTaboos };
    }
    return {
      stCard: legacyCardToSillyTavernV2(input.card),
      legacyTaboos: input.card.taboos,
    };
  }
  const legacy = input as CharacterCard;
  return {
    stCard: legacyCardToSillyTavernV2(legacy),
    legacyTaboos: legacy.taboos,
  };
}

function readMetadataStrings(
  metadata: Readonly<Record<string, unknown>> | undefined,
  key: string,
): readonly string[] {
  const value = metadata?.[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function mergeFewShots(
  cardFewShots: readonly PromptFewShot[],
  antiAiFewShots: readonly PromptFewShot[],
): readonly PromptFewShot[] {
  const seen = new Set<string>();
  const merged: PromptFewShot[] = [];
  for (const sample of [...cardFewShots, ...antiAiFewShots]) {
    const key = `${sample.user}\u0000${sample.assistant}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(sample);
  }
  return merged;
}

/**
 * `hook.decorate_prompt` 核心实现（前缀缓存友好分层正交叠层）：
 *
 * 稳态 System Prompt 头部（`systemPrompt`，角色卡与能力不变时多轮间严格字节级不变）：
 * 1. Ring 0 基础提示词（`baseSystemPrompt`）；
 * 2. 仅静态常驻世界书 `constant: true`（`before_char`）；
 * 3. SillyTavern V2/V3 角色卡本体（`system_prompt` / `description` / `personality` / `scenario`）；
 * 4. 仅静态常驻世界书 `constant: true`（`after_char`）；
 * 5. 正交叠层一：`anti-ai-style.ts` 结构禁令与反套话规范（任意社区卡片自动获得去 AI 味）；
 * 6. 正交叠层二：`ChannelCapabilities` 声明式平台格式约束；
 * 7. 正交叠层三：`<START>` 角色卡对话锚点 + 反套话 Few-Shot 样本。
 *
 * 易变尾部独立输出（绝不进入 System Prompt 头部，保护上游 KV Prefix Cache 命中率）：
 * 8. `dynamicLorebookBlocks`：所有关键词/双键/正则动态命中的世界书条目（`constant: false`，
 *    即便卡片原声明了 `position: "before_char"` 也严格走尾部动态注入）；
 * 9. `postHistoryInstructions`：高权重尾部风格收束指令，紧贴对话历史底部注入。
 */
export function decoratePrompt(
  rawParams: DecoratePromptParams,
  options: DecoratePromptOptions = {},
): DecoratePromptResult {
  const params = DecoratePromptParamsSchema.parse(rawParams);
  const { stCard, legacyTaboos } = resolveCardInput(options.card);

  const recentMessages =
    options.recentMessages ?? readMetadataStrings(params.metadata, "recentMessages");
  const userName =
    options.userName ??
    (typeof params.metadata?.["userName"] === "string" &&
    params.metadata["userName"].trim().length > 0
      ? params.metadata["userName"].trim()
      : "User");

  const compiled = compileSillyTavernCard(stCard, { recentMessages, userName });
  const capabilityHints = buildCapabilityFormatHints(params.capabilities);
  const styleDirectives = [...ANTI_AI_STYLE_DIRECTIVES, ...legacyTaboos, ...capabilityHints];
  const combinedFewShots = mergeFewShots(compiled.fewShots, ANTI_AI_FEW_SHOTS);

  const sections: string[] = [];

  const base = params.baseSystemPrompt.trim();
  if (base.length > 0) {
    sections.push(base);
  }

  // Layer 2: 仅静态常驻世界书（before_char, constant=true），保护 KV Prefix Cache
  if (compiled.lorebook.staticBeforeChar.length > 0) {
    sections.push(
      `# 背景设定（世界书 · 常驻前置）\n${compiled.lorebook.staticBeforeChar
        .map((entry) => `- ${entry.content}`)
        .join("\n")}`,
    );
  }

  // Layer 3: Character Card persona core
  const personaLines: string[] = [];
  if (compiled.systemPrompt.length > 0) {
    personaLines.push(compiled.systemPrompt);
  }
  if (compiled.description.length > 0) {
    personaLines.push(`- 设定：${compiled.description}`);
  }
  if (compiled.personality.length > 0) {
    personaLines.push(`- 性格：${compiled.personality}`);
  }
  if (compiled.scenario.length > 0) {
    personaLines.push(`- 场景：${compiled.scenario}`);
  }
  if (personaLines.length > 0) {
    sections.push(`# 角色设定（${compiled.displayName}）\n${personaLines.join("\n")}`);
  }

  // Layer 4: 仅静态常驻世界书（after_char, constant=true），动态命中条目严格不进头部
  if (compiled.lorebook.staticAfterChar.length > 0) {
    sections.push(
      `# 背景设定（世界书 · 常驻后置）\n${compiled.lorebook.staticAfterChar
        .map((entry) => `- ${entry.content}`)
        .join("\n")}`,
    );
  }

  // Layer 5: Orthogonal Anti-AI style directives
  const directiveLines = [...ANTI_AI_STYLE_DIRECTIVES, ...legacyTaboos].map((rule) => `- ${rule}`);
  sections.push(`# 表达禁令与节奏（去 AI 味）\n${directiveLines.join("\n")}`);

  // Layer 6: Orthogonal ChannelCapabilities format constraints
  sections.push(`# 终端能力适配提示\n${capabilityHints.map((hint) => `- ${hint}`).join("\n")}`);

  // Layer 7: Dialogue anchors (<START> blocks + Anti-AI few-shots)
  const exampleSections: string[] = [];
  if (compiled.exampleBlocks.length > 0) {
    const renderedBlocks = compiled.exampleBlocks.map((block, index) => {
      const turns = block.messages.map((msg) => `${msg.speaker}：${msg.content}`).join("\n");
      return `角色样本 ${index + 1}\n${turns}`;
    });
    exampleSections.push(renderedBlocks.join("\n\n"));
  }
  const antiAiSection = ANTI_AI_FEW_SHOTS.map(
    (sample, index) => `去 AI 味对照 ${index + 1}\n用户：${sample.user}\n回复：${sample.assistant}`,
  ).join("\n\n");
  exampleSections.push(antiAiSection);
  sections.push(`# 风格对照示例\n${exampleSections.join("\n\n")}`);

  const matchedLorebookEntries = compiled.lorebook.matchedEntries.map((entry) => entry.name);
  const dynamicLorebookBlocks = compiled.lorebook.dynamicEntries.map((entry) => entry.content);

  return {
    systemPrompt: sections.join("\n\n"),
    styleDirectives,
    fewShots: [...combinedFewShots],
    ...(dynamicLorebookBlocks.length > 0 ? { dynamicLorebookBlocks } : {}),
    ...(compiled.postHistoryInstructions.length > 0
      ? { postHistoryInstructions: compiled.postHistoryInstructions }
      : {}),
    cardName: compiled.displayName,
    ...(matchedLorebookEntries.length > 0 ? { matchedLorebookEntries } : {}),
  };
}
