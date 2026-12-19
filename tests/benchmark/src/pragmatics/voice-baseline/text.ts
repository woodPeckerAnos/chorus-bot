export const THREE_HOURS_MS = 3 * 60 * 60 * 1_000;
export const ONE_DAY_MS = 24 * 60 * 60 * 1_000;
export const THREE_DAYS_MS = 72 * 60 * 60 * 1_000;
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1_000;
export const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1_000;

/** 首尾句口癖检测最小有效字符数（剥除空白、标点、表情后）。 */
export const KUCHIGUSE_MIN_EFFECTIVE_CHARS = 7;

/**
 * 常规短寒暄/礼貌应答豁免集合。
 * 这些短句属于自然社交礼仪，不作为“模板套话/口癖复读”告警。
 */
const SHORT_GREETING_EXEMPTIONS = new Set([
  "早安",
  "早上好",
  "早啊",
  "午安",
  "中午好",
  "下午好",
  "晚上好",
  "晚安",
  "晚安好梦",
  "你好",
  "您好",
  "哈喽",
  "嗨",
  "hi",
  "hello",
  "hey",
  "好的",
  "好呀",
  "好啊",
  "好嘞",
  "好哒",
  "行",
  "可以",
  "没问题",
  "收到",
  "了解",
  "明白",
  "嗯",
  "嗯嗯",
  "哦",
  "哦哦",
  "噢",
  "哈哈",
  "哈哈哈",
  "谢谢",
  "感谢",
  "多谢",
  "不客气",
  "拜拜",
  "再见",
  "回头见",
  "ok",
  "okay",
  "sure",
  "thanks",
  "thankyou",
]);

export function normalizeForExactCompare(text: string): string {
  return text
    .toLowerCase()
    .replace(/(?:[\s\p{P}\p{S}\p{Extended_Pictographic}]|\uFE0F)/gu, "")
    .trim();
}

export function effectiveCharLength(text: string): number {
  return Array.from(normalizeForExactCompare(text)).length;
}

export function isShortGreeting(sentence: string): boolean {
  const normalized = normalizeForExactCompare(sentence);
  if (normalized.length === 0) return true;
  if (SHORT_GREETING_EXEMPTIONS.has(normalized)) return true;
  // 常见短寒暄前缀（如“早安呀”“好的呢”）
  const strippedParticle = normalized.replace(/[呀啊呢啦吧嘛哦噢哈]+$/u, "");
  return SHORT_GREETING_EXEMPTIONS.has(strippedParticle);
}

/**
 * 按中英文句末标点与换行切分句子（零 Intl.Segmenter，纯确定性正则）。
 * 保留非空文本段，返回首句与尾句供 7 日口癖复读率统计。
 */
export function splitSentences(text: string): readonly string[] {
  const cleaned = text.trim();
  if (cleaned.length === 0) return [];
  const rawParts = cleaned
    .split(/(?:[。！？!?；;\r\n]+|\.(?:\s+|$))/u)
    .map((part) => part.trim())
    .filter((part) => effectiveCharLength(part) > 0);
  return rawParts;
}

export function roundMetric(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function computeMedian(sortedValues: readonly number[]): number | null {
  if (sortedValues.length === 0) return null;
  const mid = Math.floor(sortedValues.length / 2);
  if (sortedValues.length % 2 === 1) {
    return roundMetric(sortedValues[mid]!, 2);
  }
  return roundMetric((sortedValues[mid - 1]! + sortedValues[mid]!) / 2, 2);
}
