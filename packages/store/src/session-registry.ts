import { readTableColumnNames, SESSIONS_TABLE_SQL, SqliteDatabase } from "./sqlite-database.js";

export interface SessionInfo {
  readonly sessionId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** 最近活跃时间，取 `Date.parse(updatedAt)`，便于前端直接排序与展示。 */
  lastActivity: number;
}

/**
 * 会话注册表。
 *
 * 之所以要单独落库：进程重启后调试台仍要能列出历史会话，而不是只剩一个
 * 刚创建的默认会话。注册表只管“有哪些会话、谁最近活跃”，历史事件本身
 * 仍由事件日志负责。
 */
export interface SessionRegistry {
  ensure(sessionId: string): SessionInfo;
  touch(sessionId: string): void;
  list(): readonly SessionInfo[];
}

interface SessionRow {
  readonly session_id: string;
  readonly created_at: string;
  readonly updated_at: string;
}

function readSessionRow(value: unknown): SessionRow {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("Invalid SQLite sessions row");
  }
  const row = value as Record<string, unknown>;
  if (
    typeof row.session_id !== "string" ||
    typeof row.created_at !== "string" ||
    typeof row.updated_at !== "string"
  ) {
    throw new TypeError("Invalid SQLite sessions row values");
  }
  return {
    session_id: row.session_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toSessionInfo(row: SessionRow): SessionInfo {
  return {
    sessionId: row.session_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastActivity: Date.parse(row.updated_at),
  };
}

/** SQLite 持久化的会话注册表。 */
export class SqliteSessionRegistry implements SessionRegistry {
  readonly #database: SqliteDatabase;
  readonly #ownsDatabase: boolean;

  /**
   * 传路径时自己开连接并拥有它；传 SqliteDatabase 时只借用，close 是 no-op，
   * 由组合根统一关闭。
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
      // 表已由 openChorusDatabase 建好时不再执行建表 DDL；单表用法下自己建。
      if (readTableColumnNames(this.#database, "sessions").length === 0) {
        this.#database.exec(SESSIONS_TABLE_SQL);
      }
    } catch (error) {
      if (this.#ownsDatabase) {
        this.#database.close();
      }
      throw error;
    }
  }

  public ensure(sessionId: string): SessionInfo {
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new TypeError("Session id must not be empty");
    }

    // 插入与读取放进同一个事务：ensure 可能被并发调用，拆开写会出现
    // “插入成功但读到的还是旧行”的窗口。
    return this.#database.transaction(() => {
      const now = new Date().toISOString();
      // DO NOTHING 而不是 REPLACE：已存在的会话必须保留最初的 created_at。
      this.#database
        .prepare(`
        INSERT INTO sessions (session_id, created_at, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(session_id) DO NOTHING
      `)
        .run(sessionId, now, now);
      return this.#read(sessionId);
    });
  }

  public touch(sessionId: string): void {
    this.#database.transaction(() => {
      // 先 ensure：会话第一次出现时也要能 touch，否则 UPDATE 静默影响 0 行，
      // 调用方会以为活跃时间已经更新。
      this.ensure(sessionId);
      this.#database
        .prepare(`
        UPDATE sessions SET updated_at = ? WHERE session_id = ?
      `)
        .run(new Date().toISOString(), sessionId);
    });
  }

  public list(): readonly SessionInfo[] {
    // 排序全部交给 SQL：updated_at 相同时（同一毫秒内的多次 touch）用
    // created_at 兜底，最后用 session_id 保证结果稳定可复现。
    const rows = this.#database
      .prepare(`
      SELECT session_id, created_at, updated_at
      FROM sessions
      ORDER BY updated_at DESC, created_at DESC, session_id ASC
    `)
      .all();
    return rows.map((row) => toSessionInfo(readSessionRow(row)));
  }

  #read(sessionId: string): SessionInfo {
    const row = this.#database
      .prepare(`
      SELECT session_id, created_at, updated_at
      FROM sessions
      WHERE session_id = ?
    `)
      .get(sessionId);
    if (row === undefined) {
      // 刚插入却读不到，只可能是行被别的连接删掉了；这属于数据异常，
      // 不能返回一个凭空捏造的 SessionInfo。
      throw new Error(`Session "${sessionId}" vanished right after it was ensured`);
    }
    return toSessionInfo(readSessionRow(row));
  }

  public close(): void {
    if (this.#ownsDatabase) {
      this.#database.close();
    }
  }
}
