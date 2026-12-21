import type { PromptFewShot } from "@chorus-bot/contracts";
import { z } from "zod";
export {
  extractSillyTavernCardFromPng,
  type ExtractedPngCardPayload,
} from "./sillytavern-png.js";

/**
 * SillyTavern Character Card V2 / V3 协议校验、PNG 块提取与动态世界书（Lorebook）引擎。
 *
 * 兼容要点：
 * 1. PNG 元数据块：优先读取 `ccv3`（Character Card V3），其次读取 `chara`（V2），
 *    同时支持 `tEXt` 与 `iTXt`（含未压缩与 zlib 压缩载荷）Base64 UTF-8 JSON；
 * 2. Zod 校验：严格区分 `chara_card_v2` / `chara_card_v3`，并对所有第三方 `extensions`
 *    使用 `.passthrough()` 完整保留自定义元数据不报错；
 * 3. 安全宏替换：仅替换 `{{char}}` 与 `{{user}}`，采用函数式替换回调免疫 `$&`/`$1` 注入；
 * 4. 动态世界书：支持 `scan_depth`、`token_budget` 与每条目的 `enabled`、`constant`、
 *    `selective`（主 keys + 副 secondary_keys 同命中）、`use_regex`、`case_sensitive`、
 *    `insertion_order`、`position`（`before_char` / `after_char`）。
 */

const PassthroughExtensionsSchema = z.object({}).passthrough();

const LorebookPositionSchema = z
  .enum(["before_char", "after_char"])
  .or(z.number().transform((value) => (value === 0 ? "before_char" : "after_char")));

export const SillyTavernLorebookEntrySchema = z
  .object({
    id: z.union([z.number(), z.string()]).optional(),
    keys: z.array(z.string()).default([]),
    secondary_keys: z.array(z.string()).optional().default([]),
    content: z.string().default(""),
    enabled: z.boolean().default(true),
    insertion_order: z.number().finite().default(100),
    case_sensitive: z.boolean().optional().default(false),
    name: z.string().optional(),
    priority: z.number().finite().optional(),
    comment: z.string().optional(),
    selective: z.boolean().optional().default(false),
    constant: z.boolean().optional().default(false),
    use_regex: z.boolean().optional().default(false),
    position: LorebookPositionSchema.optional().default("before_char"),
    extensions: PassthroughExtensionsSchema.optional().default({}),
  })
  .passthrough();

export type SillyTavernLorebookEntry = z.infer<typeof SillyTavernLorebookEntrySchema>;

/** 兼容部分社区导出器将 `entries` 写成按数字键索引的对象映射。 */
const NormalizedEntriesSchema = z.preprocess((raw) => {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "object" && raw !== null) {
    return Object.values(raw as Record<string, unknown>);
  }
  return [];
}, z.array(SillyTavernLorebookEntrySchema));

export const SillyTavernCharacterBookSchema = z
  .object({
    name: z.string().optional(),
    description: z.string().optional(),
    scan_depth: z.number().int().nonnegative().optional(),
    token_budget: z.number().int().positive().optional(),
    recursive_scanning: z.boolean().optional().default(false),
    extensions: PassthroughExtensionsSchema.optional().default({}),
    entries: NormalizedEntriesSchema.default([]),
  })
  .passthrough();

export type SillyTavernCharacterBook = z.infer<typeof SillyTavernCharacterBookSchema>;

const SillyTavernCardDataBaseSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().default(""),
    personality: z.string().default(""),
    scenario: z.string().default(""),
    first_mes: z.string().default(""),
    mes_example: z.string().default(""),
    creator_notes: z.string().optional().default(""),
    system_prompt: z.string().optional().default(""),
    post_history_instructions: z.string().optional().default(""),
    alternate_greetings: z.array(z.string()).optional().default([]),
    tags: z.array(z.string()).optional().default([]),
    creator: z.string().optional().default(""),
    character_version: z.string().optional().default(""),
    character_book: SillyTavernCharacterBookSchema.nullable().optional(),
    extensions: PassthroughExtensionsSchema.optional().default({}),
  })
  .passthrough();

const SillyTavernV3AssetSchema = z
  .object({
    type: z.string(),
    uri: z.string(),
    name: z.string(),
    ext: z.string(),
  })
  .passthrough();

