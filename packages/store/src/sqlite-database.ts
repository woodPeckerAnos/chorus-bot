import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

/**
 * 组合根共享的一条 SQLite 连接。
 *
 * 事件日志、MindState、产物索引与会话注册表必须看到彼此的写入（同一个
 * 文件、同一份 schema），因此由组合根打开一次、传给各个 store；store 自己
 * 不再各自开连接。否则同一进程内会出现多个写者互相等锁，WAL 下还会让
 * “写入后立刻读取”退化成跨连接可见性问题。
 */
export class SqliteDatabase {
  readonly #database: DatabaseSync;
  #closed = false;
  /** 当前事务嵌套深度；0 表示不在事务中。 */
  #transactionDepth = 0;

  public constructor(database: DatabaseSync) {
    this.#database = database;
  }

  /**
   * 打开（或创建）数据库文件并应用统一 PRAGMA。
   *
   * 目录先建好，是因为 Node 不会替我们创建父目录；`:memory:` 没有文件，
   * 因此跳过。PRAGMA 失败时必须关闭连接，否则句柄会泄漏到进程退出。
   */
  public static open(databasePath: string): SqliteDatabase {
    if (typeof databasePath !== "string" || databasePath.trim().length === 0) {
      throw new TypeError("SQLite database path must not be empty");
    }
    if (databasePath !== ":memory:") {
      mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
    }

    const database = new SqliteDatabase(new DatabaseSync(databasePath));
    try {
      database.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;
        PRAGMA foreign_keys = ON;
      `);
    } catch (error) {
      database.close();
      throw error;
    }
    return database;
  }

  /** 底层连接；仅用于 PRAGMA 巡检等确实需要原生 API 的场景。 */
  public get raw(): DatabaseSync {
    return this.#database;
  }

  public exec(sql: string): void {
    this.#database.exec(sql);
  }

  public prepare(sql: string): StatementSync {
    return this.#database.prepare(sql);
  }

  /**
   * 在事务内同步执行 fn；fn 抛错时回滚并原样抛出。
   *
   * 最外层用 BEGIN IMMEDIATE：事务一开始就取得写锁，避免“先读后写”类
   * 事务在升级锁时才发现冲突而白跑一遍（读事务升级失败会直接报 SQLITE_BUSY，
   * 无法靠 busy_timeout 等待）。
   *
   * 嵌套调用用 SAVEPOINT 而不是直接拒绝：store 之间存在组合调用（例如
   * touch 内部会先 ensure），拒绝会让调用方不得不复制事务边界，迟早漏掉
   * 一处。内层回滚只撤销内层的写入，外层仍可继续并提交。
   */
  public transaction<T>(fn: () => T): T {
    const depth = this.#transactionDepth;
    const savepoint = `chorus_savepoint_${depth}`;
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
          // ROLLBACK TO 只撤销到保存点，事务本身仍在；必须再 RELEASE 才能
          // 清掉保存点，否则外层提交时会残留一个无用的保存点。
          this.#database.exec(`ROLLBACK TO ${savepoint};`);
          this.#database.exec(`RELEASE ${savepoint};`);
        }
      } catch {
        // 保留原始错误：SQLite 在某些错误（如磁盘满）下会自动回滚事务，
        // 此时再 ROLLBACK 本身就会失败，不能用它覆盖真正的原因。
      }
      throw error;
    } finally {
      this.#transactionDepth = depth;
    }
  }

  /** 幂等：组合根与各个 store 的 dispose 可能都会调用一次。 */
  public close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#database.close();
  }

  public get closed(): boolean {
    return this.#closed;
  }
}

export const SESSIONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

export const DOMAIN_EVENTS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS domain_events (
    seq_id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'normal',
    quarantine_reason TEXT
  );
`;

export const DOMAIN_EVENTS_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_events_session_seq
    ON domain_events(session_id, seq_id);
`;

export const MIND_STATES_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS mind_states (
    session_id TEXT PRIMARY KEY,
    state_version INTEGER NOT NULL,
    state_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

export const ARTIFACTS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS artifacts (
    artifact_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    file_path TEXT NOT NULL,
    byte_size INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
`;

export const ARTIFACTS_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_artifacts_session
    ON artifacts(session_id, created_at);
`;

/**
 * V2 记忆子系统 7 张无语义枚举表（幂等增量迁移）。
 *
 * 1. memory_priority_rules：Priority 护栏层，与自主画布物理隔离；
 * 2. memory_nodes：不可变冷库底座，记录模型与维度以隔离向量空间；
 * 3. memory_annotations：非破坏性自由备注，外键级联至 memory_nodes；
 * 4. working_canvas_snapshots：自由有界工作画布当前活跃页的不可变版本快照；
 * 5. working_canvas_chapters：画布写满翻页（`seal_and_fork`）产生的不可变旧页章节归档表（严禁污染 `memory_nodes`）；
 * 6. memory_pragmatics：零 LLM 客观语用遥测账本；
 * 7. miss_recall_audits：漏检反查审计记录。
 */
export const MEMORY_PRIORITY_RULES_TABLE_SQL = `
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
`;

export const MEMORY_NODES_TABLE_SQL = `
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
`;

export const MEMORY_ANNOTATIONS_TABLE_SQL = `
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
`;

export const WORKING_CANVAS_SNAPSHOTS_TABLE_SQL = `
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
`;

export const WORKING_CANVAS_CHAPTERS_TABLE_SQL = `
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
`;

export const MEMORY_PRAGMATICS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS memory_pragmatics (
    session_id TEXT NOT NULL,
    cue_key TEXT NOT NULL,
    last_mentioned_at TEXT,
    last_mentioned_seq INTEGER NOT NULL DEFAULT 0,
    last_initiated_by TEXT CHECK (last_initiated_by IS NULL OR last_initiated_by IN ('user', 'bot')),
    mention_timestamps_json TEXT NOT NULL,
    PRIMARY KEY (session_id, cue_key)
  );
`;

export const MISS_RECALL_AUDITS_TABLE_SQL = `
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

/** V2 记忆子系统全量 DDL，供主库增量迁移与独立测试复用。 */
export const MEMORY_V2_SCHEMA_SQL: string = [
  MEMORY_PRIORITY_RULES_TABLE_SQL,
  MEMORY_NODES_TABLE_SQL,
  MEMORY_ANNOTATIONS_TABLE_SQL,
  WORKING_CANVAS_SNAPSHOTS_TABLE_SQL,
  WORKING_CANVAS_CHAPTERS_TABLE_SQL,
  MEMORY_PRAGMATICS_TABLE_SQL,
  MISS_RECALL_AUDITS_TABLE_SQL,
].join("\n");

/**
 * Ring 0 隔离 I/O 网关增量迁移表（幂等）：
 * 1. egress_events：稳态下行里程碑事件流（单调 seq，不含热态 delta）；
 * 2. consumer_cursors：外层消费者断点续传游标；
 * 3. pending_interactions：强交互状态机持久化；
 * 4. ingress_dedup：基于 idempotencyKey 的上行防重放去重表。
 */
export const EGRESS_EVENTS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS egress_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    expires_at INTEGER,
    created_at INTEGER NOT NULL
  );
`;

export const EGRESS_EVENTS_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_egress_events_session_seq
    ON egress_events(session_id, seq);
`;

export const CONSUMER_CURSORS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS consumer_cursors (
    consumer_id TEXT PRIMARY KEY,
    last_acked_seq INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
`;

export const PENDING_INTERACTIONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS pending_interactions (
    interaction_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'resolved', 'expired', 'cancelled')),
    payload_json TEXT NOT NULL,
    resolution_json TEXT,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_pending_interactions_session_status
    ON pending_interactions(session_id, status, expires_at);
`;

export const INGRESS_DEDUP_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS ingress_dedup (
    idempotency_key TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    response_json TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_ingress_dedup_session
    ON ingress_dedup(session_id, created_at);
`;

export const GATEWAY_MIGRATION_SCHEMA_SQL: string = [
  EGRESS_EVENTS_TABLE_SQL,
  EGRESS_EVENTS_INDEX_SQL,
  CONSUMER_CURSORS_TABLE_SQL,
  PENDING_INTERACTIONS_TABLE_SQL,
  INGRESS_DEDUP_TABLE_SQL,
].join("\n");

/**
 * 完整 schema。拆成上面几段常量，是为了让每个 store 在“单表用法”下也能
 * 只建自己那张表；这里再拼回整体，保证两处结构永不漂移。
 */
export const CHORUS_SCHEMA_SQL: string = [
  SESSIONS_TABLE_SQL,
  DOMAIN_EVENTS_TABLE_SQL,
  DOMAIN_EVENTS_INDEX_SQL,
  MIND_STATES_TABLE_SQL,
  ARTIFACTS_TABLE_SQL,
  ARTIFACTS_INDEX_SQL,
  MEMORY_V2_SCHEMA_SQL,
  GATEWAY_MIGRATION_SCHEMA_SQL,
].join("\n");

/**
 * 幂等为既有 chorus.db 的 domain_events 表补齐可见性隔离列，兼容升级前存量库。
 * 仅在表存在且缺列时执行 ALTER TABLE，不会触碰任何已有历史行。
 */
export function ensureDomainEventVisibilityColumns(database: SqliteDatabase): void {
  const columns = readTableColumnNames(database, "domain_events");
  if (columns.length === 0) return;
  if (!columns.includes("visibility")) {
    database.exec(
      "ALTER TABLE domain_events ADD COLUMN visibility TEXT NOT NULL DEFAULT 'normal';",
    );
  }
  if (!columns.includes("quarantine_reason")) {
    database.exec("ALTER TABLE domain_events ADD COLUMN quarantine_reason TEXT;");
  }
}

/** 打开数据库并幂等地建好全部表；建表失败时关闭连接，避免泄漏句柄。 */
export function openChorusDatabase(databasePath: string): SqliteDatabase {
  const database = SqliteDatabase.open(databasePath);
  try {
    database.exec(CHORUS_SCHEMA_SQL);
    ensureDomainEventVisibilityColumns(database);
  } catch (error) {
    database.close();
    throw error;
  }
  return database;
}

/**
 * 读取表的列名；表不存在时返回空数组。
 *
 * store 用它判断“表是否已由 openChorusDatabase 建好”，从而不必重复执行
 * 建表 DDL。PRAGMA 不支持参数绑定，表名只能拼接，因此调用方必须传入
 * 编译期常量表名，绝不能把外部输入塞进来。
 */
export function readTableColumnNames(database: SqliteDatabase, table: string): readonly string[] {
  const rows = database.prepare(`PRAGMA table_info(${table});`).all();
  return rows.map((row) => String(row.name));
}
