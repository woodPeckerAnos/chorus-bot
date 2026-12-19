import { createHmac, randomBytes } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { QqConversationTurn } from "../qq-logs.js";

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
    createHmac("sha256", salt)
      .update(namespace)
      .update("\0")
      .update(value)
      .digest("hex")
      .slice(0, length);
  return {
    conversation: (key) => `s_${digest("conversation", key)}`,
    sender: (key, speaker) => `u_${digest("sender", `${key}\0${speaker}`)}`,
    message: (turn) =>
      `m_${digest("message", `${turn.conversationKey}\0${turn.source.sourceName}\0${turn.source.fileName}\0${turn.source.line}\0${turn.role}`)}`,
    platformMessage: (messageId) => `q_${digest("platform-message", messageId)}`,
    sourceRef: (turn) =>
      `${digest("source", `${turn.source.sourceName}\0${turn.source.fileName}`, 16)}:${turn.source.line}`,
    synthetic: (namespace, value) => digest(`synthetic:${namespace}`, value),
  };
}

/** Loads a hex-encoded 32-byte key, or atomically creates a private 0600 key file. */
export async function loadOrCreateAnonymizationKey(path: string): Promise<Buffer> {
  const readExisting = async (): Promise<Buffer | undefined> => {
    try {
      const text = await readFile(path, "utf8");
      const hex = text.trim();
      if (!/^[0-9a-f]{64}$/u.test(hex))
        throw new Error(`匿名化 key 文件必须是 64 位小写 hex: ${path}`);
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
export function maskQqText(
  input: string,
  knownSpeakers: readonly string[] = [],
  maxChars = 4_000,
): MaskedQqText {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 输入脱敏需要显式移除 ASCII 控制字符。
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
    text =
      close >= 0
        ? `${text.slice(0, forwardStart)}[转发消息]${text.slice(close + "</转发内容>".length).replace(/^\n（仅展开以上条目，其余未读入）/u, "")}`
        : `${text.slice(0, forwardStart)}[转发消息]`;
  }
  // renderQuote puts the quoted author and body on the first line and the new user text on later lines.
  // Keep the body (it is masked by the rules below); drop only the author display name.
  text = text.replace(/^\[引用(?:消息| [^\]\r\n]+)?\]/u, "[引用]");

  text = text
    .replace(
      /\[(?:图片|视频|文件|附件|语音)(?::[^\]\r\n]*)?\]/gu,
      (marker) =>
        `${marker.slice(0, marker.indexOf(":") > 0 ? marker.indexOf(":") : marker.length - 1)}]`,
    )
    .replace(/\[引用(?:消息| [^\]\r\n]+)?\]/gu, "[引用]")
    .replace(/\[转发消息(?:[^\]\r\n]*)?\]/gu, "[转发消息]")
    .replace(/\[卡片消息(?:[^\]\r\n]*)?\]/gu, "[卡片消息]")
    .replace(
      /<\/?(转发内容|文件)(?:\s[^>]*)?>/gu,
      (_match, name: string, offset: number, full: string) =>
        full[offset] === "<" && full[offset + 1] === "/" ? `</${name}>` : `<${name}>`,
    )
    .replace(/(?:https?|ftp):\/\/[^\s<>\]]+|www\.[^\s<>\]]+/giu, "[URL]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, "[EMAIL]")
    .replace(
      /((?:access[_-]?token|api[_-]?key|secret|password|passwd|密码|口令|验证码)\s*[:：=]\s*)[^\s,，;；]+/giu,
      "$1[REDACTED]",
    )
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
      : escapeRegExp(character),
  );
  return new RegExp(parts.join("[\\p{Extended_Pictographic}\\uFE0F\\s]*"), "gu");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** Excludes candidates with obvious credentials or personal records before their text reaches golden. */
export function hasObviousSensitiveContent(input: string): boolean {
  return (
    /(?:\b\d{17}[\dXx]\b|(?<!\d)\d{16,19}(?!\d)|(?:access[_-]?token|api[_-]?key|secret|password|passwd|密码|口令|验证码)\s*[:：=]|身份证|银行卡|病历|详细住址|家庭地址)/iu.test(
      input,
    ) ||
    /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/iu.test(input) ||
    /(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/u.test(input) ||
    /(?:\b(?:qq|uin)\s*(?:号)?|QQ号|群号)\s*[:：=]?\s*\d{5,11}\b/iu.test(input)
  );
}
