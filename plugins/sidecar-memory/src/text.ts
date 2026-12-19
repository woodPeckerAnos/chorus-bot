import { estimateCanvasTokens } from "@chorus-bot/contracts";

export { estimateCanvasTokens };

/**
 * V2 记忆入口清洗、原文归属校验与零依赖字面检索评分（严格零 Intl.Segmenter、零语义分类枚举）。
 */

export interface MemoryPreprocessResult {
  /** 发送者本人新说的话；机械 envelope、引用和转发正文均已移除。 */
  readonly ownUtterance: string;
  /** 仅供调用方诊断或展示，默认绝不发送给记忆整理器。 */
  readonly quotedContext: string;
  readonly shouldExtract: boolean;
}

const COALESCED_HEADER = "用户连发多条，合并处理：";
const QUOTE_OR_FORWARD = /^\[(?:引用(?:消息)?|转发消息)(?:[^\]\r\n]*)\]/u;
const BOT_META_TOPIC =
  /(?:思考过程|思维链|推理过程|内心独白|话多|话少|啰嗦|啰唆|唠叨|废话|回复|回答|输出|提示词|提示语|prompt|token|字数|行数|篇幅|太长|过长|简短|简洁)/iu;
const PERSONAL_FACT =
  /(?:我(?:是|叫|属|喜欢|偏爱|偏好|讨厌|来自|住在|常住|不吃|不喝|过敏|计划|准备|正在|生日)|我的(?:生日|家人|朋友|同事|对象|老公|老婆|住址|工作|职业|项目))/u;
const DURABLE_INSTRUCTION =
  /(?:以后|今后|下次|从现在|往后|长期|持久|始终|每次|一律|默认|记住|牢记|保存下来|称呼我|叫我)/u;
const STRONG_REPLY_RULE =
  /(?:必须|务必|不要|别|禁止|一律|控制在|限制在|保持在|改成|设为).{0,20}(?:回复|回答|输出|语气|格式|字数|行数|篇幅|思考过程|思维链)|(?:回复|回答|输出|语气|格式|字数|行数|篇幅|思考过程|思维链).{0,20}(?:必须|务必|不要|别|禁止|一律|控制在|限制在|保持在|改成|设为)/u;
const DIRECT_STYLE_RULE =
  /(?:^|[\n。！？!?；;，,]\s*)(?:请|麻烦)?(?:省略|隐藏|关闭|开启)(?:思考过程|思维链|推理过程)|(?:请|麻烦).{0,12}(?:缩短|简化|控制|限制)(?:回复|回答|输出|篇幅|字数|行数)/u;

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
    const remainder = candidate
      .slice(blockEnd)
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
  const clauses = text
    .split(/[\n。！？!?；;，,]+/u)
    .map((clause) => clause.trim())
    .filter((clause) => clause.length > 0);
  return clauses.every(
    (clause) => BOT_META_TOPIC.test(clause) || effectiveCharacterCount(clause) < 6,
  );
}

