import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

/**
 * V2 记忆子系统 SQLite 建表语句（幂等）。
 *
 * 与 `@chorus-bot/store` 中 `MEMORY_V2_SCHEMA_SQL` 保持完全一致，
 * 使 `plugins/sidecar-memory` 在不越权依赖 `@chorus-bot/store` 的前提下，
 * 既能复用组合根传入的 `chorus.db` 连接，也能在单测中独立打开内存/文件库。
 */
export const PLUGIN_MEMORY_V2_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS memory_turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    user_text TEXT NOT NULL,
    actual_bot_spoken_text TEXT NOT NULL,
    committed_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS memory_turns_session_id_id
    ON memory_turns(session_id, id DESC);

  CREATE TABLE IF NOT EXISTS memory_priority_rules (
    rule_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    rule_text TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('USER_EXPLICIT', 'SYSTEM')),
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_memory_priority_rules_session
    ON memory_priority_rules(session_id, active, created_at);

  CREATE TABLE IF NOT EXISTS memory_nodes (
    node_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    content TEXT NOT NULL,
    evidence_quote TEXT NOT NULL,
    context_brief TEXT,
    evidence_turn_ids_json TEXT NOT NULL,
    embedding_model TEXT,
    embedding_dim INTEGER,
    embedding_blob BLOB,
    created_seq INTEGER NOT NULL,
    event_time TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_memory_nodes_session_seq
    ON memory_nodes(session_id, created_seq DESC);
  CREATE INDEX IF NOT EXISTS idx_memory_nodes_session_embed
    ON memory_nodes(session_id, embedding_model, embedding_dim);

  CREATE TABLE IF NOT EXISTS memory_annotations (
    annotation_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    target_node_id TEXT NOT NULL REFERENCES memory_nodes(node_id) ON DELETE CASCADE,
    note TEXT NOT NULL,
    source_turn_id TEXT NOT NULL,
    created_seq INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_memory_annotations_target_seq
    ON memory_annotations(target_node_id, created_seq ASC);

  CREATE TABLE IF NOT EXISTS working_canvas_snapshots (
    snapshot_id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    canvas_version INTEGER NOT NULL,
    sha256_hash TEXT NOT NULL,
    content_markdown TEXT NOT NULL,
    referenced_node_ids_json TEXT NOT NULL,
    char_count INTEGER NOT NULL,
    hard_limit_chars INTEGER NOT NULL,
    trigger_reason TEXT NOT NULL,
    trigger_seq INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (session_id, canvas_version)
  );
  CREATE INDEX IF NOT EXISTS idx_working_canvas_session_ver
    ON working_canvas_snapshots(session_id, canvas_version DESC);

  CREATE TABLE IF NOT EXISTS working_canvas_chapters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    chapter_index INTEGER NOT NULL,
    summary TEXT NOT NULL,
    archived_markdown TEXT NOT NULL,
    source_snapshot_version INTEGER NOT NULL,
    estimated_tokens INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (session_id, chapter_index)
  );
  CREATE INDEX IF NOT EXISTS idx_working_canvas_chapters_session_idx
    ON working_canvas_chapters(session_id, chapter_index ASC);

  CREATE TABLE IF NOT EXISTS memory_pragmatics (
    session_id TEXT NOT NULL,
    cue_key TEXT NOT NULL,
    last_mentioned_at TEXT,
    last_mentioned_seq INTEGER NOT NULL DEFAULT 0,
    last_initiated_by TEXT CHECK (last_initiated_by IS NULL OR last_initiated_by IN ('user', 'bot')),
    mention_timestamps_json TEXT NOT NULL,
    PRIMARY KEY (session_id, cue_key)
  );

  CREATE TABLE IF NOT EXISTS miss_recall_audits (
    audit_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    detected_seq INTEGER NOT NULL,
    user_correction_text TEXT NOT NULL,
    missed_node_id TEXT NOT NULL REFERENCES memory_nodes(node_id) ON DELETE CASCADE,
    retrieval_score REAL NOT NULL,
    surfaced_to_canvas_agent INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_miss_recall_audits_session_seq
    ON miss_recall_audits(session_id, detected_seq DESC);
`;

/**
 * 记忆插件专用的轻量 SQLite 封装。
 *
 * 支持两种模式：
 * 1. 传入路径（含 `:memory:`）：插件自行管理连接并在 close() 时关闭；
 * 2. 传入已打开的 `DatabaseSync`（例如主库 `chorus.db`）：仅借用连接，close() 为空操作。
 */
export class MemoryDatabase {
  readonly #database: DatabaseSync;
  readonly #ownsDatabase: boolean;
  #transactionDepth = 0;
  #closed = false;

  public constructor(databaseOrPath: string | DatabaseSync = ":memory:") {
    if (typeof databaseOrPath === "string") {
      if (databaseOrPath !== ":memory:") {
        mkdirSync(path.dirname(path.resolve(databaseOrPath)), { recursive: true });
      }
      this.#database = new DatabaseSync(databaseOrPath);
      this.#ownsDatabase = true;
      try {
        this.#database.exec(`
          PRAGMA journal_mode = WAL;
          PRAGMA synchronous = NORMAL;
          PRAGMA busy_timeout = 5000;
          PRAGMA foreign_keys = ON;
        `);
      } catch (error) {
        this.#database.close();
        throw error;
      }
    } else {
      this.#database = databaseOrPath;
      this.#ownsDatabase = false;
      this.#database.exec("PRAGMA foreign_keys = ON;");
    }

    try {
      this.#database.exec(PLUGIN_MEMORY_V2_SCHEMA_SQL);
    } catch (error) {
      if (this.#ownsDatabase) {
        this.#database.close();
      }
      throw error;
    }
  }

  public get raw(): DatabaseSync {
    return this.#database;
  }

  public get closed(): boolean {
    return this.#closed;
  }

  public prepare(sql: string): StatementSync {
    return this.#database.prepare(sql);
  }

  public exec(sql: string): void {
    this.#database.exec(sql);
  }

  /**
   * 同步事务包装（严禁在回调内发起任何异步网络/Embedding 请求）。
   * 支持嵌套调用（内层使用 SAVEPOINT）。
   */
  public transaction<T>(fn: () => T): T {
    const depth = this.#transactionDepth;
    const savepoint = `memory_sp_${depth}`;
    this.#database.exec(depth === 0 ? "BEGIN IMMEDIATE;" : `SAVEPOINT ${savepoint};`);
    this.#transactionDepth = depth + 1;
    try {
      const result = fn();
      this.#database.exec(depth === 0 ? "COMMIT;" : `RELEASE ${savepoint};`);
      return result;
    } catch (error) {
      try {
        if (depth === 0) {
          this.#database.exec("ROLLBACK;");
        } else {
          this.#database.exec(`ROLLBACK TO ${savepoint};`);
          this.#database.exec(`RELEASE ${savepoint};`);
        }
      } catch {
        // 保留原始异常，不被回滚失败覆盖。
      }
      throw error;
    } finally {
      this.#transactionDepth = depth;
    }
  }

  public appendTurn(input: {
    readonly sessionId: string;
    readonly userText: string;
    readonly actualBotSpokenText: string;
    readonly committedAt: string;
  }): { readonly turnId: number; readonly committedAt: string } {
    const result = this.#database.prepare(`
      INSERT INTO memory_turns (session_id, user_text, actual_bot_spoken_text, committed_at)
      VALUES (?, ?, ?, ?)
    `).run(
      input.sessionId,
      input.userText,
      input.actualBotSpokenText,
      input.committedAt,
    );
    return { turnId: Number(result.lastInsertRowid), committedAt: input.committedAt };
  }

  public close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#ownsDatabase) {
      this.#database.close();
    }
  }
}
