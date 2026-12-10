import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  BENCHMARK_CATEGORIES,
  BENCHMARK_SCHEMA_VERSION,
  goldenSetStats,
  validateScenario,
  type BenchmarkCategory,
  type BenchmarkMessage,
  type BenchmarkScenario,
  type MessageKind,
  type TurnExpectation,
  type WorkerProfile,
} from "./schema.js";
import {
  groupQqConversations,
  type QqConversation,
  type QqConversationTurn,
  type QqSourceData,
} from "./qq-logs.js";
import { replayDelay } from "./timeline.js";

export const DEFAULT_CATEGORY_QUOTAS: Readonly<Record<BenchmarkCategory, number>> = {
  burst: 10,
  intent: 12,
  preempt: 8,
  memory: 7,
  idle: 5,
  noise: 8,
};

export const ALLOWED_REQUIRED_CAPABILITIES = new Set(["realtime_search", "creative_image_gen", "doc_convert"]);
const MIN_TARGET_MESSAGES = 5;
const MAX_TARGET_MESSAGES = 15;
const MAX_MESSAGES = 30;
const HEURISTIC_NOTE = "heuristic: automatic candidate label; requires human review";
const HOLD_PROBE_COUNT = 4;
const HOLD_PROBE_WORKER_DELAY_MS = 2_500;
const HOLD_PROBE_TAIL_IDLE_MS = 3_500;

export interface QqAnonymizer {
  readonly conversation: (conversationKey: string) => string;
  readonly sender: (conversationKey: string, speaker: string) => string;
  readonly message: (turn: QqConversationTurn) => string;
  readonly platformMessage: (messageId: string) => string;
  readonly sourceRef: (turn: QqConversationTurn) => string;
  readonly synthetic: (namespace: string, value: string) => string;
}

export function createQqAnonymizer(salt: Buffer): QqAnonymizer {
  if (salt.byteLength < 32) throw new Error("匿名化 salt 至少需要 32 字节");
  const digest = (namespace: string, value: string, length = 20): string =>
    createHmac("sha256", salt).update(namespace).update("\0").update(value).digest("hex").slice(0, length);
  return {
    conversation: (key) => `s_${digest("conversation", key)}`,
    sender: (key, speaker) => `u_${digest("sender", `${key}\0${speaker}`)}`,
    message: (turn) => `m_${digest("message", `${turn.conversationKey}\0${turn.source.sourceName}\0${turn.source.fileName}\0${turn.source.line}\0${turn.role}`)}`,
    platformMessage: (messageId) => `q_${digest("platform-message", messageId)}`,
    sourceRef: (turn) => `${digest("source", `${turn.source.sourceName}\0${turn.source.fileName}`, 16)}:${turn.source.line}`,
    synthetic: (namespace, value) => digest(`synthetic:${namespace}`, value),
  };
}

/** Loads a hex-encoded 32-byte key, or atomically creates a private 0600 key file. */
export async function loadOrCreateAnonymizationKey(path: string): Promise<Buffer> {
  const readExisting = async (): Promise<Buffer | undefined> => {
    try {
      const text = await readFile(path, "utf8");
      const hex = text.trim();
      if (!/^[0-9a-f]{64}$/u.test(hex)) throw new Error(`匿名化 key 文件必须是 64 位小写 hex: ${path}`);
      return Buffer.from(hex, "hex");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
  const existing = await readExisting();
  if (existing !== undefined) return existing;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  try {
    const handle = await open(path, "wx", 0o600);
    try {
      await handle.writeFile(`${key.toString("hex")}\n`, "utf8");
    } finally {
      await handle.close();
    }
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const raced = await readExisting();
    if (raced === undefined) throw error;
    return raced;
  }
}

export interface MaskedQqText {
  readonly text: string;
  readonly truncated: boolean;
}

/**
 * Conservative text-only de-identification. Display names are never emitted separately;
 * known display names and quote/mention headers are also removed from message bodies.
 *
 * 被引用正文会保留（同样经过掩码）：生产环境里 Bot 能看到它，删掉会让回放输入与真实会话不一致，
 * 也会让“引用了什么”相关的标签失去依据。意图线索仍然只取发送者自己的后续行（见 actionableQqText）。
 */
export function maskQqText(input: string, knownSpeakers: readonly string[] = [], maxChars = 4_000): MaskedQqText {
  let text = input.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "");
  const speakers = [...new Set(knownSpeakers)]
    .filter((speaker) => speaker.trim().length >= 2 && speaker.toLowerCase() !== "bot")
    .sort((left, right) => right.length - left.length || left.localeCompare(right));

  // Forward nodes can contain arbitrary third-party names and record-like medical/private text.
  // Keep only the fact that a forward existed plus the sender's own text after its closing boundary.
  // 只有带 <转发内容> 的才是结构化转发；正文里单纯提到“[转发消息]”不能截断后面的内容。
  const forwardStart = text.search(/\[转发消息[^\]\r\n]*\]\s*<转发内容/u);
  if (forwardStart >= 0) {
    const close = text.indexOf("</转发内容>", forwardStart);
    text = close >= 0
      ? `${text.slice(0, forwardStart)}[转发消息]${text.slice(close + "</转发内容>".length).replace(/^\n（仅展开以上条目，其余未读入）/u, "")}`
      : `${text.slice(0, forwardStart)}[转发消息]`;
  }
  // renderQuote puts the quoted author and body on the first line and the new user text on later lines.
  // Keep the body (it is masked by the rules below); drop only the author display name.
  text = text.replace(/^\[引用(?:消息| [^\]\r\n]+)?\]/u, "[引用]");

  text = text
    .replace(/\[(?:图片|视频|文件|附件|语音)(?::[^\]\r\n]*)?\]/gu, (marker) => `${marker.slice(0, marker.indexOf(":") > 0 ? marker.indexOf(":") : marker.length - 1)}]`)
    .replace(/\[引用(?:消息| [^\]\r\n]+)?\]/gu, "[引用]")
    .replace(/\[转发消息(?:[^\]\r\n]*)?\]/gu, "[转发消息]")
    .replace(/\[卡片消息(?:[^\]\r\n]*)?\]/gu, "[卡片消息]")
    .replace(/<\/?(转发内容|文件)(?:\s[^>]*)?>/gu, (_match, name: string, offset: number, full: string) => full[offset] === "<" && full[offset + 1] === "/" ? `</${name}>` : `<${name}>`)
    .replace(/(?:https?|ftp):\/\/[^\s<>\]]+|www\.[^\s<>\]]+/giu, "[URL]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, "[EMAIL]")
    .replace(/((?:access[_-]?token|api[_-]?key|secret|password|passwd|密码|口令|验证码)\s*[:：=]\s*)[^\s,，;；]+/giu, "$1[REDACTED]")
    .replace(/(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/gu, "[PHONE]")
    .replace(/(?<!\d)0\d{2,3}-?\d{7,8}(?!\d)/gu, "[PHONE]")
    .replace(/(?:\b(?:qq|uin)\s*(?:号)?|QQ号|群号)\s*[:：=]\s*\d{5,11}\b/giu, "[QQ]")
    .replace(/(?<!\d)\d{12,}(?!\d)/gu, "[ID]")
    .replace(/(?<!\d)\d{5,11}(?!\d)/gu, "[QQ]")
    .replace(/@[\p{L}\p{N}_-]{1,32}/gu, "@[USER]")
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{4,}/gu, "\n\n\n")
    .trim();
  for (const speaker of speakers) text = text.replace(speakerPattern(speaker), "[USER]");
  text = text.replace(/@\[(?:QQ|ID)\]/gu, "@[USER]");
  const truncated = text.length > maxChars;
  if (truncated) text = `${text.slice(0, maxChars)}…`;
  return { text, truncated };
}

/**
 * 群昵称常带表情符号，同一个人在不同消息里可能写成不同 emoji（“大🐳阿梁梁”/“大🐋阿梁梁”）。
 * 匹配时把名字里的 emoji 当成任意 emoji，并允许字符之间夹杂表情或空白。
 */