function hasPersistentInstruction(text: string): boolean {
  return (
    DURABLE_INSTRUCTION.test(text) || STRONG_REPLY_RULE.test(text) || DIRECT_STYLE_RULE.test(text)
  );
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
 * 持久化前的最后防线：归属校验。
 * 只忽略空白差异，不做大小写、标点或语义归一化；
 * 因此引用区、模型编造或改写后的句子都不能冒充用户原文证据。
 */
export function verifyEvidenceAttribution(evidenceQuote: string, ownUtterance: string): boolean {
  const evidence = evidenceQuote.replace(/\s+/gu, "");
  const source = ownUtterance.replace(/\s+/gu, "");
  return evidence.length > 0 && source.includes(evidence);
}

const STOP_WORDS = new Set([
  "我们",
  "你们",
  "他们",
  "自己",
  "这个",
  "那个",
  "就是",
  "还是",
  "因为",
  "所以",
  "已经",
  "可以",
  "没有",
  "什么",
  "怎么",
  "一个",
  "一些",
  "现在",
  "知道",
  "觉得",
  "the",
  "and",
  "that",
  "this",
  "with",
  "have",
  "for",
  "you",
  "are",
  "was",
  "not",
]);

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

/** 按 Unicode 码点截断，避免在 emoji 等代理对中间切开文本。 */
export function truncateText(text: string, maximum: number): string {
  const characters = Array.from(normalizeWhitespace(text));
  if (characters.length <= maximum) return characters.join("");
  return `${characters.slice(0, Math.max(1, maximum - 1)).join("")}…`;
}

/**
 * 判断 Unicode 码点是否属于 CJK 统一表意字符或全角标点/符号区间。
 * 纯码点区间判断，零外部依赖、零 Intl.Segmenter。
 */
function isCjkOrFullwidthCodePoint(cp: number): boolean {
  return (
    (cp >= 0x3000 && cp <= 0x303f) || // CJK 符号与标点（含全角空格、顿号、句号、书名号等）
    (cp >= 0x3040 && cp <= 0x30ff) || // 日文假名
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK 统一表意字符扩展 A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK 统一表意字符基本区
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK 兼容表意字符
    (cp >= 0xfe30 && cp <= 0xfe4f) || // CJK 兼容形式标点
    (cp >= 0xff00 && cp <= 0xffef) || // 全角 ASCII 与全角标点
    (cp >= 0x20000 && cp <= 0x2fa1f) // CJK 统一表意字符扩展 B–G 及兼容补充
  );
}

/**
 * 句界/分句边界截断的最低保留比例（V2.2b）：
 * 仅在 `[65%, 100%]` 预算区间内寻找最后一个完整句界/分句标点收尾，
 * 避免为了迁就过早的句号而丢弃超过 35% 的摘要信息量。
 */
const CANVAS_SUMMARY_BOUNDARY_MIN_RATIO = 0.65;

/**
 * 按与 `estimateCanvasTokens` 完全一致的 1/4 token 权重安全截断文本（零外部依赖、零 Intl.Segmenter）。
 *
 * V2.2b 修复（解决 V2.2a 章节摘要在括号/日期中间被硬截断如 `(week of 202…` 的问题）：
 * - 先折叠换行为单空格，防止多行内容破坏只读目录的列表结构；
 * - 未超过 `maxTokens` 时原样返回；
 * - 仅当确实超限时，在不超过 `maxTokens` 的前缀中，优先寻找位于 `[65%, 100%]` 预算区间内的
 *   最后一个完整句界/分句边界（`. `、`; `、`! `、`? `、`。`、`；`、`！`、`？`，优先避开未闭合括号内部），
 *   在其处干净收尾（不附 `…`）；
 * - 仅当区间内完全无标点边界时，再回退到词边界（ASCII 空格）或 Unicode 码点边界并附 `…`，
 *   严格保证输出满足 `estimateCanvasTokens(result) <= maxTokens` 且绝不撕裂 emoji 代理对。
 */
export function truncateCanvasTextByTokens(text: string, maxTokens: number): string {
  const normalized = normalizeWhitespace(text);
  if (normalized.length === 0) return "";
  const safeMax = Math.max(1, Math.floor(maxTokens));
  if (estimateCanvasTokens(normalized) <= safeMax) {
    return normalized;
  }
  if (safeMax === 1) {
    return "…";
  }

  const chars = Array.from(normalized);
  const fullBudgetQuarters = safeMax * 4;
  const minBoundaryQuarters = Math.ceil(fullBudgetQuarters * CANVAS_SUMMARY_BOUNDARY_MIN_RATIO);

  let usedQuarters = 0;
  let parenDepth = 0;
  let lastBalancedBoundaryLen = -1;
  let lastAnyBoundaryLen = -1;

  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    const cp = ch.codePointAt(0) ?? 0;
    const weight = isCjkOrFullwidthCodePoint(cp) ? 4 : 1;
    if (usedQuarters + weight > fullBudgetQuarters) {
      break;
    }
    usedQuarters += weight;

    if (ch === "(" || ch === "（") {
      parenDepth += 1;
    } else if (ch === ")" || ch === "）") {
      parenDepth = Math.max(0, parenDepth - 1);
    }

    if (usedQuarters >= minBoundaryQuarters) {
      const nextCh = chars[i + 1];
      const isAsciiBoundary =
        (ch === "." || ch === ";" || ch === "!" || ch === "?") &&
        (nextCh === " " || nextCh === undefined);
      const isCjkBoundary = ch === "。" || ch === "；" || ch === "！" || ch === "？";
      if (isAsciiBoundary || isCjkBoundary) {
        lastAnyBoundaryLen = i + 1;
        if (parenDepth === 0) {
          lastBalancedBoundaryLen = i + 1;
        }
      }
    }
  }

  const chosenBoundaryLen =
    lastBalancedBoundaryLen > 0 ? lastBalancedBoundaryLen : lastAnyBoundaryLen;
  if (chosenBoundaryLen > 0) {
    const cleanCut = chars.slice(0, chosenBoundaryLen).join("").trimEnd();
    if (cleanCut.length > 0 && estimateCanvasTokens(cleanCut) <= safeMax) {
      return cleanCut;
    }
  }

  // 回退路径：区间内完全无标点边界时，先尝试在 [65%, 100%] 内的词边界（ASCII 空格）断开，
  // 仍无空格则按 Unicode 码点安全截断并附 "…"（"…" 非 CJK 计 1 quarterToken）。
  const ellipsisBudgetQuarters = fullBudgetQuarters - 1;
  const minWordQuarters = Math.ceil(ellipsisBudgetQuarters * CANVAS_SUMMARY_BOUNDARY_MIN_RATIO);
  let fallbackQuarters = 0;
  let maxEllipsisLen = 0;
  let lastSpaceEndLen = -1;

  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    const cp = ch.codePointAt(0) ?? 0;
    const weight = isCjkOrFullwidthCodePoint(cp) ? 4 : 1;
    if (fallbackQuarters + weight > ellipsisBudgetQuarters) {
      break;
    }
    fallbackQuarters += weight;
    maxEllipsisLen = i + 1;
    if (ch === " " && fallbackQuarters - weight >= minWordQuarters) {
      lastSpaceEndLen = i;
    }
  }

  const nextAfterFallback = chars[maxEllipsisLen];
  const cutsMidWord =
    nextAfterFallback !== undefined &&
    nextAfterFallback !== " " &&
    chars[maxEllipsisLen - 1] !== " ";
  const fallbackLen = cutsMidWord && lastSpaceEndLen > 0 ? lastSpaceEndLen : maxEllipsisLen;
  const prefix = chars.slice(0, fallbackLen).join("").trimEnd();
  return prefix.length > 0 ? `${prefix}…` : "…";
}