const SillyTavernCardV3DataSchema = SillyTavernCardDataBaseSchema.extend({
  nickname: z.string().optional(),
  group_only_greetings: z.array(z.string()).optional().default([]),
  assets: z.array(SillyTavernV3AssetSchema).optional(),
  creation_date: z.number().finite().optional(),
  modification_date: z.number().finite().optional(),
}).passthrough();

export const SillyTavernCardV2Schema = z
  .object({
    spec: z.literal("chara_card_v2"),
    spec_version: z.string().min(1).default("2.0"),
    data: SillyTavernCardDataBaseSchema,
  })
  .passthrough();

export const SillyTavernCardV3Schema = z
  .object({
    spec: z.literal("chara_card_v3"),
    spec_version: z.string().min(1).default("3.0"),
    data: SillyTavernCardV3DataSchema,
  })
  .passthrough();

export const SillyTavernCardSchema = z.discriminatedUnion("spec", [
  SillyTavernCardV2Schema,
  SillyTavernCardV3Schema,
]);

export type SillyTavernCardV2 = z.infer<typeof SillyTavernCardV2Schema>;
export type SillyTavernCardV3 = z.infer<typeof SillyTavernCardV3Schema>;
export type SillyTavernCard = z.infer<typeof SillyTavernCardSchema>;

export interface MacroContext {
  readonly charName: string;
  readonly userName: string;
}

export interface ParsedDialogueMessage {
  readonly role: "user" | "assistant";
  readonly speaker: string;
  readonly content: string;
}

export interface ParsedExampleDialogueBlock {
  readonly messages: readonly ParsedDialogueMessage[];
}

export interface MatchedLorebookEntry {
  readonly id: string;
  readonly name: string;
  /** true = 静态常驻条目（可安全进入稳态 System Prompt 头部）；false = 动态触发条目（仅允许尾部动态注入，保护 KV Prefix Cache）。 */
  readonly constant: boolean;
  readonly position: "before_char" | "after_char";
  readonly insertionOrder: number;
  readonly content: string;
  readonly estimatedTokens: number;
}

export interface LorebookEvaluationResult {
  readonly beforeChar: readonly MatchedLorebookEntry[];
  readonly afterChar: readonly MatchedLorebookEntry[];
  /** 仅包含 constant=true 的前置常驻条目（安全入稳态头部）。 */
  readonly staticBeforeChar: readonly MatchedLorebookEntry[];
  /** 仅包含 constant=true 的后置常驻条目（安全入稳态头部）。 */
  readonly staticAfterChar: readonly MatchedLorebookEntry[];
  /** 所有 constant=false 动态命中条目（含声明为 before_char 者），按 insertion_order 升序，严禁进入 System Prompt 头部。 */
  readonly dynamicEntries: readonly MatchedLorebookEntry[];
  readonly matchedEntries: readonly MatchedLorebookEntry[];
  readonly totalTokens: number;
}

export interface CompiledSillyTavernCard {
  readonly spec: "chara_card_v2" | "chara_card_v3";
  readonly specVersion: string;
  readonly name: string;
  readonly displayName: string;
  readonly systemPrompt: string;
  readonly description: string;
  readonly personality: string;
  readonly scenario: string;
  readonly firstMessage: string;
  readonly alternateGreetings: readonly string[];
  readonly postHistoryInstructions: string;
  readonly exampleBlocks: readonly ParsedExampleDialogueBlock[];
  readonly fewShots: readonly PromptFewShot[];
  readonly lorebook: LorebookEvaluationResult;
}

const CHAR_MACRO_RE = /\{\{char\}\}/giu;
const USER_MACRO_RE = /\{\{user\}\}/giu;
const MAX_REGEX_PATTERN_LENGTH = 512;

/**
 * 安全宏替换：仅替换 `{{char}}` 与 `{{user}}`。
 * 使用回调返回字面量，避免名称中含 `$&` / `$1` 时被 JS String.replace 误解析。
 */
export function applySafeCardMacros(text: string, macros: MacroContext): string {
  if (text.length === 0) return text;
  return text
    .replace(CHAR_MACRO_RE, () => macros.charName)
    .replace(USER_MACRO_RE, () => macros.userName);
}

/** 校验并解析 SillyTavern V2 / V3 角色卡 JSON 对象。 */
export function parseSillyTavernCardJson(raw: unknown): SillyTavernCard {
  return SillyTavernCardSchema.parse(raw);
}

