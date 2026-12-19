import type { PragmaticTelemetryItem } from "@chorus-bot/contracts";
import type { MemoryDatabase } from "./memory-db.js";

const THREE_HOURS_MS = 3 * 60 * 60 * 1_000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_CUE_KEYS = 24;
const MAX_STORED_EVENTS = 128;

const CUE_STOP_WORDS = new Set([
  "记忆",
  "画布",
  "摘要",
  "记录",
  "备注",
  "说明",
  "其他",
  "当前",
  "最近",
  "信息",
  "偏好",
  "习惯",
  "事实",
  "约束",
  "规则",
  "背景",
  "事项",
  "主题",
  "内容",
  "细节",
  "user",
  "bot",
  "note",
  "notes",
  "summary",
  "context",
  "info",
  "other",
]);

interface MentionEvent {
  readonly ts: number;
  readonly by: "user" | "bot";
}

interface PragmaticRow {
  readonly session_id: string;
  readonly cue_key: string;
  readonly last_mentioned_at: string | null;
  readonly last_mentioned_seq: number;
  readonly last_initiated_by: "user" | "bot" | null;
  readonly mention_timestamps_json: string;
}

function parseMentionEvents(json: string): MentionEvent[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    const events: MentionEvent[] = [];
    for (const item of parsed) {
      if (
        typeof item === "object" &&
        item !== null &&
        typeof (item as Record<string, unknown>)["ts"] === "number" &&
        ((item as Record<string, unknown>)["by"] === "user" ||
          (item as Record<string, unknown>)["by"] === "bot")
      ) {
        events.push({
          ts: (item as Record<string, unknown>)["ts"] as number,
          by: (item as Record<string, unknown>)["by"] as "user" | "bot",
        });
      }
    }
    return events;
  } catch {
    return [];
  }
}

