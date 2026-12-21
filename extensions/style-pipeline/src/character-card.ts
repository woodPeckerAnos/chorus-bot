import { readFile } from "node:fs/promises";
import path from "node:path";

export interface CharacterCard {
  readonly name: string;
  readonly voice: string;
  readonly cadence: string;
  readonly traits: readonly string[];
  readonly taboos: readonly string[];
}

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

/**
 * 零外部依赖的角色卡轻量 YAML 解析器。
 * 支持顶层 `key: value` 标量与 `- item` 列表语法，满足角色卡外置配置需求，
 * 避免 Ring 2/3 示例扩展引入非必要第三方依赖。
 */
export function parseSimpleYamlCard(raw: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  let currentListKey: string | undefined;

  for (const rawLine of raw.replace(/\r\n/gu, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;

    if (trimmed.startsWith("- ") && currentListKey !== undefined) {
      const value = unquote(trimmed.slice(2).trim());
      const list = result[currentListKey];
      if (Array.isArray(list)) {
        list.push(value);
      }
      continue;
    }

    const colonIndex = trimmed.indexOf(":");
    if (colonIndex <= 0) continue;
    const key = trimmed.slice(0, colonIndex).trim();
    const rest = trimmed.slice(colonIndex + 1).trim();
    if (rest.length === 0) {
      result[key] = [];
      currentListKey = key;
    } else {
      result[key] = unquote(rest);
      currentListKey = undefined;
    }
  }

  return result;
}

function unquote(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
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

/** 从 JSON 或 YAML 文件加载外置角色卡；解析失败时平滑回退到默认参考角色卡。 */
export async function loadCharacterCardFromFile(filePath: string): Promise<CharacterCard> {
  const raw = await readFile(filePath, "utf8");
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".json") {
    return normalizeCharacterCard(JSON.parse(raw) as unknown);
  }
  return normalizeCharacterCard(parseSimpleYamlCard(raw));
}
