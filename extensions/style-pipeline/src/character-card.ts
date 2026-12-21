import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  extractSillyTavernCardFromPng,
  isSillyTavernCardObject,
  parseSillyTavernCardJson,
  type SillyTavernCard,
} from "./sillytavern-card.js";

/** 旧版轻量 YAML 角色卡结构（向后兼容 `cards/default.yaml` 与既有调用方）。 */
export interface CharacterCard {
  readonly name: string;
  readonly voice: string;
  readonly cadence: string;
  readonly traits: readonly string[];
  readonly taboos: readonly string[];
}

/** 统一风格角色卡：既支持标准 SillyTavern V2/V3 卡，也兼容旧版 YAML 卡。 */
export type StyleCard =
  | {
      readonly format: "sillytavern";
      readonly sourceFormat: "json" | "png" | "yaml";
      readonly chunkKeyword?: "ccv3" | "chara";
      readonly card: SillyTavernCard;
    }
  | {
      readonly format: "legacy_yaml";
      readonly sourceFormat: "yaml" | "json";
      readonly card: CharacterCard;
    };

/** 供管理接口（如 GET /api/extensions/cards）返回的只读角色卡元数据摘要。 */
export interface CharacterCardMetadata {
  readonly name: string;
  readonly spec: "chara_card_v2" | "chara_card_v3" | "legacy_yaml";
  readonly specVersion: string;
  readonly sourceFormat: "json" | "png" | "yaml";
  readonly description: string;
  readonly tags: readonly string[];
  readonly creator: string;
  readonly hasLorebook: boolean;
  readonly lorebookEntryCount: number;
  readonly hasPostHistoryInstructions: boolean;
}

export const DEFAULT_V2_CARD_PATH = fileURLToPath(
  new URL("../cards/default.v2.json", import.meta.url),
);

export const DEFAULT_LEGACY_YAML_CARD_PATH = fileURLToPath(
  new URL("../cards/default.yaml", import.meta.url),
);

export const DEFAULT_CHARACTER_CARD: CharacterCard = {
  name: "Chorus",
  voice: "清爽、敏锐、像熟人一样直给重点，不端架子、不堆砌敬语",
  cadence: "优先用中短句，单段不超过 3 句，关键结论先落桌",
  traits: [
    "说话有分寸感，不居高临下也不讨好奉承",
    "不确定就直接说明边界，绝不硬编",
    "聊日常带一点轻盈幽默，聊技术直击根因",
  ],
  taboos: [
    "禁止总分总八股文（如“首先/其次/综上所述/总的来说”）",
    "禁止刻意反问收尾（如“你觉得呢？”“需要我进一步帮你……吗？”）",
    "禁止空泛共情套话（如“我非常理解你的感受”）",
  ],
};

/** 将旧版 YAML 角色卡无损升级为 SillyTavern V2 兼容视图，便于统一走正交叠层管线。 */
export function legacyCardToSillyTavernV2(legacy: CharacterCard): SillyTavernCard {
  const description = [
    `语感：${legacy.voice}`,
    `节奏：${legacy.cadence}`,
    ...legacy.traits.map((trait) => `特质：${trait}`),
  ].join("\n");

  return {
    spec: "chara_card_v2",
    spec_version: "2.0",
    data: {
      name: legacy.name,
      description,
      personality: legacy.traits.join("；"),
      scenario: "",
      first_mes: "",
      mes_example: "",
      creator_notes: "Converted from legacy YAML character card",
      system_prompt: "",
      post_history_instructions: "",
      alternate_greetings: [],
      tags: ["legacy-yaml"],
      creator: "chorus-bot",
      character_version: "1.0.0",
      extensions: {
        chorus_legacy_taboos: [...legacy.taboos],
      },
    },
  };
}

/** 使用成熟社区 `yaml` 库解析角色卡 YAML 文本（替代旧手写逐行解析器）。 */
export function parseYamlCard(raw: string): unknown {
  return parseYaml(raw);
}

function normalizeStringArray(value: unknown, fallback: readonly string[]): readonly string[] {
  if (!Array.isArray(value)) return fallback;
  const items = value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return items.length > 0 ? items : fallback;
}

export function normalizeCharacterCard(raw: unknown): CharacterCard {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return DEFAULT_CHARACTER_CARD;
  }
  const obj = raw as Record<string, unknown>;
  return {
    name:
      typeof obj.name === "string" && obj.name.trim().length > 0
        ? obj.name.trim()
        : DEFAULT_CHARACTER_CARD.name,
    voice:
      typeof obj.voice === "string" && obj.voice.trim().length > 0
        ? obj.voice.trim()
        : DEFAULT_CHARACTER_CARD.voice,
    cadence:
      typeof obj.cadence === "string" && obj.cadence.trim().length > 0
        ? obj.cadence.trim()
        : DEFAULT_CHARACTER_CARD.cadence,
    traits: normalizeStringArray(obj.traits, DEFAULT_CHARACTER_CARD.traits),
    taboos: normalizeStringArray(obj.taboos, DEFAULT_CHARACTER_CARD.taboos),
  };
}

