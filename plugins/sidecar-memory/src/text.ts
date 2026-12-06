import { z } from "zod";

/**
 * 结构化提取 schema 同时约束真实模型与测试 Fake。
 * shouldRemember=false 允许模型明确丢弃寒暄等低价值轮次；原始轮次仍已入库。
 */
export const MemoryExtractionSchema = z.object({
  summary: z.string().trim().max(480),
  keywords: z.array(z.string().trim().min(1).max(48)).max(16).default([]),
  shouldRemember: z.boolean().default(true),
}).refine((value) => !value.shouldRemember || value.summary.length > 0, {
  message: "A remembered turn must have a non-empty summary.",
  path: ["summary"],
});

export type MemoryExtraction = z.infer<typeof MemoryExtractionSchema>;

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
 * 确定性摘要只接收契约里的 userText 与 actualBotSpokenText。
 * 特别标注“实际回复”，防止调用方将来误把未播报草稿拼进长期记忆。
 */
export function deterministicExtraction(
  userText: string,
  actualBotSpokenText: string,
): MemoryExtraction {
  const user = normalizeWhitespace(userText);
  const spoken = normalizeWhitespace(actualBotSpokenText);
  if (user.length === 0 && spoken.length === 0) {
    return { summary: "", keywords: [], shouldRemember: false };
  }

  const userPart = user.length > 0 ? `用户：${truncateText(user, 180)}` : "用户未提供文本";
  const spokenPart = spoken.length > 0
    ? `助手实际回复：${truncateText(spoken, 180)}`
    : "助手本轮未实际播报文本";
  return {
    summary: truncateText(`${userPart}；${spokenPart}`, 480),
    keywords: extractKeywords(user, spoken).slice(0, 16),
    shouldRemember: true,
  };
}
