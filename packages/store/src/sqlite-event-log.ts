import type { DomainEvent } from "@chorus-bot/contracts";

import {
  deserializeDomainEvent,
  parseDomainEvent,
  serializeDomainEvent,
} from "./domain-event-codec.js";
import type { ConversationMessage, EventLogStore, QuarantineTurnParams } from "./interfaces.js";
import { projectRecentTurns } from "./recent-turns.js";
import {
  DOMAIN_EVENTS_INDEX_SQL,
  DOMAIN_EVENTS_TABLE_SQL,
  ensureDomainEventVisibilityColumns,
  readTableColumnNames,
  SqliteDatabase,
} from "./sqlite-database.js";

interface EventRow {
  readonly seq_id: number;
  readonly payload_json: string;
}

function readEventRow(value: unknown): EventRow {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("Invalid SQLite event row");
  }
  const row = value as Record<string, unknown>;
  if (typeof row.seq_id !== "number" || typeof row.payload_json !== "string") {
    throw new TypeError("Invalid SQLite event row values");
  }
  return { seq_id: row.seq_id, payload_json: row.payload_json };
}

function readSeqId(value: unknown): number {
  if (typeof value !== "object" || value === null) {
    throw new Error("SQLite did not return the assigned event seqId");
  }
  const seqId = (value as Record<string, unknown>).seq_id;
  if (typeof seqId !== "number" || !Number.isSafeInteger(seqId) || seqId < 1) {
    throw new Error("SQLite returned an invalid event seqId");
  }
  return seqId;
}

/** SQLITE_CONSTRAINT_UNIQUE；event_id 上的 UNIQUE 冲突会带这个错误码。 */
const SQLITE_CONSTRAINT_UNIQUE = 2067;

function isDuplicateEventIdError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const { errcode, message } = error as { errcode?: unknown; message?: unknown };
  // 优先用数值错误码；不同 Node 版本的文案可能微调，所以只把文案当兜底。
  return (
    errcode === SQLITE_CONSTRAINT_UNIQUE ||
    (typeof message === "string" &&
      message.includes("UNIQUE constraint failed: domain_events.event_id"))
  );
}

/** 未回填前的占位内容；事务提交前对其他连接不可见。 */
const PENDING_PAYLOAD = "";

/**
 * 旧库（seq_id/session_id/event_json）就地迁移到新结构。
 *
 * 整段迁移放在一个事务里：要么旧表完整变成新表，要么保持原样并报错，
 * 不允许出现“改了一半、事件读不出来”的中间库。旧行的 event_json 本来
 * 就带着 seqId，所以 payload_json 可以原样搬运；event_id/type/timestamp
 * 用 json_extract 抽出来，缺字段会触发新表的 NOT NULL 约束并整体回滚。
 */