/** 判断未知对象是否声明了 SillyTavern V2/V3 规范头。 */
export function isSillyTavernCardObject(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const spec = (raw as Record<string, unknown>)["spec"];
  return spec === "chara_card_v2" || spec === "chara_card_v3";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * 将 SillyTavern `mes_example` 按 `<START>` 分块解析为结构化多轮对话与 `PromptFewShot` 样本对。
 *
 * 支持常见说话人前缀：`{{user}}:` / `<USER>:` / `User:` 与 `{{char}}:` / `<BOT>:` / `<CHAR>:` / `<角色名>:`，
 * 支持单轮内的多行续行，并统一执行安全宏替换。
 */
export function parseMesExamples(
  mesExample: string,
  macros: MacroContext,
): {
  readonly blocks: readonly ParsedExampleDialogueBlock[];
  readonly fewShots: readonly PromptFewShot[];
} {
  const normalized = mesExample.replace(/\r\n/gu, "\n").trim();
  if (normalized.length === 0) {
    return { blocks: [], fewShots: [] };
  }

  const rawBlocks = normalized
    .split(/^\s*<START>\s*$/gimu)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);

  const escapedChar = escapeRegExp(macros.charName);
  const escapedUser = escapeRegExp(macros.userName);
  const userPrefixRe = new RegExp(
    `^(?:\\{\\{user\\}\\}|<user>|user|用户|${escapedUser})\\s*[:：]\\s*(.*)$`,
    "iu",
  );
  const charPrefixRe = new RegExp(
    `^(?:\\{\\{char\\}\\}|<char>|<bot>|assistant|char|${escapedChar})\\s*[:：]\\s*(.*)$`,
    "iu",
  );

  const blocks: ParsedExampleDialogueBlock[] = [];
  const fewShots: PromptFewShot[] = [];

  for (const rawBlock of rawBlocks) {
    const messages: Array<{ role: "user" | "assistant"; speaker: string; content: string }> = [];
    for (const line of rawBlock.split("\n")) {
      const userMatch = userPrefixRe.exec(line);
      if (userMatch !== null) {
        messages.push({
          role: "user",
          speaker: macros.userName,
          content: applySafeCardMacros((userMatch[1] ?? "").trim(), macros),
        });
        continue;
      }
      const charMatch = charPrefixRe.exec(line);
      if (charMatch !== null) {
        messages.push({
          role: "assistant",
          speaker: macros.charName,
          content: applySafeCardMacros((charMatch[1] ?? "").trim(), macros),
        });
        continue;
      }
      const trimmedLine = line.trim();
      if (trimmedLine.length === 0) continue;
      const previous = messages.at(-1);
      if (previous !== undefined) {
        const appended = applySafeCardMacros(trimmedLine, macros);
        previous.content =
          previous.content.length > 0 ? `${previous.content}\n${appended}` : appended;
      }
    }

    const cleanedMessages = messages.filter((item) => item.content.length > 0);
    if (cleanedMessages.length === 0) continue;
    blocks.push({ messages: cleanedMessages });

    // 抽取连续的 (user -> assistant) 相邻对作为强效表达 Few-Shot 锚点。
    for (let i = 0; i < cleanedMessages.length - 1; i += 1) {
      const current = cleanedMessages[i];
      const next = cleanedMessages[i + 1];
      if (current?.role === "user" && next?.role === "assistant") {
        fewShots.push({ user: current.content, assistant: next.content });
        i += 1;
      }
    }
  }

  return { blocks, fewShots };
}

/**
 * 确定性轻量 Token 估算器（支持中英混排，零外部 Tokenizer 依赖）：
 * CJK 字符按 ~1.5 tokens/字计，其余字符按 ~0.3 tokens/字计，保证 `token_budget` 裁剪稳定可测。
 */
export function estimateLorebookTokens(text: string): number {
  if (text.trim().length === 0) return 0;
  let cjkCount = 0;
  let otherCount = 0;
  for (const ch of text) {
    if (/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/u.test(ch)) {
      cjkCount += 1;
    } else {
      otherCount += 1;
    }
  }
  return Math.max(1, Math.ceil(cjkCount * 1.5 + otherCount * 0.3));
}

