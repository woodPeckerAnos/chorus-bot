import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { DomainEvent } from "@chorus-bot/contracts";

import {
  deserializeDomainEvent,
  parseDomainEvent,
  serializeDomainEvent,
} from "./domain-event-codec.js";
import type {
  ConversationMessage,
  EventLogStore,
} from "./interfaces.js";
import { projectRecentTurns } from "./recent-turns.js";

interface EventRow {
  readonly seq_id: number;
  readonly event_json: string;
}

function readEventRow(value: unknown): EventRow {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("Invalid SQLite event row");
  }
  const row = value as Record<string, unknown>;
  if (typeof row.seq_id !== "number" || typeof row.event_json !== "string") {
    throw new TypeError("Invalid SQLite event row values");
  }
  return { seq_id: row.seq_id, event_json: row.event_json };
}

function readNextSeqId(value: unknown): number {
  if (typeof value !== "object" || value === null) {
    throw new Error("SQLite did not return the next event seqId");
  }
  const nextSeqId = (value as Record<string, unknown>).next_seq_id;
  if (
    typeof nextSeqId !== "number"
    || !Number.isSafeInteger(nextSeqId)
    || nextSeqId < 1
  ) {
    throw new Error("SQLite returned an invalid next event seqId");
  }
  return nextSeqId;
}

/** Node.js >= 22 内置 node:sqlite 实现的追加式事件日志。 */
export class SqliteEventLog implements EventLogStore {
  readonly #database: DatabaseSync;

  public constructor(databasePath: string) {
    if (databasePath.trim().length === 0) {
      throw new TypeError("SQLite database path must not be empty");
    }
    if (databasePath !== ":memory:") {
      mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
    }

    this.#database = new DatabaseSync(databasePath);
    try {
      // WAL 允许读取 replay 与写入 append 并行，且模式会持久化在数据库中。
      this.#database.exec("PRAGMA journal_mode = WAL;");
      this.#database.exec("PRAGMA synchronous = NORMAL;");
      this.#database.exec(`
        CREATE TABLE IF NOT EXISTS domain_events (
          seq_id INTEGER PRIMARY KEY,
          session_id TEXT NOT NULL,
          event_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS domain_events_session_seq
          ON domain_events (session_id, seq_id);
      `);
    } catch (error) {
      this.#database.close();
      throw error;
    }
  }

  public async append(event: DomainEvent): Promise<number> {
    const validated = parseDomainEvent(event);
    this.#database.exec("BEGIN IMMEDIATE;");

    try {
      // BEGIN IMMEDIATE 在读取 MAX(seq_id) 前取得写锁，避免两个连接同时分到
      // 同一个序号。日志没有 UPDATE/DELETE 路径，序号因此只追加、不回收。
      const row = this.#database.prepare(`
        SELECT COALESCE(MAX(seq_id), 0) + 1 AS next_seq_id
        FROM domain_events
      `).get();
      const seqId = readNextSeqId(row);
      const sequenced = { ...validated, seqId } as DomainEvent;
      const eventJson = serializeDomainEvent(sequenced);
      this.#database.prepare(`
        INSERT INTO domain_events (seq_id, session_id, event_json)
        VALUES (?, ?, ?)
      `).run(seqId, validated.sessionId, eventJson);
      this.#database.exec("COMMIT;");
      return seqId;
    } catch (error) {
      try {
        this.#database.exec("ROLLBACK;");
      } catch {
        // 保留原始错误；若事务已提交或连接已断开，ROLLBACK 可能自身失败。
      }
      throw error;
    }
  }

  public async listRecentTurns(
    sessionId: string,
    limit: number,
  ): Promise<readonly ConversationMessage[]> {
    return projectRecentTurns(await this.replay(sessionId), limit);
  }

  public async replay(
    sessionId: string,
    fromSeqId = 0,
  ): Promise<readonly DomainEvent[]> {
    // SQL 同时承担断点过滤与排序，而不是依赖插入或索引的自然返回顺序。
    // seq_id 是全局序号，同一 session 内也因而保留跨事件类型的因果顺序；
    // 断点本身已经消费，所以条件是严格的 seq_id > fromSeqId。
    const rows = this.#database.prepare(`
      SELECT seq_id, event_json
      FROM domain_events
      WHERE session_id = ? AND seq_id > ?
      ORDER BY seq_id ASC
    `).all(sessionId, fromSeqId);

    return rows.map((value) => {
      const row = readEventRow(value);
      const event = deserializeDomainEvent(row.event_json);
      if (event.seqId !== row.seq_id || event.sessionId !== sessionId) {
        throw new Error("Stored event metadata does not match its SQLite row");
      }
      return event;
    });
  }

  public close(): void {
    this.#database.close();
  }
}

export { SqliteEventLog as SQLiteEventLog };