function migrateLegacyEvents(database: SqliteDatabase): void {
  try {
    database.transaction(() => {
      database.exec("ALTER TABLE domain_events RENAME TO domain_events_legacy;");
      // 新索引名若已挂在旧表上，IF NOT EXISTS 会让后面的建索引静默跳过，
      // 随后 DROP TABLE 又把它一起删掉；显式先删，保证新表一定有索引。
      database.exec("DROP INDEX IF EXISTS idx_events_session_seq;");
      database.exec(DOMAIN_EVENTS_TABLE_SQL);
      database.exec(DOMAIN_EVENTS_INDEX_SQL);
      database.exec(`
        INSERT INTO domain_events (
          seq_id, event_id, session_id, event_type, payload_json, created_at
        )
        SELECT
          seq_id,
          json_extract(event_json, '$.eventId'),
          session_id,
          json_extract(event_json, '$.type'),
          event_json,
          json_extract(event_json, '$.timestamp')
        FROM domain_events_legacy;
      `);
      database.exec("DROP TABLE domain_events_legacy;");
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to migrate the legacy domain_events table: ${reason}`, {
      cause: error,
    });
  }
}

/**
 * 幂等地准备表结构。
 *
 * 表已存在且是新结构时不再执行建表 DDL（组合根已经建好），只补建幂等索引；
 * 表不存在时建表；表存在但没有 event_id 列时判定为旧库并迁移。
 */
function ensureSchema(database: SqliteDatabase): void {
  const columns = readTableColumnNames(database, "domain_events");
  if (columns.length === 0) {
    database.exec(DOMAIN_EVENTS_TABLE_SQL);
  } else if (!columns.includes("event_id")) {
    migrateLegacyEvents(database);
    return;
  }
  ensureDomainEventVisibilityColumns(database);
  database.exec(DOMAIN_EVENTS_INDEX_SQL);
}

/** Node.js >= 22 内置 node:sqlite 实现的追加式事件日志。 */
export class SqliteEventLog implements EventLogStore {
  readonly #database: SqliteDatabase;
  readonly #ownsDatabase: boolean;

  /**
   * 传路径时自己开连接并拥有它（close 会关闭连接）；传 SqliteDatabase 时
   * 只借用，close 是 no-op，由组合根统一关闭，避免一个 store 先关掉连接
   * 让同库的其他 store 全部失效。
   */
  public constructor(database: string | SqliteDatabase) {
    if (typeof database === "string") {
      this.#database = SqliteDatabase.open(database);
      this.#ownsDatabase = true;
    } else {
      this.#database = database;
      this.#ownsDatabase = false;
    }

    try {
      ensureSchema(this.#database);
    } catch (error) {
      if (this.#ownsDatabase) {
        this.#database.close();
      }
      throw error;
    }
  }

  public async append(event: DomainEvent): Promise<number> {
    const validated = parseDomainEvent(event);
    return this.#database.transaction(() => this.#appendSequenced(validated));
  }

  #appendSequenced(validated: DomainEvent): number {
    // seq_id 由数据库的 AUTOINCREMENT 分配，但 payload_json 必须带上这个
    // seqId，而 seqId 只有插入之后才存在。因此先插占位行、用 RETURNING 取回
    // seq_id，再在同一事务内回填完整序列化事件。事务持有写锁，占位内容对
    // 其他连接不可见，replay 永远不会读到它。
    let inserted: unknown;
    const visibility =
      (validated.type === "USER_SPOKE" || validated.type === "BOT_SPOKE") &&
      validated.visibility !== undefined
        ? validated.visibility
        : "normal";
    const quarantineReason =
      (validated.type === "USER_SPOKE" || validated.type === "BOT_SPOKE") &&
      validated.quarantineReason !== undefined
        ? validated.quarantineReason
        : null;
    try {
      inserted = this.#database
        .prepare(`
        INSERT INTO domain_events (
          event_id, session_id, event_type, payload_json, created_at, visibility, quarantine_reason
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
        RETURNING seq_id
      `)
        .get(
          validated.eventId,
          validated.sessionId,
          validated.type,
          PENDING_PAYLOAD,
          validated.timestamp,
          visibility,
          quarantineReason,
        );
    } catch (error) {
      if (isDuplicateEventIdError(error)) {
        // 重复 eventId 意味着调用方重试时没有换 id（或上游重复投递）。静默
        // 去重会吞掉一条真实事件，静默覆盖会改写历史，所以直接失败。
        throw new Error(
          `Duplicate domain event id "${validated.eventId}" for session ` +
            `"${validated.sessionId}": the event log is append-only and ` +
            "never accepts the same eventId twice",
          { cause: error },
        );
      }
      throw error;
    }

    const seqId = readSeqId(inserted);
    // 展开时最后写 seqId：调用方即使带着旧 seqId，也无法伪造日志顺序。
    const payload = serializeDomainEvent({ ...validated, seqId } as DomainEvent);
    this.#database
      .prepare(`
      UPDATE domain_events SET payload_json = ? WHERE seq_id = ?
    `)
      .run(payload, seqId);
    return seqId;
  }

  public async listRecentTurns(
    sessionId: string,
    limit: number,
  ): Promise<readonly ConversationMessage[]> {
    return projectRecentTurns(await this.replay(sessionId), limit);
  }

  public async replay(sessionId: string, fromSeqId = 0): Promise<readonly DomainEvent[]> {
    // SQL 同时承担断点过滤与排序，而不是依赖插入或索引的自然返回顺序。
    // seq_id 是全局序号，同一 session 内也因而保留跨事件类型的因果顺序；
    // 断点本身已经消费，所以条件是严格的 seq_id > fromSeqId。
    const rows = this.#database
      .prepare(`
      SELECT seq_id, payload_json
      FROM domain_events
      WHERE session_id = ? AND seq_id > ?
      ORDER BY seq_id ASC
    `)
      .all(sessionId, fromSeqId);

    return rows.map((value) => {
      const row = readEventRow(value);
      const event = deserializeDomainEvent(row.payload_json);
      if (event.seqId !== row.seq_id || event.sessionId !== sessionId) {
        throw new Error("Stored event metadata does not match its SQLite row");
      }
      return event;
    });
  }

  /**
   * 在单事务内把指定 turn 的消息节点标为 `quarantined`。
   * 原始文本完整保留在 payload_json 中供 AuditLog UI 展示；模型上下文编译器看到
   * `visibility === "quarantined"` 时会自动以中性安全墓碑替换原文。
   */
  public async quarantineTurn(params: QuarantineTurnParams): Promise<readonly string[]> {
    const targetTypes = new Set<string>();
    const roles = params.roles ?? ["user"];
    if (roles.includes("user")) targetTypes.add("USER_SPOKE");
    if (roles.includes("assistant")) targetTypes.add("BOT_SPOKE");
    if (targetTypes.size === 0) return [];

    return this.#database.transaction(() => {
      const rows = this.#database
        .prepare(`
          SELECT seq_id, payload_json
          FROM domain_events
          WHERE session_id = ? AND event_type IN ('USER_SPOKE', 'BOT_SPOKE')
          ORDER BY seq_id ASC
        `)
        .all(params.sessionId);

      const quarantinedIds: string[] = [];
      const updateStmt = this.#database.prepare(`
        UPDATE domain_events
        SET visibility = 'quarantined', quarantine_reason = ?, payload_json = ?
        WHERE seq_id = ?
      `);

      for (const raw of rows) {
        const row = readEventRow(raw);
        const event = deserializeDomainEvent(row.payload_json);
        if (!targetTypes.has(event.type)) continue;
        if (event.type !== "USER_SPOKE" && event.type !== "BOT_SPOKE") continue;
        if (event.turnId !== params.turnId) continue;

        const updated = {
          ...event,
          visibility: "quarantined" as const,
          quarantineReason: params.reason,
        };
        updateStmt.run(params.reason, serializeDomainEvent(updated), row.seq_id);
        quarantinedIds.push(event.eventId);
      }
      return quarantinedIds;
    });
  }

  public close(): void {
    if (this.#ownsDatabase) {
      this.#database.close();
    }
  }
}

export { SqliteEventLog as SQLiteEventLog };