/**
 * 零依赖字面词元提取（严格不使用 Intl.Segmenter）。
 *
 * - 连续中文片段提取重叠 2-gram（单字片段保留自身）；
 * - 连续 ASCII 字母/数字提取小写词元；
 * - 跳过常见停用词，供字面检索与混合 RRF 融合复用。
 */
export function extractLiteralTokens(...texts: readonly string[]): readonly string[] {
  const tokens = new Set<string>();
  for (const text of texts) {
    const segments = text.match(/[\p{Script=Han}]+|[a-zA-Z0-9][a-zA-Z0-9_-]*/gu) ?? [];
    for (const rawSegment of segments) {
      const segment = rawSegment.toLowerCase();
      if (/^\p{Script=Han}+$/u.test(segment)) {
        const chars = Array.from(segment);
        if (chars.length === 1) {
          tokens.add(segment);
        } else {
          for (let index = 0; index < chars.length - 1; index += 1) {
            const bigram = `${chars[index] ?? ""}${chars[index + 1] ?? ""}`;
            if (!STOP_WORDS.has(bigram)) {
              tokens.add(bigram);
            }
          }
        }
      } else if (segment.length > 1 && !STOP_WORDS.has(segment)) {
        tokens.add(segment);
      }
    }
  }
  return Object.freeze([...tokens]);
}

/**
 * 零依赖字面相似度评分：连续 CJK 2-gram + 小写 ASCII/数字词元重合度 + 完整子串加分。
 * 无任何命中时返回 0。
 */
export function computeLiteralScore(query: string, candidateText: string): number {
  const normalizedQuery = query.replace(/\s+/gu, "").toLowerCase();
  const normalizedCandidate = candidateText.replace(/\s+/gu, "").toLowerCase();
  if (normalizedQuery.length === 0 || normalizedCandidate.length === 0) {
    return 0;
  }

  const queryTokens = extractLiteralTokens(query);
  const candidateTokens = new Set(extractLiteralTokens(candidateText));

  let overlap = 0;
  for (const token of queryTokens) {
    if (candidateTokens.has(token)) {
      overlap += 1;
    }
  }

  // 完整子串命中加分：短关键词（如“花生”“Rust”“马拉松”）精确命中时显著提权。
  let substringBonus = 0;
  if (normalizedQuery.length >= 2 && normalizedCandidate.includes(normalizedQuery)) {
    substringBonus = 1.0;
  }

  if (overlap === 0 && substringBonus === 0) {
    return 0;
  }

  const tokenRecall = queryTokens.length > 0 ? overlap / queryTokens.length : 0;
  return tokenRecall + substringBonus;
}