/** 编译并安全执行单条世界书关键词（支持字面子串、`/pattern/flags` 与裸正则）。 */
function matchLorebookKey(
  haystack: string,
  rawKey: string,
  options: { readonly useRegex: boolean; readonly caseSensitive: boolean },
): boolean {
  const key = rawKey.trim();
  if (key.length === 0) return false;

  if (!options.useRegex) {
    if (options.caseSensitive) {
      return haystack.includes(key);
    }
    return haystack.toLowerCase().includes(key.toLowerCase());
  }

  if (key.length > MAX_REGEX_PATTERN_LENGTH) return false;

  let pattern = key;
  let flags = options.caseSensitive ? "u" : "iu";
  const slashMatch = /^\/(.+)\/([dgimsuvy]*)$/u.exec(key);
  if (slashMatch !== null) {
    pattern = slashMatch[1] ?? "";
    const parsedFlags = (slashMatch[2] ?? "").replace(/[gy]/gu, "");
    flags = parsedFlags.includes("u") ? parsedFlags : `${parsedFlags}u`;
    if (options.caseSensitive) {
      flags = flags.replace(/i/gu, "");
    }
  }

  try {
    const regex = new RegExp(pattern, flags);
    return regex.test(haystack);
  } catch {
    // 社区卡片中的非法正则必须安全忽略，绝不打断主提示词编译链路。
    return false;
  }
}

/**
 * 动态世界书（`character_book`）匹配与预算装配引擎：
 *
 * 评估规则（对齐 SillyTavern Lorebook 语义）：
 * 1. `enabled === false` 的条目永不注入（即便同时标记了 `constant: true`）；
 * 2. 扫描窗口：取 `recentMessages` 末尾 `scan_depth` 条消息拼成扫描语料；
 * 3. 命中判定：
 *    - `constant === true`：无条件命中；
 *    - 常规单键：主 `keys` 中任一非空关键词命中即触发；
 *    - `selective === true`：当 `secondary_keys` 含非空关键词时，要求主 `keys` 与副 `secondary_keys` 同时至少各命中一个；
 * 4. 预算与排序：
 *    - 若配置了 `token_budget`，按「常驻优先 -> priority 降序 -> insertion_order 升序」贪心装入预算；
 *    - 最终注入顺序统一按 `insertion_order` 升序排列，并按 `position` 分离为 `before_char` / `after_char`。
 */