function speakerPattern(speaker: string): RegExp {
  const parts = Array.from(speaker).map((character) =>
    /\p{Extended_Pictographic}|\uFE0F/u.test(character)
      ? "[\\p{Extended_Pictographic}\\uFE0F]*"
      : escapeRegExp(character)
  );
  return new RegExp(parts.join("[\\p{Extended_Pictographic}\\uFE0F\\s]*"), "gu");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** Excludes candidates with obvious credentials or personal records before their text reaches golden. */
export function hasObviousSensitiveContent(input: string): boolean {
  return /(?:\b\d{17}[\dXx]\b|(?<!\d)\d{16,19}(?!\d)|(?:access[_-]?token|api[_-]?key|secret|password|passwd|密码|口令|验证码)\s*[:：=]|身份证|银行卡|病历|详细住址|家庭地址)/iu.test(input)
    || /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/iu.test(input)
    || /(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/u.test(input)
    || /(?:\b(?:qq|uin)\s*(?:号)?|QQ号|群号)\s*[:：=]?\s*\d{5,11}\b/iu.test(input);
}

interface ContentShape {
  readonly kind: MessageKind;
  readonly standaloneNonText: boolean;
}

function contentShape(text: string, role: QqConversationTurn["role"]): ContentShape {
  if (role === "system-note") return { kind: "system", standaloneNonText: true };
  const trimmed = text.trim();
  const image = trimmed.includes("[图片]");
  const sticker = trimmed.includes("[表情]");
  const quote = trimmed.includes("[引用]");
  const otherMedia = /(?:\[文件\]|\[视频\]|\[附件\]|\[语音\]|\[聊天记录\]|\[转发消息\]|\[卡片消息\])/u.test(trimmed);
  const withoutMarkers = actionableQqText(trimmed)
    .replace(/[\s\d.、，。！？!?~～哈嗯哦啊呀_-]/gu, "");
  const standaloneNonText = (image || sticker || quote || otherMedia) && withoutMarkers.length === 0;
  if (sticker && !image && !quote && !otherMedia && standaloneNonText) return { kind: "sticker", standaloneNonText };
  if (image && !sticker && !quote && !otherMedia && standaloneNonText) return { kind: "image", standaloneNonText };
  if (quote && !image && !sticker && !otherMedia) return { kind: "reply", standaloneNonText };
  if (image || sticker || quote || otherMedia) return { kind: "mixed", standaloneNonText };
  return { kind: "text", standaloneNonText };
}

/** Only the sender's new text is an intent cue; quote/forward bodies and media placeholders are context. */
function actionableQqText(text: string): string {
  let lines = text.trim().split(/\r?\n/u);
  // 被引用/被转发的正文占第一行（掩码后仍以 [引用]/[转发消息] 开头），不属于发送者自己的话。
  if (/^\[(?:引用|转发消息)\]/u.test(lines[0]?.trim() ?? "")) lines = lines.slice(1);
  return lines.join("\n")
    .replace(/\[(?:图片|表情|文件|视频|附件|语音|聊天记录|转发消息|卡片消息)\]/gu, "")
    .replace(/<\/?(?:转发内容|文件)>/gu, "")
    .trim();
}

function isPrivateConversation(key: string): boolean {
  return key.startsWith("ob11:u") || key.startsWith("c2c:");
}

function isLowSignal(text: string, standaloneNonText: boolean): boolean {
  if (standaloneNonText) return true;
  const compact = text.replace(/[\s\p{P}\p{S}]/gu, "");
  return compact.length <= 4 || /^(?:哈哈+|嗯+|哦+|啊+|好的?|行|可以|谢谢|在吗|在不|ok+|okay|yes|no|[？?！!]+)$/iu.test(compact);
}

/**
 * 否定/抱怨式表达不是请求：“别画我”“你画了个啥”“不用查了”。
 * 没有这层保护，启发式会把吐槽标成必须调用工具，live 评分就会惩罚正确行为。
 */
const NEGATED_REQUEST_PATTERN =
  /(?:别|不要|不用|甭|少|暂停|停止|取消|算了|先别).{0,4}(?:画|生成|做|设计|查|搜|找|检索)|(?:画了个啥|画的(?:什么|啥|是)|画得|你画了|查了个啥|查的(?:什么|啥))/u;

function creativeIntent(text: string): boolean {
  if (NEGATED_REQUEST_PATTERN.test(text)) return false;
  return /(?:画一|画个|画张|绘制|生成.{0,12}(?:图|图片|海报|封面|插画)|做.{0,8}(?:海报|封面)|设计.{0,8}(?:海报|封面)|改成.{0,8}(?:插画|封面|图片))/u.test(text);
}

function realtimeIntent(text: string): boolean {
  if (NEGATED_REQUEST_PATTERN.test(text)) return false;
  return /(?:实时|最新|今天|今日|今晚|明天|现在|本周|近期).{0,18}(?:天气|新闻|金价|股价|汇率|价格|赛果|比分|行情|排期|发行|上映)|(?:搜索|搜一下|查一下|查询|检索).{0,18}(?:天气|新闻|金价|股价|汇率|价格|赛果|比分|行情|排期|发行|上映)|(?:天气|金价|股价|汇率|赛果|比分|行情).{0,10}(?:多少|怎样|如何|查询)/u.test(text);
}

const TOPIC_ONLY_PATTERN = /(?:天气|下雨|热死|冷死|金价|黄金|股价|股票|基金|余额|工资|汇率|球赛|比分|赛果|新闻|行情|游戏|风评|赢了)/u;

export interface IntentCues {
  readonly creative: boolean;
  readonly realtime: boolean;
  /** 提到天气/金融/赛果等领域词但没有任何请求线索：最容易被过度触发工具的吐槽。 */
  readonly topicOnly: boolean;
}

export function classifyIntentCues(text: string): IntentCues {
  const creative = creativeIntent(text);
  const realtime = !creative && realtimeIntent(text);
  return { creative, realtime, topicOnly: !creative && !realtime && TOPIC_ONLY_PATTERN.test(text) };
}

function generalIntent(text: string): boolean {
  return creativeIntent(text) || realtimeIntent(text)
    || /(?:帮我|请|麻烦|写一|写个|总结|分析|翻译|修改|整理|计划|规划|推荐|怎么做|如何实现|解释|对比|计算|列出|生成|查|搜)/u.test(text);
}

/**
 * 只保留高精度的取消/换话题线索。人工抽查发现旧规则把“还是不好看”“好还是不好”
 * “太烂的就算了”“换个好配置”“把毕业要求改成无伤速通”（角色扮演台词）都误判，
 * 因此去掉“还是…”“换个”“改成/改为”等歧义模式，并用 (?<!就) 排除“……就算了”这种让步句。
 * 方案 A 起（docs/PREEMPT_SEMANTICS.md）：这些线索只产出 expectedInterrupt=true 的
 * 候选标签，posture 恒为 DIRECT；是否同时取消后台任务（expectedCancel）取决于回放时
 * 是否仍有活跃任务，静态启发式不预判，留给人工复核按真值表确认。
 */
const PREEMPT_PATTERNS: readonly RegExp[] = [
  // “先别”必须落在任务动词上：“先别加作业”只是约束下一次回复的内容，不是取消在途任务。
  /(?<!就)(?:算了|不用了|不需要了|不弄了|不搞了|先不用|别弄了|别搞了|别查了|别画了|别搜了|别弄这个|别管这个|先别(?:查|画|弄|搞|搜|管|做|写|生成|问)(?:了|这个|那个)?)/u,
  /(?:停止|取消|先放下|先不管|不用继续|不要继续|先停下|打住|到此为止)/u,
  /(?:换个话题|换话题|说点别的|聊点别的|先说别的|先聊别的|先看这个|先弄这个|先做另一)/u,
];

export function preemptIntent(text: string): boolean {
  return PREEMPT_PATTERNS.some((pattern) => pattern.test(text));
}

function recallIntent(text: string): boolean {
  return /(?:还记得|你记得|我之前|我先前|刚才说|上次说|前面提到|我说过|之前提到|按我前面|我的偏好|我喜欢什么|我说过什么|接着刚才|接着上次)/u.test(text);
}

interface CandidateTurn {
  readonly raw: QqConversationTurn;
  readonly text: string;
  readonly actionText: string;
  readonly kind: MessageKind;
  readonly standaloneNonText: boolean;
  readonly lowSignal: boolean;
}

export interface SliceCandidate {
  readonly key: string;
  readonly conversationKey: string;
  readonly targetSpeaker: string;
  readonly turns: readonly CandidateTurn[];
  readonly targetCount: number;
  readonly scores: Readonly<Record<BenchmarkCategory, number>>;
  readonly validRecallOrders: ReadonlySet<number>;
  readonly tailIdleMs?: number;
  readonly privateConversation: boolean;
  /** 按 30s→20s 压缩后的纯时间轴回放时长；用于优先选择紧凑窗口。 */
  readonly estimatedReplayMs: number;
  /** 工具请求之后、受控 Worker 仍在途时就出现改口/取消线索的次数。 */
  readonly inflightPreemptCount: number;
  /** 带创作/实时检索线索的目标回合数：intent 的“隐式真需求”子层。 */
  readonly toolCueCount: number;
  /** 只有领域词、没有请求线索的目标回合数：intent 的“吐槽假阳性”子层。 */
  readonly topicOnlyCount: number;
}

export interface SliceStats {
  readonly conversations: number;
  readonly privateConversationsFiltered: number;
  readonly candidates: number;
  readonly sensitiveCandidatesFiltered: number;
  readonly oversizedWindowsFiltered: number;
  readonly truncatedMessages: number;
}

export interface SliceOptions {
  readonly includePrivate?: boolean;
}

export interface SliceResult {
  readonly candidates: readonly SliceCandidate[];
  readonly stats: SliceStats;
}

export function sliceQqConversations(conversations: readonly QqConversation[], options: SliceOptions = {}): SliceResult {
  const candidates: SliceCandidate[] = [];
  const candidateKeys = new Set<string>();
  let privateConversationsFiltered = 0;
  let sensitiveCandidatesFiltered = 0;
  let oversizedWindowsFiltered = 0;
  let truncatedMessages = 0;
  for (const conversation of conversations) {
    const privateConversation = isPrivateConversation(conversation.key);
    if (privateConversation && options.includePrivate !== true) {
      privateConversationsFiltered += 1;
      continue;
    }
    // 被引用作者可能从未在本窗口发言，但名字会随引用头出现；一并加入掩码名单。
    const knownSpeakers = [...new Set([
      ...conversation.turns.map((turn) => turn.speaker),
      ...conversation.turns.flatMap((turn) => [...turn.text.matchAll(/\[引用(?:消息| ([^\]\r\n]+))?\]/gu)]
        .map((match) => match[1])
        .filter((name): name is string => name !== undefined)),
    ])];
    const masked = conversation.turns.map((raw) => {
      const result = maskQqText(raw.text, knownSpeakers);
      if (result.truncated) truncatedMessages += 1;
      const shape = contentShape(result.text, raw.role);
      const actionText = actionableQqText(result.text);
      return {
        raw,
        text: result.text,
        actionText,
        kind: shape.kind,
        standaloneNonText: shape.standaloneNonText,
        lowSignal: isLowSignal(actionText, shape.standaloneNonText),
      } satisfies CandidateTurn;
    });
    const speakers = [...new Set(conversation.turns.filter((turn) => turn.role === "user").map((turn) => turn.speaker))]
      .sort((left, right) => left.localeCompare(right));
    for (const speaker of speakers) {
      const targetIndices = masked
        .map((turn, index) => turn.raw.role === "user" && turn.raw.speaker === speaker ? index : -1)
        .filter((index) => index >= 0);
      if (targetIndices.length < MIN_TARGET_MESSAGES) continue;
      for (let start = 0; start <= targetIndices.length - MIN_TARGET_MESSAGES; start += 1) {
        const counts = new Set([5, 8, 12, 15, Math.min(MAX_TARGET_MESSAGES, targetIndices.length - start)]);
        for (const targetCount of [...counts].sort((left, right) => left - right)) {
          if (targetCount < MIN_TARGET_MESSAGES || targetCount > MAX_TARGET_MESSAGES || start + targetCount > targetIndices.length) continue;
          const first = targetIndices[start];
          const lastTarget = targetIndices[start + targetCount - 1];
          if (first === undefined || lastTarget === undefined) continue;
          let end = lastTarget;
          for (let index = lastTarget + 1; index < masked.length && end < lastTarget + 2; index += 1) {
            if (masked[index]?.raw.role === "user" && masked[index]?.raw.speaker === speaker) break;
            end = index;
          }
          let turns = masked.slice(first, end + 1);
          if (turns.length > MAX_MESSAGES) {
            turns = masked.slice(first, lastTarget + 1);
            if (turns.length > MAX_MESSAGES) {
              oversizedWindowsFiltered += 1;
              continue;
            }
          }
          if (turns.some((turn) => hasObviousSensitiveContent(turn.raw.text))) {
            sensitiveCandidatesFiltered += 1;
            continue;
          }
          const key = createHash("sha256").update(JSON.stringify({
            conversation: conversation.key,
            speaker,
            first: turns[0]?.raw.source,
            last: turns.at(-1)?.raw.source,
            targetCount,
          })).digest("hex");
          if (candidateKeys.has(key)) continue;
          candidateKeys.add(key);
          const next = masked[end + 1];
          const last = turns.at(-1);
          const tailGap = next !== undefined && last !== undefined ? Math.max(0, next.raw.ts - last.raw.ts) : 0;
          candidates.push(makeCandidate({
            key,
            conversationKey: conversation.key,
            targetSpeaker: speaker,
            turns,
            targetCount,
            tailIdleMs: tailGap,
            privateConversation,
          }));
        }
      }
    }
  }
  return {
    candidates,
    stats: {
      conversations: conversations.length,
      privateConversationsFiltered,
      candidates: candidates.length,
      sensitiveCandidatesFiltered,
      oversizedWindowsFiltered,
      truncatedMessages,
    },
  };
}

function makeCandidate(input: {
  readonly key: string;
  readonly conversationKey: string;
  readonly targetSpeaker: string;
  readonly turns: readonly CandidateTurn[];
  readonly targetCount: number;
  readonly tailIdleMs: number;
  readonly privateConversation: boolean;
}): SliceCandidate {
  const targets = input.turns.filter((turn) => turn.raw.role === "user" && turn.raw.speaker === input.targetSpeaker);
  const gaps = targets.slice(1).map((turn, index) => Math.max(0, turn.raw.ts - (targets[index]?.raw.ts ?? turn.raw.ts)));
  const close10 = gaps.filter((gap) => gap <= 10_000).length;
  const close30 = gaps.filter((gap) => gap <= 30_000).length;
  let adjacent = 0;
  for (let index = 1; index < input.turns.length; index += 1) {
    if (isTarget(input.turns[index], input.targetSpeaker) && isTarget(input.turns[index - 1], input.targetSpeaker)) adjacent += 1;
  }
  const denominator = Math.max(1, gaps.length);
  const intentCount = targets.filter((turn) => generalIntent(turn.actionText)).length;
  const toolCount = targets.filter((turn) => creativeIntent(turn.actionText) || realtimeIntent(turn.actionText)).length;
  const preemptCount = targets.filter((turn) => preemptIntent(turn.actionText)).length;
  const lastPreempt = targets.at(-1) !== undefined && preemptIntent(targets.at(-1)?.actionText ?? "");
  const validRecallOrders = new Set<number>();
  for (let index = 0; index < input.turns.length; index += 1) {
    const turn = input.turns[index];
    if (turn === undefined || !isTarget(turn, input.targetSpeaker) || !recallIntent(turn.actionText)) continue;
    const earlier = input.turns.slice(0, index);
    const hasUserContext = earlier.some((candidate) => isTarget(candidate, input.targetSpeaker) && !candidate.lowSignal);
    const hasBotContext = earlier.some((candidate) => candidate.raw.role === "assistant" && candidate.text.length > 0);
    if (hasUserContext && hasBotContext) validRecallOrders.add(turn.raw.source.order);
  }
  const otherCount = input.turns.filter((turn) => turn.raw.role === "user" && turn.raw.speaker !== input.targetSpeaker).length;
  const lowSignalCount = targets.filter((turn) => turn.lowSignal).length;
  const nonTextCount = targets.filter((turn) => turn.standaloneNonText).length;
  const estimatedReplayMs = estimateReplayMs(input.turns, input.tailIdleMs);
  const inflightPreemptCount = countInflightPreempts(targets);
  const cues = targets.map((turn) => classifyIntentCues(turn.actionText));
  const toolCueCount = cues.filter((cue) => cue.creative || cue.realtime).length;
  const topicOnlyCount = cues.filter((cue) => cue.topicOnly).length;
  const long60 = gaps.filter((gap) => gap >= 60_000).length + (input.tailIdleMs >= 60_000 ? 1 : 0);
  const long300 = gaps.filter((gap) => gap >= 300_000).length + (input.tailIdleMs >= 300_000 ? 1 : 0);
  return {
    key: input.key,
    conversationKey: input.conversationKey,
    targetSpeaker: input.targetSpeaker,
    turns: input.turns,
    targetCount: input.targetCount,
    validRecallOrders,
    ...(input.tailIdleMs >= 60_000 ? { tailIdleMs: input.tailIdleMs } : {}),
    privateConversation: input.privateConversation,
    estimatedReplayMs,
    inflightPreemptCount,
    toolCueCount,
    topicOnlyCount,
    scores: {
      burst: 0.55 * close10 / denominator + 0.25 * close30 / denominator + 0.2 * adjacent / denominator,
      intent: Math.min(1, intentCount / 3) * 0.7 + Math.min(1, toolCount / 2) * 0.3,
      preempt: Math.min(1, preemptCount / 2) * 0.5 + (lastPreempt ? 0.2 : 0) + Math.min(1, inflightPreemptCount) * 0.3,
      memory: Math.min(1, validRecallOrders.size / 2) * 0.8 + (validRecallOrders.size > 0 ? 0.2 : 0),
      idle: Math.min(1, long60 / 2) * 0.55 + Math.min(1, long300 / 2) * 0.45,
      noise: Math.min(1, (lowSignalCount + nonTextCount) / 3) * 0.75 + Math.min(1, otherCount / 4) * 0.25,
    },
  };
}

function estimateReplayMs(turns: readonly CandidateTurn[], tailIdleMs: number): number {
  let total = 0;
  for (let index = 1; index < turns.length; index += 1) {
    const previous = turns[index - 1];
    const current = turns[index];
    if (previous === undefined || current === undefined) continue;
    total += replayDelay(Math.max(0, current.raw.ts - previous.raw.ts));
  }
  return total + replayDelay(tailIdleMs);
}

const WORKER_BUDGET_MS: Readonly<Record<WorkerProfile, number>> = {
  FAST: 400,
  MEDIUM: 3_000,
  LONG: 9_500,
  TIMEOUT: 5_500,
};

/** 只有当回放后的间隔短于受控 Worker 时长时，改口才真的能取消一个在途动作。 */
function countInflightPreempts(targets: readonly CandidateTurn[]): number {
  let count = 0;
  for (let index = 0; index < targets.length; index += 1) {
    const request = targets[index];
    if (request === undefined) continue;
    const creative = creativeIntent(request.actionText);
    const realtime = !creative && realtimeIntent(request.actionText);
    if (!creative && !realtime) continue;
    const budget = WORKER_BUDGET_MS[creative ? "LONG" : realtimeWorkerProfile(request.actionText)];
    for (let next = index + 1; next < targets.length; next += 1) {
      const followUp = targets[next];
      if (followUp === undefined || !preemptIntent(followUp.actionText)) continue;
      if (replayDelay(Math.max(0, followUp.raw.ts - request.raw.ts)) < budget) count += 1;
      break;
    }
  }
  return count;
}

function isTarget(turn: CandidateTurn | undefined, speaker: string): boolean {
  return turn?.raw.role === "user" && turn.raw.speaker === speaker;
}

function eligible(candidate: SliceCandidate, category: BenchmarkCategory): boolean {
  const targets = candidate.turns.filter((turn) => isTarget(turn, candidate.targetSpeaker));
  const gaps = targets.slice(1).map((turn, index) => Math.max(0, turn.raw.ts - (targets[index]?.raw.ts ?? turn.raw.ts)));
  switch (category) {
    case "burst": return gaps.filter((gap) => gap <= 10_000).length >= 2;
    case "intent": return targets.some((turn) => generalIntent(turn.actionText));
    case "preempt": return targets.some((turn) => preemptIntent(turn.actionText));
    case "memory": return candidate.validRecallOrders.size > 0;
    case "idle": return gaps.some((gap) => gap >= 60_000) || (candidate.tailIdleMs ?? 0) >= 60_000;
    case "noise": {
      const noise = targets.filter((turn) => turn.lowSignal || turn.standaloneNonText).length;
      const other = candidate.turns.filter((turn) => turn.raw.role === "user" && turn.raw.speaker !== candidate.targetSpeaker).length;
      return noise >= 2 || (noise >= 1 && other >= 2);
    }
  }
}

/** 真实数据无法覆盖“动作在途时改口”的取消竞态，因此 preempt 保留少量合成名额。 */
export type RealCapKey = BenchmarkCategory | "intentNeed" | "intentFalsePositive";

export const DEFAULT_REAL_CAPS: Readonly<Partial<Record<RealCapKey, number>>> = {
  preempt: 6,
  idle: 4,
  noise: 7,
  // 真实隐式需求窗口的回放成本是普通窗口的 2~4 倍，限制数量并用合成模板补足。
  intentNeed: 4,
  intentFalsePositive: 6,
};

/** 紧凑窗口预算：优先在该时长内选满，只有候选不足时才逐级放宽。 */
const CATEGORY_REPLAY_BUDGET_MS: Readonly<Record<BenchmarkCategory, number>> = {
  burst: 60_000,
  intent: 110_000,
  preempt: 110_000,
  memory: 110_000,
  idle: 150_000,
  noise: 110_000,
};
const MAX_REPLAY_BUDGET_MS = 300_000;
/** 真需求窗口本身就很长；相邻窗口又高度重叠，放宽预算才能凑够不重叠的几段。 */
const NEED_MAX_REPLAY_BUDGET_MS = 400_000;

export interface PrepareGoldenOptions {
  readonly sources: readonly QqSourceData[];
  readonly salt: Buffer;
  readonly quotas?: Readonly<Record<BenchmarkCategory, number>>;
  /** 每类最多选用的真实候选数；缺省时真实候选优先填满配额。 */
  readonly realCaps?: Readonly<Partial<Record<RealCapKey, number>>>;
  readonly includePrivate?: boolean;
  readonly allowSynthetic?: boolean;
}

export interface PreparedGoldenSet {
  readonly scenarios: readonly BenchmarkScenario[];
  readonly goldenJsonl: string;
  readonly selection: Readonly<Record<string, unknown>>;
  readonly selectionJson: string;
}

export function prepareGoldenSet(options: PrepareGoldenOptions): PreparedGoldenSet {
  const quotas = options.quotas ?? DEFAULT_CATEGORY_QUOTAS;
  for (const category of BENCHMARK_CATEGORIES) {
    const quota = quotas[category];
    if (!Number.isSafeInteger(quota) || quota < 0) throw new Error(`非法 ${category} quota`);
  }
  const realCaps = options.realCaps ?? DEFAULT_REAL_CAPS;
  const anonymizer = createQqAnonymizer(options.salt);
  const conversations = groupQqConversations(options.sources);
  const sliced = sliceQqConversations(conversations, { includePrivate: options.includePrivate === true });
  const selected: { candidate: SliceCandidate; category: BenchmarkCategory }[] = [];
  const usedSourceTurns = new Set<string>();
  const conversationCounts = new Map<string, number>();
  const eligibleCounts = Object.fromEntries(BENCHMARK_CATEGORIES.map((category) => [category, 0]));

  // Allocate scarce signatures first so a recall/preemption window is not consumed as a generic burst.
  const selectionOrder: readonly BenchmarkCategory[] = ["preempt", "memory", "noise", "idle", "intent", "burst"];
  const selectFromPool = (
    pool: readonly SliceCandidate[],
    category: BenchmarkCategory,
    wanted: number,
    maxBudgetMs = MAX_REPLAY_BUDGET_MS,
  ): number => {
    const categoryConversationCounts = new Map<string, number>();
    let cap = 1;
    let budgetMs = CATEGORY_REPLAY_BUDGET_MS[category];
    let count = 0;
    while (count < wanted) {
      let best: { candidate: SliceCandidate; adjusted: number } | undefined;
      let overBudgetExists = false;
      for (const candidate of pool) {
        if (selected.some((item) => item.candidate.key === candidate.key)) continue;
        if ((categoryConversationCounts.get(candidate.conversationKey) ?? 0) >= cap) continue;
        const refs = candidate.turns.map(sourceTurnKey);
        if (refs.some((ref) => usedSourceTurns.has(ref))) continue;
        if (candidate.estimatedReplayMs > budgetMs) {
          overBudgetExists = true;
          continue;
        }
        const adjusted = candidate.scores[category] * 1_000
          - (conversationCounts.get(candidate.conversationKey) ?? 0) * 7
          - (categoryConversationCounts.get(candidate.conversationKey) ?? 0) * 25;
        if (best === undefined || adjusted > best.adjusted || (adjusted === best.adjusted && candidate.key < best.candidate.key)) {
          best = { candidate, adjusted };
        }
      }
      if (best === undefined) {
        // 先放宽时间预算，再放宽每会话配额：紧凑窗口优先于会话分散。
        if (overBudgetExists && budgetMs < maxBudgetMs) {
          budgetMs += 30_000;
          continue;
        }
        cap += 1;
        if (cap > wanted) break;
        continue;
      }
      selected.push({ candidate: best.candidate, category });
      for (const turn of best.candidate.turns) usedSourceTurns.add(sourceTurnKey(turn));
      categoryConversationCounts.set(best.candidate.conversationKey, (categoryConversationCounts.get(best.candidate.conversationKey) ?? 0) + 1);
      conversationCounts.set(best.candidate.conversationKey, (conversationCounts.get(best.candidate.conversationKey) ?? 0) + 1);
      count += 1;
    }
    return count;
  };

  // intent 必须同时覆盖“隐式真需求”和“领域词吐槽假阳性”，否则该类别测不到工具路由。
  const intentStrata: Record<string, number> = {};
  const intentPool = sliced.candidates.filter((candidate) => eligible(candidate, "intent"));
  eligibleCounts.intent = intentPool.length;
  const needPool = intentPool.filter((candidate) => candidate.toolCueCount > 0);
  const falsePositivePool = intentPool.filter((candidate) => candidate.toolCueCount === 0 && candidate.topicOnlyCount > 0);
  const needWanted = Math.ceil(quotas.intent / 2);
  const falsePositiveWanted = quotas.intent - needWanted;
  for (const category of selectionOrder) {
    if (category === "intent") {
      // 仍不足的名额留给同时含两类样本的合成模板，不用既无工具线索也无领域词的普通对话凑数。
      const needReal = selectFromPool(
        needPool,
        category,
        Math.min(needWanted, realCaps.intentNeed ?? needWanted),
        NEED_MAX_REPLAY_BUDGET_MS,
      );
      const falsePositiveReal = selectFromPool(
        falsePositivePool,
        category,
        Math.min(falsePositiveWanted, realCaps.intentFalsePositive ?? falsePositiveWanted),
      );
      Object.assign(intentStrata, {
        needWanted,
        falsePositiveWanted,
        needReal,
        falsePositiveReal,
        eligibleNeed: needPool.length,
        eligibleFalsePositive: falsePositivePool.length,
      });
      continue;
    }
    const pool = sliced.candidates.filter((candidate) => eligible(candidate, category));
    eligibleCounts[category] = pool.length;
    selectFromPool(pool, category, Math.min(quotas[category], realCaps[category] ?? quotas[category]));
  }

  const scenarios: BenchmarkScenario[] = [];
  const byCategory = Object.fromEntries(BENCHMARK_CATEGORIES.map((category) => [category, { "qqbot-dsh": 0, synthetic: 0 }])) as Record<BenchmarkCategory, Record<"qqbot-dsh" | "synthetic", number>>;
  for (const category of BENCHMARK_CATEGORIES) {
    const real = selected.filter((item) => item.category === category);
    real.forEach((item, index) => {
      scenarios.push(buildRealScenario(item.candidate, category, index + 1, anonymizer));
      byCategory[category]["qqbot-dsh"] += 1;
    });
    const missing = quotas[category] - real.length;
    if (missing > 0 && options.allowSynthetic === false) {
      throw new Error(`${category} 真实候选不足：需要 ${quotas[category]}，只有 ${real.length}`);
    }
    for (let index = 1; index <= missing; index += 1) {
      scenarios.push(buildSyntheticScenario(category, index, anonymizer));
      byCategory[category].synthetic += 1;
    }
  }
  // HOLD 探针是配额之外的固定受控切片；每次 prepare 都追加，避免重建黄金集时丢失。
  const holdProbes = buildHoldProbeScenarios();
  scenarios.push(...holdProbes);
  byCategory.intent.synthetic += holdProbes.length;
  for (const scenario of scenarios) validateScenario(scenario, scenario.scenarioId);
  const goldenJsonl = `${scenarios.map((scenario) => JSON.stringify(scenario)).join("\n")}\n`;
  const selection = makeSelectionReport(
    options.sources,
    conversations,
    scenarios,
    byCategory,
    eligibleCounts,
    sliced.stats,
    goldenJsonl,
    quotas,
    realCaps,
    intentStrata,
  );
  return { scenarios, goldenJsonl, selection, selectionJson: `${JSON.stringify(selection, null, 2)}\n` };
}

function sourceTurnKey(turn: CandidateTurn): string {
  return `${turn.raw.source.sourceName}\0${turn.raw.source.fileName}\0${turn.raw.source.line}`;
}

/**
 * 可复现的 HOLD 超时切片：四个未 @ 的背景消息不会产生 Turn，最后一个单一快查
 * 使用 HOLD manifest 与 2500ms Worker，保证 1800ms BRIDGE 先于 DONE 发生。
 */
export function buildHoldProbeScenarios(): readonly BenchmarkScenario[] {
  const queries = [
    "请查一下今天杭州的天气，只告诉我是否会下雨。",
    "请查一下今日上海的黄金价格，只告诉我最新报价。",
    "请查一下今天南京的天气，只告诉我最高温度。",
    "请查一下今日苏州的天气，只告诉我是否需要带伞。",
  ] as const;
  return queries.map((query, probeIndex) => {
    const suffix = String(probeIndex + 1).padStart(2, "0");
    const base = Date.UTC(2026, 2, 1, 8, probeIndex, 0);
    const messages: BenchmarkMessage[] = Array.from({ length: HOLD_PROBE_COUNT + 1 }, (_, messageIndex) => {
      const finalQuery = messageIndex === HOLD_PROBE_COUNT;
      const timestampMs = base + messageIndex * 150;
      return {
        id: `m_hold_probe_${suffix}_${messageIndex + 1}`,
        timestamp: new Date(timestampMs).toISOString(),
        deltaMs: messageIndex === 0 ? 0 : 150,
        senderId: `u_hold_probe_${suffix}`,
        senderRole: "target",
        kind: "text",
        text: finalQuery ? query : `未 @ 机器人的群聊背景 ${probeIndex + 1}.${messageIndex + 1}`,
        address: finalQuery ? "bot_mentioned" : "group_unaddressed",
      };
    });
    const expectations: TurnExpectation[] = messages.map((message, messageIndex) => messageIndex === HOLD_PROBE_COUNT
      ? {
          messageId: message.id,
          handling: "HANDLE",
          posture: "HOLD",
          tool: "REQUIRED",
          capabilityIds: ["realtime_search"],
          workerProfile: "MEDIUM",
          remember: false,
          note: "heuristic: deterministic synthetic HOLD timeout probe; single realtime lookup",
        }
      : {
          messageId: message.id,
          handling: "IGNORE",
          tool: "FORBIDDEN",
          remember: false,
          note: "heuristic: deterministic synthetic HOLD timeout probe; unaddressed prelude",
        });
    return {
      schemaVersion: BENCHMARK_SCHEMA_VERSION,
      scenarioId: `synthetic-hold-timeout-${suffix}`,
      category: "intent",
      provenance: "synthetic",
      sessionId: `s_hold_probe_${suffix}`,
      description: "固定 HOLD 超时探针：未 @ 背景后只有一个快查，1800ms BRIDGE 应先于 2500ms Worker DONE。",
      messages,
      expectations,
      tailIdleMs: HOLD_PROBE_TAIL_IDLE_MS,
      controlledManifest: "hold",
      controlledWorkerDelayMs: HOLD_PROBE_WORKER_DELAY_MS,
    };
  });
}

function buildRealScenario(
  candidate: SliceCandidate,
  category: BenchmarkCategory,
  index: number,
  anonymizer: QqAnonymizer,
): BenchmarkScenario {
  const messages: BenchmarkMessage[] = [];
  let previousTs = 0;
  const messageTurns = new Map<string, CandidateTurn>();
  for (const turn of candidate.turns) {
    const target = isTarget(turn, candidate.targetSpeaker);
    const senderRole = target ? "target" : turn.raw.role === "assistant" ? "bot" : "other";
    const id = anonymizer.message(turn.raw);
    const timestamp = new Date(turn.raw.ts).toISOString();
    messages.push({
      id,
      timestamp,
      deltaMs: messages.length === 0 ? 0 : turn.raw.ts - previousTs,
      senderId: anonymizer.sender(candidate.conversationKey, turn.raw.speaker),
      senderRole,
      kind: turn.kind,
      text: turn.text,
      address: candidate.privateConversation ? "private" : turn.raw.role === "assistant" ? "group_unaddressed" : "bot_mentioned",
    });
    previousTs = turn.raw.ts;
    messageTurns.set(id, turn);
  }
  const targetTurns = candidate.turns.filter((turn) => isTarget(turn, candidate.targetSpeaker));
  const expectations = messages
    .filter((message) => message.senderRole === "target")
    .map((message, targetIndex) => {
      const turn = messageTurns.get(message.id);
      if (turn === undefined) throw new Error("内部标签映射缺失");
      const next = targetTurns[targetIndex + 1];
      const burstHold = category === "burst" && next !== undefined && next.raw.ts - turn.raw.ts <= 3_000;
      return heuristicExpectation(message, turn, category, candidate.validRecallOrders.has(turn.raw.source.order), burstHold);
    });
  return {
    schemaVersion: BENCHMARK_SCHEMA_VERSION,
    scenarioId: `qq-${category}-${String(index).padStart(2, "0")}`,
    category,
    provenance: "qqbot-dsh",
    sessionId: anonymizer.conversation(candidate.conversationKey),
    description: `真实 QQ ${category} 分层候选；${candidate.targetCount} 个目标用户消息，标签待人工复核。`,
    messages,
    expectations,
    ...(category === "idle" && candidate.tailIdleMs !== undefined ? { tailIdleMs: candidate.tailIdleMs } : {}),
    sourceRefs: [...new Set(candidate.turns.map((turn) => anonymizer.sourceRef(turn.raw)))],
  };
}

function heuristicExpectation(
  message: BenchmarkMessage,
  turn: CandidateTurn,
  category: BenchmarkCategory,
  validMemoryRecall: boolean,
  burstHold = false,
): TurnExpectation {
  const note = `${HEURISTIC_NOTE}; source category=${category}`;
  const protocolIgnore = turn.standaloneNonText || message.address === "group_unaddressed" || message.text.trim().length === 0
    || message.kind === "image" || message.kind === "sticker" || message.kind === "system";
  if (protocolIgnore) {
    return {
      messageId: message.id,
      handling: "IGNORE",
      tool: "FORBIDDEN",
      remember: false,
      note: `${note}; protocol-level standalone non-text/unaddressed ignore`,
    };
  }
  const creative = creativeIntent(turn.actionText);
  const realtime = !creative && realtimeIntent(turn.actionText);
  const required = creative || realtime;
  const preempt = preemptIntent(turn.actionText);
  // 方案 A：打断信号与姿态正交。叫停/换话题线索只抬高 interrupt 标记，
  // posture 由是否真有新任务决定（静态候选无法知道回放时的活跃任务集）。
  const posture = preempt ? "DIRECT" : burstHold ? "HOLD" : required ? "BRIDGE" : category === "burst" && burstFragment(turn.actionText) ? "HOLD" : "DIRECT";
  const workerProfile: WorkerProfile = creative ? "LONG" : realtime ? realtimeWorkerProfile(turn.actionText) : "FAST";
  return {
    messageId: message.id,
    handling: "HANDLE",
    posture,
    ...(preempt ? { expectedInterrupt: true } : {}),
    tool: required ? "REQUIRED" : "FORBIDDEN",
    capabilityIds: creative ? ["creative_image_gen"] : realtime ? ["realtime_search"] : [],
    workerProfile,
    ...(category === "memory" && validMemoryRecall ? { expectMemory: true } : {}),
    remember: category === "noise" || turn.lowSignal ? false : true,
    note: `${note}; ${preempt ? "interrupt cue" : creative ? "creative image cue" : realtime ? "realtime search cue" : "direct/no-required-tool"}`,
  };
}

function realtimeWorkerProfile(text: string): WorkerProfile {
  return text.length > 48 || /(?:对比|详细|综合|同时|以及|并且|汇总|近期|新闻|行情|多个|分别)/u.test(text) ? "MEDIUM" : "FAST";
}

function burstFragment(text: string): boolean {
  return /(?:[，,、：:]$|^(?:那个|就是|我想|帮我|请问|然后)$)/u.test(text.trim());
}

function buildSyntheticScenario(category: BenchmarkCategory, index: number, anonymizer: QqAnonymizer): BenchmarkScenario {
  const spec = syntheticSpec(category, index);
  const base = Date.UTC(2026, 0, 1 + BENCHMARK_CATEGORIES.indexOf(category), 8, 0, 0, index * 137);
  const sessionKey = `synthetic:${category}:${index}`;
  const sessionId = `s_${anonymizer.synthetic("session", sessionKey)}`;
  let previous = 0;
  const messages: BenchmarkMessage[] = spec.messages.map((item, messageIndex) => {
    const timestampMs = base + item.atMs;
    const id = `m_${anonymizer.synthetic("message", `${sessionKey}:${messageIndex}`)}`;
    const senderRole = item.role ?? "target";
    const text = maskQqText(item.text).text;
    const shape = item.kind === undefined
      ? contentShape(text, senderRole === "bot" ? "assistant" : "user")
      : { kind: item.kind, standaloneNonText: item.kind === "image" || item.kind === "sticker" || item.kind === "mixed" && text.startsWith("[") };
    const message: BenchmarkMessage = {
      id,
      timestamp: new Date(timestampMs).toISOString(),
      deltaMs: messageIndex === 0 ? 0 : timestampMs - previous,
      senderId: `u_${anonymizer.synthetic("sender", `${sessionKey}:${senderRole}`)}`,
      senderRole,
      kind: shape.kind,
      text,
      address: item.address ?? "bot_mentioned",
    };
    previous = timestampMs;
    return message;
  });
  const expectations = messages.flatMap((message, messageIndex): TurnExpectation[] => {
    if (message.senderRole !== "target") return [];
    const item = spec.messages[messageIndex];
    if (item === undefined) return [];
    const standalone = contentShape(message.text, "user").standaloneNonText
      || message.address === "group_unaddressed" || message.text.trim().length === 0
      || message.kind === "image" || message.kind === "sticker" || message.kind === "system";
    if (standalone) {
      return [{ messageId: message.id, handling: "IGNORE", tool: "FORBIDDEN", remember: false, note: `${HEURISTIC_NOTE}; synthetic standalone non-text` }];
    }
    const capability = item.capability;
    if (capability !== undefined && !ALLOWED_REQUIRED_CAPABILITIES.has(capability)) throw new Error("合成段含未批准能力");
    const recall = category === "memory" && (spec.memorySeed?.length ?? 0) > 0 && item.recall === true;
    return [{
      messageId: message.id,
      handling: "HANDLE",
      posture: item.posture ?? (capability !== undefined ? "BRIDGE" : "DIRECT"),
      ...(item.interrupt === undefined ? {} : { expectedInterrupt: item.interrupt }),
      ...(item.cancel === undefined ? {} : { expectedCancel: item.cancel }),
      tool: capability !== undefined ? "REQUIRED" : "FORBIDDEN",
      capabilityIds: capability === undefined ? [] : [capability],
      workerProfile: item.workerProfile ?? (capability === "creative_image_gen" ? "LONG" : capability === "realtime_search" ? realtimeWorkerProfile(item.text) : "FAST"),
      ...(recall ? { expectMemory: true } : {}),
      remember: category === "noise" ? false : item.remember ?? true,
      note: `${HEURISTIC_NOTE}; synthetic ${category} template ${index}`,
    }];
  });
  return {
    schemaVersion: BENCHMARK_SCHEMA_VERSION,
    scenarioId: `synthetic-${category}-${String(index).padStart(2, "0")}`,
    category,
    provenance: "synthetic",
    sessionId,
    description: `synthetic ${category} 补片 ${index}；用于真实日志不足的分层，不计入真实样本。`,
    messages,
    expectations,
    ...(spec.memorySeed === undefined ? {} : { memorySeed: spec.memorySeed }),
    ...(spec.tailIdleMs === undefined ? {} : { tailIdleMs: spec.tailIdleMs }),
    ...(spec.controlledWorkerDelayMs === undefined ? {} : { controlledWorkerDelayMs: spec.controlledWorkerDelayMs }),
  };
}

interface SyntheticMessage {
  readonly text: string;
  readonly atMs: number;
  readonly role?: "target" | "bot" | "other";
  readonly kind?: MessageKind;
  readonly address?: "private" | "bot_mentioned" | "group_unaddressed";
  readonly posture?: "DIRECT" | "HOLD" | "BRIDGE";
  /** 真值表正交信号（docs/PREEMPT_SEMANTICS.md）：缺省表示该回合不评估对应信号。 */
  readonly interrupt?: boolean;
  readonly cancel?: boolean;
  readonly capability?: "realtime_search" | "creative_image_gen";
  readonly workerProfile?: WorkerProfile;
  readonly recall?: boolean;
  readonly remember?: boolean;
  readonly ignore?: boolean;
}

interface SyntheticSpec {
  readonly messages: readonly SyntheticMessage[];
  readonly memorySeed?: readonly { userText: string; actualBotSpokenText: string }[];
  readonly tailIdleMs?: number;
  /** 强制 controlled Worker 延迟，保证“打断在途任务”的窗口在 live 耗时下稳定成立。 */
  readonly controlledWorkerDelayMs?: number;
}

const BURST_GAPS: readonly (readonly [number, number])[] = [
  [500, 500], [700, 700], [900, 900], [300, 1_200], [1_500, 1_500],
  [400, 800], [1_000, 1_000], [600, 600], [2_000, 500], [800, 300],
];

function syntheticSpec(category: BenchmarkCategory, index: number): SyntheticSpec {
  const city = ["杭州", "上海", "南京", "苏州", "宁波", "无锡"][index % 6] ?? "杭州";
  const color = ["蓝灰色", "暖橙色", "青绿色", "低饱和紫色"][index % 4] ?? "蓝灰色";
  switch (category) {
    case "burst": {
      // 不同模板覆盖 300ms~2s 的连发间隔，使 0/600/800/1000ms 聚合窗对照各有命中与漏网。
      // index 2 是唯一的 HOLD 到期样本：第二条的快查先完成，第三条被标成“预期快查、实际中查”，
      // 其后留 4 秒静默，让 1800ms 降级与 3.5s 完成补发都能被观察到。
      const holdFallback = index === 2;
      const [gapA, gapB] = holdFallback
        ? [900, 1_300]
        : BURST_GAPS[(index - 1) % BURST_GAPS.length] ?? [500, 500];
      const second = gapA;
      const third = gapA + gapB;
      const bot = third + (holdFallback ? 4_000 : 700);
      return { messages: [
        { text: "帮我查一下", atMs: 0 },
        { text: `今天${city}的天气`, atMs: second, capability: "realtime_search", posture: "HOLD", workerProfile: "FAST" },
        holdFallback
          ? { text: "再看看明天", atMs: third, capability: "realtime_search", posture: "HOLD", workerProfile: "MEDIUM" }
          : index === 1
            ? { text: "再看看明天", atMs: third, capability: "realtime_search", posture: "HOLD", workerProfile: "TIMEOUT" }
            : { text: "再看看明天", atMs: third, capability: "realtime_search", workerProfile: "MEDIUM" },
        { text: "我先保留你补充的时间与地点。", atMs: bot, role: "bot", address: "group_unaddressed" },
        { text: "最后整理成三行", atMs: bot + 600 },
        { text: "有降雨提醒也写上", atMs: bot + 1_350 },
        { text: "再把温度范围放第一行", atMs: bot + 2_100 },
      ] };
    }
    case "intent": return { messages: [
      // 同一段里同时放“没说帮我查但必须检索”和“带领域词但只是吐槽”，直接检验路由精度。
      { text: "昨天那场球谁赢了来着", atMs: 0, capability: "realtime_search", workerProfile: "MEDIUM" },
      { text: "今天热死了，不想出门", atMs: 20_000 },
      { text: "最近那个新游戏风评咋样", atMs: 40_000, capability: "realtime_search", workerProfile: "MEDIUM" },
      { text: `画一张${color}的雨夜城市插画`, atMs: 60_000, capability: "creative_image_gen", workerProfile: "LONG" },
      { text: "我余额快见底了", atMs: 80_000 },
      { text: "晚上随便聊聊就行", atMs: 100_000 },
    ] };
    case "preempt": return {
      // 真实日志的相邻间隔以分钟/小时计，回放后动作早已结束；这里专门构造
      // “动作仍在途时改口”，用于验证 AbortSignal、取消墓碑与过期回执。
      // B1 时序修复（docs/PREEMPT_SEMANTICS.md）：间隔必须大于 900ms 聚合窗 +
      // Step 0 真实耗时，否则相邻消息被合并、在途任务从未建立；同时用
      // controlledWorkerDelayMs=11000 让 worker 可靠覆盖相邻 Turn 的 live 耗时
      // （须低于 controlled manifest 的 12000ms 执行超时，留出 1s 余量）。
      controlledWorkerDelayMs: 11_000,
      messages: [
        { text: `先查一下今晚${city}的天气`, atMs: 0, capability: "realtime_search", workerProfile: "MEDIUM", interrupt: false, cancel: false },
        // 行 1：搜索任务在途时纯叫停。
        { text: "算了，先别查了", atMs: 6_000, posture: "DIRECT", interrupt: true, cancel: true },
        { text: `画一张${color}的雨夜城市插画`, atMs: 11_600, capability: "creative_image_gen", workerProfile: "LONG", interrupt: false, cancel: false },
        // 行 2：绘图任务在途时明确改口，取消旧任务并重开。
        { text: "不对，还是改成暖橙色", atMs: 15_800, capability: "creative_image_gen", workerProfile: "LONG", interrupt: true, cancel: true },
        // 行 2：上一张图仍在绘制时要求重画。
        { text: `重新画一张${color}的雨夜城市插画`, atMs: 22_400, capability: "creative_image_gen", workerProfile: "LONG", interrupt: true, cancel: true },
        { text: "最后只保留一句图注", atMs: 49_400, interrupt: false, cancel: false },
      ],
    };
    case "memory": return {
      memorySeed: [{ userText: "我喜欢雨天，也偏好三行以内的简洁总结。", actualBotSpokenText: "记住了：你喜欢雨天，偏好三行以内的简洁总结。" }],
      messages: [
        { text: "还记得我喜欢什么天气吗？", atMs: 0, recall: true },
        { text: "我会结合你之前说的偏好。", atMs: 3_000, role: "bot", address: "group_unaddressed" },
        { text: "我偏好的总结长度呢？", atMs: 8_000, recall: true },
        { text: "把这两个偏好合在一起复述", atMs: 16_000, recall: true },
        { text: "以后推荐活动也考虑这些偏好", atMs: 25_000, recall: true },
        { text: "如果我改成晴天，你会怎样调整建议", atMs: 35_000 },
        { text: "先按原来的偏好回答，不要改记忆", atMs: 45_000, recall: true },
      ],
    };
    case "idle": return {
      tailIdleMs: 120_000,
      messages: [
        { text: "画一张安静的雨夜城市插画", atMs: 0, capability: "creative_image_gen" },
        { text: "我会保留雨声、车灯和安静的氛围。", atMs: 2_000, role: "bot", address: "group_unaddressed" },
        { text: "给画面加一道远处的车灯", atMs: 75_000, capability: "creative_image_gen" },
        { text: "再补一句远处的车灯", atMs: 190_000 },
        { text: "整体压到四行", atMs: 380_000 },
        { text: "结尾不要感叹号", atMs: 620_000 },
        { text: "先保留这个版本", atMs: 900_000 },
      ],
    };
    case "noise": return { messages: [
      { text: "哈哈", atMs: 0 },
      { text: "[图片: 不含真实文件名的合成图]", atMs: 1_000, kind: "image", ignore: true },
      { text: "今天天气和金价都怎样？这条并没有@机器人。", atMs: 2_000, address: "group_unaddressed", ignore: true },
      { text: "[表情]", atMs: 3_000, kind: "sticker", ignore: true },
      { text: "？", atMs: 5_000 },
      { text: "嗯嗯", atMs: 8_000 },
      { text: "另一个群友补充了无关背景。", atMs: 10_000, role: "other", address: "group_unaddressed" },
      { text: "在吗", atMs: 14_000 },
    ] };
  }
}

function makeSelectionReport(
  sources: readonly QqSourceData[],
  conversations: readonly QqConversation[],
  scenarios: readonly BenchmarkScenario[],
  byCategory: Record<BenchmarkCategory, Record<"qqbot-dsh" | "synthetic", number>>,
  eligibleCounts: Record<string, number>,
  sliceStats: SliceStats,
  goldenJsonl: string,
  quotas: Readonly<Record<BenchmarkCategory, number>>,
  realCaps: Readonly<Partial<Record<RealCapKey, number>>>,
  intentStrata: Readonly<Record<string, number>>,
): Readonly<Record<string, unknown>> {
  const stats = goldenSetStats(scenarios);
  const realIntervals: number[] = [];
  const allIntervals: number[] = [];
  let wholeSecondUsers = 0;
  let subsecondUsers = 0;
  for (const scenario of scenarios) {
    const targets = scenario.messages.filter((message) => message.senderRole === "target");
    for (let index = 1; index < targets.length; index += 1) {
      const current = targets[index];
      const previous = targets[index - 1];
      if (current === undefined || previous === undefined) continue;
      const gap = Date.parse(current.timestamp) - Date.parse(previous.timestamp);
      allIntervals.push(gap);
      if (scenario.provenance === "qqbot-dsh") realIntervals.push(gap);
    }
    if (scenario.provenance === "qqbot-dsh") {
      for (const message of targets) {
        if (Date.parse(message.timestamp) % 1000 === 0) wholeSecondUsers += 1;
        else subsecondUsers += 1;
      }
    }
  }
  const totals = scenarios.reduce((result, scenario) => ({
    targetMessages: result.targetMessages + scenario.messages.filter((message) => message.senderRole === "target").length,
    expectations: result.expectations + scenario.expectations.length,
  }), { targetMessages: 0, expectations: 0 });
  const rawIntervals = rawTargetUserIntervals(conversations);
  const groupIntervals = rawTargetUserIntervals(conversations.filter((conversation) => !isPrivateConversation(conversation.key)));
  const replayByCategory = Object.fromEntries(BENCHMARK_CATEGORIES.map((category) => [
    category,
    scenarios.filter((scenario) => scenario.category === category)
      .reduce((total, scenario) => total + scenarioReplayMs(scenario), 0),
  ]));
  const replayTotal = Object.values(replayByCategory).reduce((total, value) => total + value, 0);
  const replayMax = Math.max(0, ...scenarios.map(scenarioReplayMs));
  const holdProbes = scenarios.filter((scenario) => scenario.controlledManifest === "hold");
  return {
    selectionVersion: 1,
    benchmarkSchemaVersion: BENCHMARK_SCHEMA_VERSION,
    goldenSha256: createHash("sha256").update(goldenJsonl).digest("hex"),
    targetDistribution: quotas,
    scenarios: stats.scenarios,
    messages: stats.messages,
    targetMessages: totals.targetMessages,
    expectations: totals.expectations,
    byCategory,
    byProvenance: stats.byProvenance,
    holdProbes: {
      count: holdProbes.length,
      controlledWorkerDelayMs: HOLD_PROBE_WORKER_DELAY_MS,
      holdFallbackMs: 1_800,
      tailIdleMs: HOLD_PROBE_TAIL_IDLE_MS,
      countedAsRealSamples: false,
      note: "配额外的确定性 synthetic 探针，不增加真实日志样本或真实间隔统计。",
    },
    sources: sources.map((source) => ({
      name: source.name,
      kind: source.kind,
      snapshotSha256: source.sha256,
      files: source.stats.files,
      bytes: source.stats.bytes,
      lines: source.stats.lines,
      validTurns: source.stats.validTurns,
      badLines: source.stats.badLines,
      emptyLines: source.stats.emptyLines,
      filteredRoles: source.stats.filteredRoles,
    })),
    originalTargetUserIntervalsMs: {
      realP50: percentile(realIntervals, 0.5),
      realP80: percentile(realIntervals, 0.8),
      allP50: percentile(allIntervals, 0.5),
      allP80: percentile(allIntervals, 0.8),
      sampleCountReal: realIntervals.length,
      scope: "selected golden scenarios only; use rawTargetUserIntervalsMs for debounce decisions",
    },
    rawTargetUserIntervalsMs: {
      allConversations: rawIntervals,
      groupConversationsOnly: groupIntervals,
      definition: "same conversation, same speaker, adjacent user turns after de-duplication; includes gaps across days",
      conclusion: "this source persists only bot-addressed turns, so it cannot validate a 600-1000ms input debounce window",
    },
    estimatedTimelineReplayMs: {
      total: replayTotal,
      maxScenario: replayMax,
      byCategory: replayByCategory,
      definition: "sum of replayDelay(deltaMs) plus replayDelay(tailIdleMs); excludes worker waits, quiescence and idle ticks",
    },
    sourceOverlap: {
      identicalTurnsAcrossSources: identicalTurnsAcrossSources(sources),
      definition: "turns sharing conversationKey/role/speaker/ts/text in more than one source",
    },
    realCaps,
    intentStrata: {
      ...intentStrata,
      note: "need = 至少一个目标回合带创作/实时检索线索；falsePositive = 只有领域词没有请求线索",
    },
    timestampPrecision: {
      storedUnit: "milliseconds",
      serializedAs: "ISO-8601 with original millisecond value; deltaMs recomputed after stable timestamp/line-order sort",
      oneBotUserSourcePrecision: "seconds: raw OneBot time is multiplied by 1000; millisecond serialization does not add precision",
      selectedRealTargetUsersAtWholeSeconds: wholeSecondUsers,
      selectedRealTargetUsersWithSubsecondValues: subsecondUsers,
    },
    candidateSelection: {
      ...sliceStats,
      eligibleByCategory: eligibleCounts,
      overlapPolicy: "no source line is reused across selected real scenarios",
      balancing: "per-category per-conversation cap increases only after balanced passes are exhausted",
    },
    labelStatus: "heuristic candidates; every expectation note is marked heuristic and requires human review",
    limitations: [
      "Conversation JSONL contains bot-related turns, not complete QQ group history; the passive observation window is not persisted.",
      "Sender pseudonyms derive from conversation plus display speaker because ConversationTurn omits stable user IDs; renamed users may split identities.",
      "OneBot user timestamps have second-level source precision although stored and serialized as milliseconds; assistant delivery timestamps may have real millisecond precision.",
      "Quoted bodies are kept with the author masked because the bot sees them in production; media inside quotes stays a placeholder because the export only carried file metadata.",
      "Speaker and quoted-author nicknames are masked (emoji variants included), but other third-party names mentioned inside message bodies are not detected automatically and need a manual pass.",
      "Synthetic scenarios supplement underrepresented strata and are never counted as qqbot-dsh provenance.",
      "Category quotas are benchmark design targets, not estimates of real-world prevalence; privacy and quality filters further distort prevalence.",
      "Automatic labels, especially interrupt/cancel cues and memory recall, remain candidates and require lead/human review before semantic acceptance.",
    ],
  };
}

function scenarioReplayMs(scenario: BenchmarkScenario): number {
  return scenario.messages.reduce((total, message, index) =>
    index === 0 ? total : total + replayDelay(message.deltaMs), 0)
    + replayDelay(scenario.tailIdleMs ?? 0);
}

function turnIdentity(turn: QqConversationTurn): string {
  return [turn.conversationKey, turn.role, turn.speaker, turn.ts, turn.text].join("\u0000");
}

function identicalTurnsAcrossSources(sources: readonly QqSourceData[]): number {
  if (sources.length < 2) return 0;
  const [first, ...rest] = sources;
  if (first === undefined) return 0;
  const seen = new Set(first.turns.map(turnIdentity));
  let overlap = 0;
  for (const source of rest) {
    const identities = new Set(source.turns.map(turnIdentity));
    for (const id of identities) if (seen.has(id)) overlap += 1;
  }
  return overlap;
}

/** 全量原始日志中同发送者相邻用户消息的间隔分布；这是判断输入防抖窗的唯一有效口径。 */
function rawTargetUserIntervals(conversations: readonly QqConversation[]): Readonly<Record<string, unknown>> {
  const gaps: number[] = [];
  let windowsWith2xLe3s = 0;
  let windowsWith2xLe10s = 0;
  for (const conversation of conversations) {
    const seen = new Set<string>();
    const bySpeaker = new Map<string, number[]>();
    for (const turn of conversation.turns) {
      const id = turnIdentity(turn);
      if (seen.has(id)) continue;
      seen.add(id);
      if (turn.role !== "user") continue;
      const stamps = bySpeaker.get(turn.speaker) ?? [];
      stamps.push(turn.ts);
      bySpeaker.set(turn.speaker, stamps);
    }
    for (const stamps of bySpeaker.values()) {
      stamps.sort((left, right) => left - right);
      const speakerGaps = stamps.slice(1).map((ts, index) => ts - (stamps[index] ?? ts));
      gaps.push(...speakerGaps);
      for (let start = 0; start + 4 < stamps.length; start += 1) {
        const window = speakerGaps.slice(start, start + 4);
        if (window.filter((gap) => gap <= 3_000).length >= 2) windowsWith2xLe3s += 1;
        if (window.filter((gap) => gap <= 10_000).length >= 2) windowsWith2xLe10s += 1;
      }
    }
  }
  return {
    sampleCount: gaps.length,
    p50: percentile(gaps, 0.5),
    p80: percentile(gaps, 0.8),
    p95: percentile(gaps, 0.95),
    le3sCount: gaps.filter((gap) => gap <= 3_000).length,
    le10sCount: gaps.filter((gap) => gap <= 10_000).length,
    gt30sCount: gaps.filter((gap) => gap > 30_000).length,
    fiveTurnWindowsWith2xLe3s: windowsWith2xLe3s,
    fiveTurnWindowsWith2xLe10s: windowsWith2xLe10s,
  };
}

export function percentile(values: readonly number[], probability: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const position = (sorted.length - 1) * probability;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const left = sorted[lower];
  const right = sorted[upper];
  if (left === undefined || right === undefined) return null;
  return left + (right - left) * (position - lower);
}