function cleanCueCandidate(raw: string): string {
  return raw
    .replace(/[*_`~#[\]()]/gu, "")
    .replace(/^[-•\d.\s]+/u, "")
    .replace(/[:：。，,！!？?]+$/u, "")
    .trim();
}

function isValidCueKey(key: string): boolean {
  const chars = Array.from(key);
  if (chars.length < 2 || chars.length > 20) return false;
  if (CUE_STOP_WORDS.has(key.toLowerCase())) return false;
  return /[\p{Letter}\p{Number}]/u.test(key);
}

/**
 * 从自由画布 Markdown 中用确定性轻量规则提取高辨识短语作为 cue_key 集合。
 *
 * 只提取显式小节标题（`# 标题`）、粗体标签（`**关键词**`）以及列表项冒号前短语，
 * 跳过极短词与通用结构停用词；绝不调用 LLM，耗时稳定在亚毫秒级。
 */
export function extractCueKeysFromCanvas(canvasMarkdown: string): readonly string[] {
  if (canvasMarkdown.trim().length === 0) return [];
  const cues = new Set<string>();
  const lines = canvasMarkdown.split(/\r?\n/u);

  const add = (raw: string): void => {
    if (cues.size >= MAX_CUE_KEYS) return;
    const cleaned = cleanCueCandidate(raw);
    if (isValidCueKey(cleaned)) {
      cues.add(cleaned);
    }
  };

  for (const rawLine of lines) {
    if (cues.size >= MAX_CUE_KEYS) break;
    const line = rawLine.trim();
    if (line.length === 0) continue;

    // 1. Markdown 小节标题
    const heading = /^#{1,6}\s+(.+)$/u.exec(line);
    if (heading?.[1] !== undefined) {
      add(heading[1]);
      continue;
    }

    // 2. 粗体短语（常为模型自发标注的核心锚点）
    for (const bold of line.matchAll(/\*\*([^*]{2,20})\*\*/gu)) {
      if (bold[1] !== undefined) add(bold[1]);
    }

    // 3. 列表项的冒号前标签（如 "- 花生过敏：严禁推荐" 或 "- 马拉松训练：周日长跑"）
    const bulletLabel = /^[-*•]\s*([^:：\n]{2,18})[:：]/u.exec(line);
    if (bulletLabel?.[1] !== undefined) {
      add(bulletLabel[1]);
    }
  }

  return Object.freeze([...cues]);
}

function containsCue(text: string, cueKey: string): boolean {
  if (text.trim().length === 0) return false;
  return text.toLowerCase().includes(cueKey.toLowerCase());
}

/**
 * 零 LLM 客观语用遥测账本。
 *
 * 在每次 `onTurnCommitted` 时毫秒级更新 `memory_pragmatics` 的 7 天滑动时间戳窗口，
 * 向 `MindState.pragmaticTelemetry` 提供纯客观提及频次与最近发起方，供 Talker 自主克制复读。
 */
export class PragmaticTelemetryTracker {
  readonly #db: MemoryDatabase;
  readonly #now: () => Date;

  public constructor(db: MemoryDatabase, options: { readonly now?: () => Date } = {}) {
    this.#db = db;
    this.#now = options.now ?? (() => new Date());
  }

  public recordTurn(input: {
    readonly sessionId: string;
    readonly canvasMarkdown: string;
    readonly ownUtterance: string;
    readonly actualBotSpokenText: string;
    readonly seq: number;
    readonly now?: Date;
  }): readonly PragmaticTelemetryItem[] {
    const cueKeys = extractCueKeysFromCanvas(input.canvasMarkdown);
    if (cueKeys.length === 0) return [];

    const nowDate = input.now ?? this.#now();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const cutoff7d = nowMs - SEVEN_DAYS_MS;

    this.#db.transaction(() => {
      for (const cueKey of cueKeys) {
        const userMentioned = containsCue(input.ownUtterance, cueKey);
        const botMentioned = containsCue(input.actualBotSpokenText, cueKey);
        if (!userMentioned && !botMentioned) continue;

        const existing = this.#db
          .prepare(`
          SELECT session_id, cue_key, last_mentioned_at, last_mentioned_seq, last_initiated_by, mention_timestamps_json
          FROM memory_pragmatics
          WHERE session_id = ? AND cue_key = ?
        `)
          .get(input.sessionId, cueKey) as unknown as PragmaticRow | undefined;

        const events = (
          existing === undefined ? [] : parseMentionEvents(existing.mention_timestamps_json)
        ).filter((event) => event.ts >= cutoff7d);

        if (userMentioned) events.push({ ts: nowMs, by: "user" });
        if (botMentioned) events.push({ ts: nowMs, by: "bot" });

        // 同一轮若双方都提及，视为用户发起、Bot 承接；仅 Bot 提及时记为 bot 主动发起。
        const initiatedBy: "user" | "bot" = userMentioned ? "user" : "bot";
        const trimmed = events.slice(-MAX_STORED_EVENTS);

        this.#db
          .prepare(`
          INSERT INTO memory_pragmatics (
            session_id, cue_key, last_mentioned_at, last_mentioned_seq, last_initiated_by, mention_timestamps_json
          ) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(session_id, cue_key) DO UPDATE SET
            last_mentioned_at = excluded.last_mentioned_at,
            last_mentioned_seq = excluded.last_mentioned_seq,
            last_initiated_by = excluded.last_initiated_by,
            mention_timestamps_json = excluded.mention_timestamps_json
        `)
          .run(input.sessionId, cueKey, nowIso, input.seq, initiatedBy, JSON.stringify(trimmed));
      }
    });

    return this.getTelemetry(input.sessionId, input.canvasMarkdown, nowDate);
  }

  /** 只读投影当前画布活跃线索的 3h / 7d 提及统计。 */
  public getTelemetry(
    sessionId: string,
    canvasMarkdown: string,
    now?: Date,
  ): readonly PragmaticTelemetryItem[] {
    const cueKeys = extractCueKeysFromCanvas(canvasMarkdown);
    if (cueKeys.length === 0) return [];

    const nowMs = (now ?? this.#now()).getTime();
    const cutoff3h = nowMs - THREE_HOURS_MS;
    const cutoff7d = nowMs - SEVEN_DAYS_MS;

    const items: PragmaticTelemetryItem[] = [];
    for (const cueKey of cueKeys) {
      const row = this.#db
        .prepare(`
        SELECT session_id, cue_key, last_mentioned_at, last_mentioned_seq, last_initiated_by, mention_timestamps_json
        FROM memory_pragmatics
        WHERE session_id = ? AND cue_key = ?
      `)
        .get(sessionId, cueKey) as unknown as PragmaticRow | undefined;

      if (row === undefined) continue;
      const events7d = parseMentionEvents(row.mention_timestamps_json).filter(
        (event) => event.ts >= cutoff7d,
      );
      if (events7d.length === 0) continue;

      let mentionsInLast3h = 0;
      let botMentionsInLast3h = 0;
      for (const event of events7d) {
        if (event.ts >= cutoff3h) {
          mentionsInLast3h += 1;
          if (event.by === "bot") botMentionsInLast3h += 1;
        }
      }

      items.push(
        Object.freeze({
          cueKey,
          mentionsInLast3h,
          botMentionsInLast3h,
          mentionsInLast7d: events7d.length,
          ...(row.last_mentioned_at !== null ? { lastMentionedAt: row.last_mentioned_at } : {}),
          ...(row.last_initiated_by !== null ? { lastInitiatedBy: row.last_initiated_by } : {}),
        }),
      );
    }

    return Object.freeze(items);
  }
}
