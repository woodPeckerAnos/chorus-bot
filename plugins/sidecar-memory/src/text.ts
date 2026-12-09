import { z } from "zod";

const MEMORY_CATEGORIES = [
  "USER_PROFILE",
  "STABLE_PREFERENCE",
  "RELATIONSHIP",
  "ONGOING_EVENT",
  "REJECTED",
] as const;

/**
 * 结构化提取 schema 同时约束真实模型与测试 Fake。
 * 所有字段都由模型显式给出；只有 keywords 允许省略。REJECTED 是安全默认值，
 * 但 schema 不会把缺失的 shouldRemember/category 自动补成可保存的候选。
 */
export const MemoryExtractionSchema = z.object({
  shouldRemember: z.boolean(),
  category: z.enum(MEMORY_CATEGORIES),
  fact: z.string().trim().max(480),
  evidenceQuote: z.string(),
  keywords: z.array(z.string().trim().min(1).max(48)).max(16).default([]),
});

export type MemoryExtraction = z.infer<typeof MemoryExtractionSchema>;

export interface MemoryPreprocessResult {
  /** 发送者本人新说的话；机械 envelope、引用和转发正文均已移除。 */
  readonly ownUtterance: string;
  /** 仅供调用方诊断或展示，默认绝不发送给记忆提取器。 */
  readonly quotedContext: string;
  readonly shouldExtract: boolean;
}

const COALESCED_HEADER = "用户连发多条，合并处理：";
const QUOTE_OR_FORWARD = /^\[(?:引用(?:消息)?|转发消息)(?:[^\]\r\n]*)\]/u;
const BOT_META_TOPIC = /(?:思考过程|思维链|推理过程|内心独白|话多|话少|啰嗦|啰唆|唠叨|废话|回复|回答|输出|提示词|提示语|prompt|token|字数|行数|篇幅|太长|过长|简短|简洁)/iu;
const PERSONAL_FACT = /(?:我(?:是|叫|属|喜欢|偏爱|偏好|讨厌|来自|住在|常住|不吃|不喝|计划|准备|正在|生日)|我的(?:生日|家人|朋友|同事|对象|老公|老婆|住址|工作|职业|项目))/u;
const DURABLE_INSTRUCTION = /(?:以后|今后|下次|从现在|往后|长期|持久|始终|每次|一律|默认|记住|牢记|保存下来|称呼我|叫我)/u;
const STRONG_REPLY_RULE = /(?:必须|务必|不要|别|禁止|一律|控制在|限制在|保持在|改成|设为).{0,20}(?:回复|回答|输出|语气|格式|字数|行数|篇幅|思考过程|思维链)|(?:回复|回答|输出|语气|格式|字数|行数|篇幅|思考过程|思维链).{0,20}(?:必须|务必|不要|别|禁止|一律|控制在|限制在|保持在|改成|设为)/u;
const DIRECT_STYLE_RULE = /(?:^|[\n。！？!?；;，,]\s*)(?:请|麻烦)?(?:省略|隐藏|关闭|开启)(?:思考过程|思维链|推理过程)|(?:请|麻烦).{0,12}(?:缩短|简化|控制|限制)(?:回复|回答|输出|篇幅|字数|行数)/u;

function effectiveCharacterCount(text: string): number {
  return (text.match(/[\p{Letter}\p{Number}]/gu) ?? []).length;
}

/**
 * 只识别完整的历史聚合 envelope。普通编号列表没有机械头和逐项 [[USER]] 标记，
 * 因而不会被删掉序号；格式不完整时也宁可保留原文，绝不猜测着清洗。
 */
function unwrapCoalescedEnvelope(text: string): string | undefined {
  let candidate = text.trim();
  if (candidate.startsWith("「") && candidate.endsWith("」")) {
    candidate = candidate.slice(1, -1).trim();
  }
  if (!candidate.startsWith(`${COALESCED_HEADER}\n`)) return undefined;

  const lines = candidate.slice(COALESCED_HEADER.length + 1).split("\n");
  const utterances: string[] = [];
  for (const [index, line] of lines.entries()) {
    const match = /^(\d+)\.[ \t]*\[\[USER\]\][ \t]*(.*)$/u.exec(line);
    if (match === null || Number(match[1]) !== index + 1) return undefined;
    utterances.push(match[2]?.trim() ?? "");
  }
  return utterances.length > 0 ? utterances.join("\n").trim() : undefined;
}

function separateLeadingQuote(text: string): { own: string; quoted: string } {
  const candidate = text.trim();
  if (!QUOTE_OR_FORWARD.test(candidate)) return { own: candidate, quoted: "" };

  const firstLineEnd = candidate.indexOf("\n");
  const firstLine = firstLineEnd < 0 ? candidate : candidate.slice(0, firstLineEnd);
  // 未脱敏的结构化转发可能占多行；只有看到闭合标签才把后续文本视为本人新话。
  if (firstLine.includes("<转发内容")) {
    const close = candidate.indexOf("</转发内容>");
    if (close < 0) return { own: "", quoted: candidate };
    const blockEnd = close + "</转发内容>".length;
    const remainder = candidate.slice(blockEnd)
      .replace(/^\n（仅展开以上条目，其余未读入）(?=\n|$)/u, "");
    return { own: remainder.trim(), quoted: candidate.slice(0, blockEnd).trim() };
  }

  return {
    own: firstLineEnd < 0 ? "" : candidate.slice(firstLineEnd + 1).trim(),
    quoted: firstLine.trim(),
  };
}

