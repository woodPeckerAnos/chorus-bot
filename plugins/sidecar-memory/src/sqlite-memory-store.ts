import { DatabaseSync } from "node:sqlite";

import type { SqliteVecOptions, StoredMemory } from "./types.js";

interface MemoryRow {
  readonly id: number | bigint;
  readonly session_id: string;
  readonly summary: string;
  readonly keywords_json: string;
  readonly extractor: "llm" | "deterministic";
  readonly created_at: string;
}

export interface CommittedTurnRecord {
  readonly turnId: number;
  readonly committedAt: string;
}

function parseKeywords(json: string): readonly string[] {
  try {
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value)) return [];
    return Object.freeze(value.filter((item): item is string => typeof item === "string"));
  } catch {
    // 损坏的单行关键词不应让整个会话失去记忆；摘要本身仍可返回。
    return [];
  }
}

function toMemory(row: MemoryRow): StoredMemory {
  return Object.freeze({
    id: Number(row.id),
    sessionId: row.session_id,
    summary: row.summary,
    keywords: parseKeywords(row.keywords_json),
    extractor: row.extractor,
    createdAt: row.created_at,
  });
}

/**
 * node:sqlite 的同步窄查询非常适合 80ms 热路径：没有网络、序列化进程跳转
 * 或连接池等待。所有查询都有 session 索引与 LIMIT，SQLite-vec 不参与基础召回。
 */
export class SqliteMemoryStore {
  readonly #database: DatabaseSync;
  #sqliteVecLoaded = false;
  #closed = false;

  public constructor(databasePath: string, sqliteVec?: SqliteVecOptions) {
    this.#database = new DatabaseSync(databasePath);
    // 文件库使用 WAL 降低读写互相阻塞；内存库会自动忽略不适用的 WAL 模式。
    this.#database.exec("PRAGMA journal_mode = WAL;");
    this.#database.exec("PRAGMA synchronous = NORMAL;");
    this.#database.exec("PRAGMA foreign_keys = ON;");
    // 热路径绝不等待其他连接释放锁；内核超时之外，插件自身也不应被 busy 拖住。
    this.#database.exec("PRAGMA busy_timeout = 0;");
    this.#database.exec(`
      CREATE TABLE IF NOT EXISTS memory_turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        user_text TEXT NOT NULL,
        actual_bot_spoken_text TEXT NOT NULL,
        committed_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS memory_turns_session_id_id
        ON memory_turns(session_id, id DESC);

      CREATE TABLE IF NOT EXISTS long_term_memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        turn_id INTEGER NOT NULL UNIQUE REFERENCES memory_turns(id),
        session_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        keywords_json TEXT NOT NULL,
        extractor TEXT NOT NULL CHECK (extractor IN ('llm', 'deterministic')),
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS long_term_memories_session_id_id
        ON long_term_memories(session_id, id DESC);
    `);

    if (sqliteVec !== undefined) this.#loadSqliteVec(sqliteVec);
  }

  public get sqliteVecLoaded(): boolean {
    return this.#sqliteVecLoaded;
  }

  /** 原始输入先落盘，与之后的 LLM 提取解耦，失败也不会丢原始轮次。 */
  public appendTurn(input: {
    readonly sessionId: string;
    readonly userText: string;
    readonly actualBotSpokenText: string;
    readonly committedAt: string;
  }): CommittedTurnRecord {
    const result = this.#database.prepare(`
      INSERT INTO memory_turns (
        session_id, user_text, actual_bot_spoken_text, committed_at
      ) VALUES (?, ?, ?, ?)
    `).run(
      input.sessionId,
      input.userText,
      input.actualBotSpokenText,
      input.committedAt,
    );
    return { turnId: Number(result.lastInsertRowid), committedAt: input.committedAt };
  }

  public saveMemory(input: {
    readonly turnId: number;
    readonly sessionId: string;
    readonly summary: string;
    readonly keywords: readonly string[];
    readonly extractor: "llm" | "deterministic";
    readonly createdAt: string;
  }): StoredMemory {
    const result = this.#database.prepare(`
      INSERT INTO long_term_memories (
        turn_id, session_id, summary, keywords_json, extractor, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      input.turnId,
      input.sessionId,
      input.summary,
      JSON.stringify(input.keywords),
      input.extractor,
      input.createdAt,
    );
    return Object.freeze({
      id: Number(result.lastInsertRowid),
      sessionId: input.sessionId,
      summary: input.summary,
      keywords: Object.freeze([...input.keywords]),
      extractor: input.extractor,
      createdAt: input.createdAt,
    });
  }

  public listRecentMemories(sessionId: string, limit: number): readonly StoredMemory[] {
    const rows = this.#database.prepare(`
      SELECT id, session_id, summary, keywords_json, extractor, created_at
      FROM long_term_memories
      WHERE session_id = ?
      ORDER BY id DESC
      LIMIT ?
    `).all(sessionId, limit) as unknown as readonly MemoryRow[];
    return Object.freeze(rows.map(toMemory));
  }

  public close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#database.close();
  }

  #loadSqliteVec(options: SqliteVecOptions): void {
    try {
      // 扩展只在构造阶段显式加载；失败是能力降级而非插件构造失败。
      this.#database.enableLoadExtension(true);
      this.#database.loadExtension(options.extensionPath);
      this.#sqliteVecLoaded = true;
    } catch (error) {
      this.#sqliteVecLoaded = false;
      try {
        options.onLoadError?.(error);
      } catch {
        // 可观测性回调不能反过来阻断关键词降级。
      }
    } finally {
      try {
        this.#database.enableLoadExtension(false);
      } catch {
        // 某些 Node 构建不支持扩展开关；加载错误已经按可选能力处理。
      }
    }
  }
}