export function evaluateCharacterBook(
  book: SillyTavernCharacterBook | null | undefined,
  recentMessages: readonly string[],
  macros: MacroContext,
): LorebookEvaluationResult {
  if (book === undefined || book === null || book.entries.length === 0) {
    return {
      beforeChar: [],
      afterChar: [],
      staticBeforeChar: [],
      staticAfterChar: [],
      dynamicEntries: [],
      matchedEntries: [],
      totalTokens: 0,
    };
  }

  const scanDepth = book.scan_depth;
  const scannedMessages =
    scanDepth === undefined
      ? recentMessages
      : scanDepth === 0
        ? []
        : recentMessages.slice(-scanDepth);
  const haystack = scannedMessages.join("\n");

  interface Candidate {
    readonly entry: MatchedLorebookEntry;
    readonly constant: boolean;
    readonly priority: number;
    readonly originalIndex: number;
  }

  const candidates: Candidate[] = [];
  for (let index = 0; index < book.entries.length; index += 1) {
    const entry = book.entries[index];
    if (entry === undefined || !entry.enabled) continue;

    const renderedContent = applySafeCardMacros(entry.content, macros).trim();
    if (renderedContent.length === 0) continue;

    const matchOptions = {
      useRegex: entry.use_regex,
      caseSensitive: entry.case_sensitive,
    };

    let matched = false;
    if (entry.constant) {
      matched = true;
    } else if (haystack.length > 0) {
      const primaryHit = entry.keys.some((key) => matchLorebookKey(haystack, key, matchOptions));
      if (primaryHit) {
        const nonEmptySecondary = entry.secondary_keys.filter((key) => key.trim().length > 0);
        if (entry.selective && nonEmptySecondary.length > 0) {
          matched = nonEmptySecondary.some((key) => matchLorebookKey(haystack, key, matchOptions));
        } else {
          matched = true;
        }
      }
    }

    if (!matched) continue;

    const position = entry.position === "after_char" ? "after_char" : "before_char";
    const id = entry.id !== undefined ? String(entry.id) : `entry-${index + 1}`;
    const name = entry.name?.trim() || entry.comment?.trim() || id;

    candidates.push({
      entry: {
        id,
        name,
        constant: entry.constant,
        position,
        insertionOrder: entry.insertion_order,
        content: renderedContent,
        estimatedTokens: estimateLorebookTokens(renderedContent),
      },
      constant: entry.constant,
      priority: entry.priority ?? 0,
      originalIndex: index,
    });
  }

  // 预算筛选：若设置 token_budget，优先保留常驻项与高 priority 项。
  let selectedCandidates = candidates;
  if (book.token_budget !== undefined) {
    const budget = book.token_budget;
    const byPriority = [...candidates].sort((a, b) => {
      if (a.constant !== b.constant) return a.constant ? -1 : 1;
      if (a.priority !== b.priority) return b.priority - a.priority;
      if (a.entry.insertionOrder !== b.entry.insertionOrder) {
        return a.entry.insertionOrder - b.entry.insertionOrder;
      }
      return a.originalIndex - b.originalIndex;
    });
    const kept: Candidate[] = [];
    let usedTokens = 0;
    for (const candidate of byPriority) {
      if (usedTokens + candidate.entry.estimatedTokens > budget) continue;
      usedTokens += candidate.entry.estimatedTokens;
      kept.push(candidate);
    }
    selectedCandidates = kept;
  }

  // 最终注入顺序严格按 insertion_order 升序（相同时按原索引稳定保序）。
  selectedCandidates.sort((a, b) =>
    a.entry.insertionOrder !== b.entry.insertionOrder
      ? a.entry.insertionOrder - b.entry.insertionOrder
      : a.originalIndex - b.originalIndex,
  );

  const matchedEntries = selectedCandidates.map((item) => item.entry);
  const beforeChar = matchedEntries.filter((item) => item.position === "before_char");
  const afterChar = matchedEntries.filter((item) => item.position === "after_char");
  const staticBeforeChar = matchedEntries.filter(
    (item) => item.constant && item.position === "before_char",
  );
  const staticAfterChar = matchedEntries.filter(
    (item) => item.constant && item.position === "after_char",
  );
  const dynamicEntries = matchedEntries.filter((item) => !item.constant);
  const totalTokens = matchedEntries.reduce((sum, item) => sum + item.estimatedTokens, 0);

  return {
    beforeChar,
    afterChar,
    staticBeforeChar,
    staticAfterChar,
    dynamicEntries,
    matchedEntries,
    totalTokens,
  };
}

/** 将 SillyTavern V2/V3 角色卡结合当前对话语料编译为完整结构化提示词组件。 */
export function compileSillyTavernCard(
  card: SillyTavernCard,
  options: {
    readonly userName?: string;
    readonly recentMessages?: readonly string[];
  } = {},
): CompiledSillyTavernCard {
  const nickname =
    card.spec === "chara_card_v3" && typeof card.data.nickname === "string"
      ? card.data.nickname.trim()
      : "";
  const displayName = nickname.length > 0 ? nickname : card.data.name.trim();
  const macros: MacroContext = {
    charName: displayName,
    userName: options.userName?.trim() || "User",
  };

  const examples = parseMesExamples(card.data.mes_example, macros);
  const lorebook = evaluateCharacterBook(
    card.data.character_book,
    options.recentMessages ?? [],
    macros,
  );

  return {
    spec: card.spec,
    specVersion: card.spec_version,
    name: card.data.name.trim(),
    displayName,
    systemPrompt: applySafeCardMacros(card.data.system_prompt, macros).trim(),
    description: applySafeCardMacros(card.data.description, macros).trim(),
    personality: applySafeCardMacros(card.data.personality, macros).trim(),
    scenario: applySafeCardMacros(card.data.scenario, macros).trim(),
    firstMessage: applySafeCardMacros(card.data.first_mes, macros).trim(),
    alternateGreetings: card.data.alternate_greetings
      .map((item) => applySafeCardMacros(item, macros).trim())
      .filter((item) => item.length > 0),
    postHistoryInstructions: applySafeCardMacros(
      card.data.post_history_instructions,
      macros,
    ).trim(),
    exampleBlocks: examples.blocks,
    fewShots: examples.fewShots,
    lorebook,
  };
}