/**
 * 从二进制缓冲区与文件名（扩展名）解析统一风格角色卡：
 * - `.png`：提取 `ccv3` / `chara` 块并经 Zod 校验为 SillyTavern V2/V3；
 * - `.json`：优先按 SillyTavern V2/V3 校验；若无 `spec` 头且具备旧版字段则兼容为 legacy；
 * - `.yaml` / `.yml`：通过 `yaml` 库解析，同时支持 YAML 写法的 V2/V3 与旧版轻量卡。
 */
export function parseStyleCardBuffer(bytes: Uint8Array | Buffer, filename: string): StyleCard {
  const ext = path.extname(filename).toLowerCase();

  if (ext === ".png") {
    const extracted = extractSillyTavernCardFromPng(bytes);
    return {
      format: "sillytavern",
      sourceFormat: "png",
      chunkKeyword: extracted.chunkKeyword,
      card: extracted.card,
    };
  }

  const rawText = Buffer.from(bytes).toString("utf8");
  if (ext === ".json") {
    const parsed: unknown = JSON.parse(rawText);
    if (isSillyTavernCardObject(parsed)) {
      return {
        format: "sillytavern",
        sourceFormat: "json",
        card: parseSillyTavernCardJson(parsed),
      };
    }
    // 对未知 JSON 若包含 `data.name` 但缺少合法 `spec`，直接按 V2/V3 Zod 报错拒绝伪造结构。
    if (typeof parsed === "object" && parsed !== null && "spec" in parsed) {
      return {
        format: "sillytavern",
        sourceFormat: "json",
        card: parseSillyTavernCardJson(parsed),
      };
    }
    return {
      format: "legacy_yaml",
      sourceFormat: "json",
      card: normalizeCharacterCard(parsed),
    };
  }

  if (ext === ".yaml" || ext === ".yml") {
    const parsed = parseYamlCard(rawText);
    if (isSillyTavernCardObject(parsed)) {
      return {
        format: "sillytavern",
        sourceFormat: "yaml",
        card: parseSillyTavernCardJson(parsed),
      };
    }
    return {
      format: "legacy_yaml",
      sourceFormat: "yaml",
      card: normalizeCharacterCard(parsed),
    };
  }

  throw new Error(`不支持的角色卡文件类型 "${ext || "(无扩展名)"}", 仅支持 .json / .png / .yaml`);
}

/** 从文件路径加载统一风格角色卡（`.json` / `.png` / `.yaml`）。 */
export async function loadStyleCardFromFile(filePath: string): Promise<StyleCard> {
  const bytes = await readFile(filePath);
  return parseStyleCardBuffer(bytes, filePath);
}

/** 加载内置默认标准 SillyTavern V2 样本卡（`cards/default.v2.json`）。 */
export async function loadDefaultStyleCard(): Promise<StyleCard> {
  return loadStyleCardFromFile(DEFAULT_V2_CARD_PATH);
}

/** 提取角色卡只读元数据，供管理列表与前端切换选择器展示。 */
export function describeStyleCard(styleCard: StyleCard): CharacterCardMetadata {
  if (styleCard.format === "sillytavern") {
    const { card } = styleCard;
    const entries = card.data.character_book?.entries ?? [];
    return {
      name: card.data.name.trim(),
      spec: card.spec,
      specVersion: card.spec_version,
      sourceFormat: styleCard.sourceFormat,
      description: card.data.description.trim(),
      tags: [...card.data.tags],
      creator: card.data.creator.trim(),
      hasLorebook: entries.length > 0,
      lorebookEntryCount: entries.length,
      hasPostHistoryInstructions: card.data.post_history_instructions.trim().length > 0,
    };
  }

  return {
    name: styleCard.card.name,
    spec: "legacy_yaml",
    specVersion: "1.0",
    sourceFormat: styleCard.sourceFormat,
    description: `${styleCard.card.voice}（${styleCard.card.cadence}）`,
    tags: ["legacy-yaml"],
    creator: "chorus-bot",
    hasLorebook: false,
    lorebookEntryCount: 0,
    hasPostHistoryInstructions: false,
  };
}

/**
 * 向后兼容的旧版卡片读取入口（用于既有 YAML 卡片加载单测）。
 * 使用成熟 `yaml` 库解析 `.yaml`/`.yml`，遇到 SillyTavern 卡片时投影为简洁 `CharacterCard`。
 */
export async function loadCharacterCardFromFile(filePath: string): Promise<CharacterCard> {
  const loaded = await loadStyleCardFromFile(filePath);
  if (loaded.format === "legacy_yaml") {
    return loaded.card;
  }
  const data = loaded.card.data;
  const legacyTaboos = Array.isArray(data.extensions["chorus_legacy_taboos"])
    ? normalizeStringArray(data.extensions["chorus_legacy_taboos"], DEFAULT_CHARACTER_CARD.taboos)
    : DEFAULT_CHARACTER_CARD.taboos;
  return {
    name: data.name.trim() || DEFAULT_CHARACTER_CARD.name,
    voice: data.description.trim() || DEFAULT_CHARACTER_CARD.voice,
    cadence: data.personality.trim() || DEFAULT_CHARACTER_CARD.cadence,
    traits:
      data.tags.length > 0
        ? data.tags
        : data.personality.trim().length > 0
          ? [data.personality.trim()]
          : DEFAULT_CHARACTER_CARD.traits,
    taboos: legacyTaboos,
  };
}