function isOnlyBotMetaDiscussion(text: string): boolean {
  if (!BOT_META_TOPIC.test(text) || PERSONAL_FACT.test(text)) return false;
  // 逗号也分句，避免“Bot 话多 + 我喜欢某物”被整体当成元讨论跳过。
  const clauses = text.split(/[\n。！？!?；;，,]+/u)
    .map((clause) => clause.trim())
    .filter((clause) => clause.length > 0);
  return clauses.every((clause) =>
    BOT_META_TOPIC.test(clause) || effectiveCharacterCount(clause) < 6
  );
}

function hasPersistentInstruction(text: string): boolean {
  return DURABLE_INSTRUCTION.test(text)
    || STRONG_REPLY_RULE.test(text)
    || DIRECT_STYLE_RULE.test(text);
}

/** 长期记忆入口的通用清洗与低价值轮次拦截。原始文本仍由调用方另行逐字保存。 */
export function preprocessForMemory(raw: string): MemoryPreprocessResult {
  const normalized = raw.replace(/\r\n?/gu, "\n");
  const unwrapped = unwrapCoalescedEnvelope(normalized) ?? normalized;
  const separated = separateLeadingQuote(unwrapped);
  // 兼容“引用之后才是完整聚合 envelope”的输入，同时不改变普通文本。
  const ownUtterance = (unwrapCoalescedEnvelope(separated.own) ?? separated.own).trim();
  const quotedContext = separated.quoted;

  if (ownUtterance.length === 0 || effectiveCharacterCount(ownUtterance) < 6) {
    return { ownUtterance, quotedContext, shouldExtract: false };
  }
  if (isOnlyBotMetaDiscussion(ownUtterance) && !hasPersistentInstruction(ownUtterance)) {
    return { ownUtterance, quotedContext, shouldExtract: false };
  }
  return { ownUtterance, quotedContext, shouldExtract: true };
}

/**
 * 持久化前的最后防线。只忽略空白差异，不做大小写、标点或语义归一化；
 * 因此引用区、模型编造或改写后的句子都不能冒充用户原文证据。
 */
export function acceptMemoryCandidate(
  candidate: MemoryExtraction,
  ownUtterance: string,
): boolean {
  if (!candidate.shouldRemember || candidate.category === "REJECTED") return false;
  if (candidate.fact.trim().length === 0 || candidate.evidenceQuote.trim().length === 0) return false;
  const evidence = candidate.evidenceQuote.replace(/\s+/gu, "");
  const source = ownUtterance.replace(/\s+/gu, "");
  return evidence.length > 0 && source.includes(evidence);
}

const STOP_WORDS = new Set([
  "我们", "你们", "他们", "自己", "这个", "那个", "就是", "还是", "因为", "所以",
  "已经", "可以", "没有", "什么", "怎么", "一个", "一些", "现在", "知道", "觉得",
  "the", "and", "that", "this", "with", "have", "for", "you", "are", "was", "not",
]);

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

/** 按 Unicode 码点截断，避免在emoji等代理对中间切开文本。 */
export function truncateText(text: string, maximum: number): string {
  const characters = Array.from(normalizeWhitespace(text));
  if (characters.length <= maximum) return characters.join("");
  return `${characters.slice(0, Math.max(1, maximum - 1)).join("")}…`;
}

/**
 * 无 LLM 时的可重复关键词提取。
 * 英文按单词索引；中文没有空格，因此保留短词组并加入二元滑窗。
 * 二元滑窗让“我上周想去成都吃火锅”之后能被“火锅”或“成都”召回，
 * 同时通过总量上限避免长文本产生无界索引。
 */
export function extractKeywords(...texts: readonly string[]): readonly string[] {
  const keywords = new Set<string>();
  for (const text of texts) {
    const matches = text.match(/[\p{Script=Han}]+|[\p{Letter}\p{Number}][\p{Letter}\p{Number}_-]*/gu) ?? [];
    for (const rawMatch of matches) {
      const match = rawMatch.toLowerCase();
      if (/^\p{Script=Han}+$/u.test(match)) {
        const characters = Array.from(match);
        if (characters.length <= 8 && !STOP_WORDS.has(match)) keywords.add(match);
        // 每个中文连续段最多取 24 个二元词，且总体数量在下面统一截断。
        for (let index = 0; index < characters.length - 1 && index < 24; index += 1) {
          const bigram = `${characters[index] ?? ""}${characters[index + 1] ?? ""}`;
          if (!STOP_WORDS.has(bigram)) keywords.add(bigram);
        }
      } else if (match.length > 1 && !STOP_WORDS.has(match)) {
        keywords.add(match);
      }
      if (keywords.size >= 32) break;
    }
    if (keywords.size >= 32) break;
  }
  return Object.freeze([...keywords].slice(0, 32));
}

/**
 * 无模型或模型失败时必须安全降级。没有可验证的语义提取器就不能默认把整轮
 * 对话写成长期事实；原始轮次已经落盘，拒绝长期记忆不会丢失审计依据。
 */
export function deterministicExtraction(
  _userText?: string,
  _actualBotSpokenText?: string,
): MemoryExtraction {
  return {
    shouldRemember: false,
    category: "REJECTED",
    fact: "",
    evidenceQuote: "",
    keywords: [],
  };
}
