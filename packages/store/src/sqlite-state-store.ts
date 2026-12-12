import { MindStateSchema, type MindState } from "@chorus-bot/contracts";

import type { MindStateStore, MindStateUpdater } from "./interfaces.js";
import {
  ConcurrencyError,
  createInitialMindState,
} from "./memory-state-store.js";
import {
  MIND_STATES_TABLE_SQL,
  readTableColumnNames,
  SqliteDatabase,
} from "./sqlite-database.js";

interface MindStateRow {
  readonly state_version: number;
  readonly state_json: string;
}

function readMindStateRow(value: unknown): MindStateRow {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("Invalid SQLite mind_states row");
  }
  const row = value as Record<string, unknown>;
  if (
    typeof row.state_version !== "number"
    || typeof row.state_json !== "string"
  ) {
    throw new TypeError("Invalid SQLite mind_states row values");
  }
  return { state_version: row.state_version, state_json: row.state_json };
}

/**
 * 把数据库里的快照还原成 MindState。
 *
 * 数据库内容不可信（可能是旧版本写入的、也可能被外部工具改坏），所以必须
 * 走 JSON.parse + schema 校验，而不是直接 `as MindState`。校验同时会重建
 * 整个对象图，因此返回值天然是深拷贝：调用方怎么改都碰不到库里的数据。
 */
function parseStoredState(sessionId: string, row: MindStateRow): MindState {
  const parsed = MindStateSchema.parse(JSON.parse(row.state_json) as unknown);
  // 行键与快照内的 sessionId、版本列与快照内的 stateVersion 必须一致，
  // 否则 CAS 栅栏保护的就是另一份数据；宁可报错也不要带着错位继续写。
  if (parsed.sessionId !== sessionId) {
    throw new Error(
      `Stored MindState session "${parsed.sessionId}" does not match row `
        + `session "${sessionId}"`,
    );
  }
  if (parsed.stateVersion !== row.state_version) {
    throw new Error(
      `Stored MindState stateVersion ${parsed.stateVersion} does not match `
        + `row state_version ${row.state_version} for session "${sessionId}"`,
    );
  }
  return parsed;
}

/** SQLite 持久化的 MindState 快照存储；update 是事务内的原子 CAS。 */
export class SqliteMindStateStore implements MindStateStore {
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
      if (readTableColumnNames(this.#database, "mind_states").length === 0) {
        this.#database.exec(MIND_STATES_TABLE_SQL);
      }
    } catch (error) {
      if (this.#ownsDatabase) {
        this.#database.close();
      }
      throw error;
    }
  }

  public async get(sessionId: string): Promise<MindState> {
    const row = this.#selectRow(sessionId);
    return row === undefined
      ? createInitialMindState(sessionId)
      : parseStoredState(sessionId, row);
  }

  public async update(
    sessionId: string,
    updater: MindStateUpdater,
    expectedVersion?: number,
  ): Promise<MindState> {
    // 整个“读—校验—改—写”在一个 BEGIN IMMEDIATE 事务里同步完成：
    // updater 只能看到私有副本，也不可能在事务中间被另一个 await 打断。
    return this.#database.transaction(() =>
      this.#updateInTransaction(sessionId, updater, expectedVersion));
  }

  #updateInTransaction(
    sessionId: string,
    updater: MindStateUpdater,
    expectedVersion: number | undefined,
  ): MindState {
    const row = this.#selectRow(sessionId);
    const currentVersion = row === undefined ? 0 : row.state_version;

    // expectedVersion 是必须匹配的写入栅栏，而不是提示：不匹配时绝不执行
    // updater，也不修改状态或时间戳。
    if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
      throw new ConcurrencyError(sessionId, expectedVersion, currentVersion);
    }

    const current = row === undefined
      ? createInitialMindState(sessionId)
      : parseStoredState(sessionId, row);
    // updater 只能看到私有副本；即使它保留引用或稍后修改 draft，也不会
    // 污染已提交状态。
    const draft = structuredClone(current);
    const update = structuredClone(updater(draft));
    const stateVersion = currentVersion + 1;
    if (!Number.isSafeInteger(stateVersion)) {
      throw new RangeError(
        `MindState version exhausted the safe integer range for session `
          + `"${sessionId}"`,
      );
    }

    // 写入前再校验一次：get() 会对库里的快照做 schema 校验，若这里放过
    // 非法快照，会话就会被永久写坏（之后每次 get 都抛错）。
    const next = MindStateSchema.parse({
      ...update,
      sessionId,
      stateVersion,
      updatedAt: new Date().toISOString(),
    });

    // 首次写入时行还不存在：先放一条 version 0 的占位行，让下面带 CAS
    // 条件的 UPDATE 在“新建”和“更新”两条路径上走同一条语句。占位行与
    // 正式行在同一个事务里，changes === 0 抛错时整体回滚，不会留下占位。
    this.#database.prepare(`
      INSERT INTO mind_states (session_id, state_version, state_json, updated_at)
      VALUES (?, 0, ?, ?)
      ON CONFLICT(session_id) DO NOTHING
    `).run(sessionId, JSON.stringify(createInitialMindState(sessionId)), next.updatedAt);

    // WHERE 用本次读取到的版本作 CAS 栅栏：版本号只增不减，冲突方拿不到写权。
    const result = this.#database.prepare(`
      UPDATE mind_states
      SET state_version = ?, state_json = ?, updated_at = ?
      WHERE session_id = ? AND state_version = ?
    `).run(
      next.stateVersion,
      JSON.stringify(next),
      next.updatedAt,
      sessionId,
      currentVersion,
    );

    if (Number(result.changes) === 0) {
      const actual = this.#selectRow(sessionId);
      if (actual === undefined) {
        throw new Error(
          `MindState row for session "${sessionId}" vanished during update`,
        );
      }
      throw new ConcurrencyError(sessionId, currentVersion, actual.state_version);
    }

    return next;
  }

  #selectRow(sessionId: string): MindStateRow | undefined {
    const row = this.#database.prepare(`
      SELECT state_version, state_json
      FROM mind_states
      WHERE session_id = ?
    `).get(sessionId);
    return row === undefined ? undefined : readMindStateRow(row);
  }

  public close(): void {
    if (this.#ownsDatabase) {
      this.#database.close();
    }
  }
}

export { SqliteMindStateStore as SQLiteMindStateStore };
