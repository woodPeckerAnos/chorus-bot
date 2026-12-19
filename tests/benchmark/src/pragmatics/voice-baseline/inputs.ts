import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type {
  PragmaticsLedgerSnapshot,
  VoiceBaselineInput,
  VoiceBaselineTurnEvent,
  VoiceCueDefinition,
} from "./types.js";

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name?: string } | undefined;
  return row?.name === tableName;
}

/**
 * 直接从指定 SQLite 数据库（`chorus.db`）装载对话事件、最新画布、Priority 护栏与 `memory_pragmatics`。
 * 优先读取追加式 `domain_events`（USER_INPUT / BOT_SPOKE）；若仅存在记忆插件表则平滑回退读取 `memory_turns`。
 */
export function loadVoiceBaselineInputFromSqlite(
  dbPath: string,
  options: {
    readonly sessionId?: string;
    readonly cues?: readonly (string | VoiceCueDefinition)[];
  } = {},
): VoiceBaselineInput {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const events: VoiceBaselineTurnEvent[] = [];

    if (tableExists(db, "domain_events")) {
      const rows = (
        options.sessionId !== undefined
          ? db
              .prepare(`
            SELECT seq_id, session_id, event_type, payload_json, created_at
            FROM domain_events
            WHERE session_id = ? AND event_type IN ('USER_SPOKE', 'BOT_SPOKE')
            ORDER BY seq_id ASC
          `)
              .all(options.sessionId)
          : db
              .prepare(`
            SELECT seq_id, session_id, event_type, payload_json, created_at
            FROM domain_events
            WHERE event_type IN ('USER_SPOKE', 'BOT_SPOKE')
            ORDER BY seq_id ASC
          `)
              .all()
      ) as Array<{
        seq_id: number;
        session_id: string;
        event_type: string;
        payload_json: string;
        created_at: string;
      }>;

      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
          const ts = Date.parse(String(parsed["timestamp"] ?? row.created_at));
          const timestampMs = Number.isFinite(ts) ? ts : row.seq_id * 1000;
          if (row.event_type === "USER_SPOKE" && typeof parsed["text"] === "string") {
            events.push({
              sessionId: row.session_id,
              seq: Number(row.seq_id),
              role: "user",
              text: parsed["text"],
              timestampMs,
            });
          } else if (
            row.event_type === "BOT_SPOKE" &&
            typeof parsed["actualSpokenText"] === "string"
          ) {
            events.push({
              sessionId: row.session_id,
              seq: Number(row.seq_id),
              role: "bot",
              text: parsed["actualSpokenText"],
              timestampMs,
            });
          }
        } catch {
          // 跳过格式损坏的事件行，避免统计中断
        }
      }
    }

    if (events.length === 0 && tableExists(db, "memory_turns")) {
      const rows = (
        options.sessionId !== undefined
          ? db
              .prepare(`
            SELECT id, session_id, user_text, actual_bot_spoken_text, committed_at
            FROM memory_turns
            WHERE session_id = ?
            ORDER BY id ASC
          `)
              .all(options.sessionId)
          : db
              .prepare(`
            SELECT id, session_id, user_text, actual_bot_spoken_text, committed_at
            FROM memory_turns
            ORDER BY id ASC
          `)
              .all()
      ) as Array<{
        id: number;
        session_id: string;
        user_text: string;
        actual_bot_spoken_text: string;
        committed_at: string;
      }>;

      for (const row of rows) {
        const ts = Date.parse(row.committed_at);
        const timestampMs = Number.isFinite(ts) ? ts : row.id * 1000;
        events.push(
          {
            sessionId: row.session_id,
            seq: Number(row.id) * 2 - 1,
            role: "user",
            text: row.user_text,
            timestampMs,
          },
          {
            sessionId: row.session_id,
            seq: Number(row.id) * 2,
            role: "bot",
            text: row.actual_bot_spoken_text,
            timestampMs: timestampMs + 1,
          },
        );
      }
    }

    const canvasMarkdownBySession: Record<string, string> = {};
    if (tableExists(db, "working_canvas_snapshots")) {
      const rows = db
        .prepare(`
        SELECT s.session_id, s.content_markdown
        FROM working_canvas_snapshots s
        INNER JOIN (
          SELECT session_id, MAX(canvas_version) AS max_ver
          FROM working_canvas_snapshots
          GROUP BY session_id
        ) latest
          ON s.session_id = latest.session_id AND s.canvas_version = latest.max_ver
      `)
        .all() as Array<{ session_id: string; content_markdown: string }>;

      for (const row of rows) {
        if (options.sessionId !== undefined && row.session_id !== options.sessionId) continue;
        canvasMarkdownBySession[row.session_id] = row.content_markdown;
      }
    }

    const priorityRulesBySession: Record<string, string[]> = {};
    if (tableExists(db, "memory_priority_rules")) {
      const rows = db
        .prepare(`
        SELECT session_id, rule_text
        FROM memory_priority_rules
        WHERE active = 1
      `)
        .all() as Array<{ session_id: string; rule_text: string }>;

      for (const row of rows) {
        if (options.sessionId !== undefined && row.session_id !== options.sessionId) continue;
        const list = priorityRulesBySession[row.session_id] ?? [];
        list.push(row.rule_text);
        priorityRulesBySession[row.session_id] = list;
      }
    }

    const pragmaticsLedger: PragmaticsLedgerSnapshot[] = [];
    if (tableExists(db, "memory_pragmatics")) {
      const rows = db
        .prepare(`
        SELECT session_id, cue_key, last_initiated_by, mention_timestamps_json
        FROM memory_pragmatics
      `)
        .all() as Array<{
        session_id: string;
        cue_key: string;
        last_initiated_by: "user" | "bot" | null;
        mention_timestamps_json: string;
      }>;

      for (const row of rows) {
        if (options.sessionId !== undefined && row.session_id !== options.sessionId) continue;
        let count = 0;
        try {
          const parsed: unknown = JSON.parse(row.mention_timestamps_json);
          if (Array.isArray(parsed)) count = parsed.length;
        } catch {
          count = 0;
        }
        pragmaticsLedger.push({
          sessionId: row.session_id,
          cueKey: row.cue_key,
          mentionsInLast7d: count,
          ...(row.last_initiated_by !== null ? { lastInitiatedBy: row.last_initiated_by } : {}),
        });
      }
    }

    return {
      events,
      ...(options.cues !== undefined ? { cues: options.cues } : {}),
      canvasMarkdownBySession,
      priorityRulesBySession,
      pragmaticsLedger,
    };
  } finally {
    db.close();
  }
}

/** 从 JSON 文件加载冻结线索词表（支持 string[] 或 VoiceCueDefinition[] 或 { cues: [...] }）。 */
export function loadCueListFromJson(filePath: string): readonly (string | VoiceCueDefinition)[] {
  const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
  if (Array.isArray(parsed)) {
    return parsed as readonly (string | VoiceCueDefinition)[];
  }
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    Array.isArray((parsed as Record<string, unknown>)["cues"])
  ) {
    return (parsed as Record<string, unknown>)["cues"] as readonly (string | VoiceCueDefinition)[];
  }
  throw new TypeError(`Invalid cue list JSON format in ${filePath}`);
}
