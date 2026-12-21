import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CHORUS_SCHEMA_SQL, openChorusDatabase, SqliteDatabase } from "../sqlite-database.js";

function readScalar(database: SqliteDatabase, sql: string): unknown {
  const row = database.prepare(sql).get();
  if (typeof row !== "object" || row === null) {
    throw new Error(`Expected a row for ${sql}`);
  }
  return Object.values(row)[0];
}

describe("SqliteDatabase", () => {
  let directory: string;
  let databasePath: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "chorus-database-"));
    databasePath = path.join(directory, "chorus.db");
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("applies the WAL, busy_timeout and foreign_keys pragmas", () => {
    const database = SqliteDatabase.open(databasePath);
    try {
      expect(readScalar(database, "PRAGMA journal_mode;")).toBe("wal");
      expect(readScalar(database, "PRAGMA busy_timeout;")).toBe(5000);
      expect(readScalar(database, "PRAGMA foreign_keys;")).toBe(1);
      expect(readScalar(database, "PRAGMA synchronous;")).toBe(1);
    } finally {
      database.close();
    }
  });

  it("creates missing parent directories before opening a file", () => {
    const nestedPath = path.join(directory, "data", "nested", "chorus.db");
    const database = SqliteDatabase.open(nestedPath);

    try {
      expect(existsSync(nestedPath)).toBe(true);
    } finally {
      database.close();
    }
  });

  it("supports in-memory databases without touching the filesystem", () => {
    const database = SqliteDatabase.open(":memory:");
    try {
      database.exec("CREATE TABLE scratch (id INTEGER PRIMARY KEY);");
      expect(readScalar(database, "SELECT COUNT(*) FROM scratch;")).toBe(0);
      // 内存库没有 WAL 可切换，但连接本身必须可用。
      expect(database.raw.location()).toBeNull();
    } finally {
      database.close();
    }
  });

  it("rejects an empty database path", () => {
    expect(() => SqliteDatabase.open("   ")).toThrow("SQLite database path must not be empty");
  });

  it("creates the chorus schema idempotently", () => {
    const first = openChorusDatabase(databasePath);
    first.close();

    const second = openChorusDatabase(databasePath);
    try {
      // 重复执行整段 schema（组合根 + 单表 store 各自建表）不能报错。
      second.exec(CHORUS_SCHEMA_SQL);
      const objects = second
        .prepare(`
        SELECT name FROM sqlite_master
        WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%'
        ORDER BY name ASC
      `)
        .all()
        .map((row) => String(row.name));

      expect(objects).toEqual([
        "artifacts",
        "consumer_cursors",
        "domain_events",
        "egress_events",
        "idx_artifacts_session",
        "idx_egress_events_session_seq",
        "idx_events_session_seq",
        "idx_ingress_dedup_session",
        "idx_memory_annotations_target_seq",
        "idx_memory_nodes_session_embed",
        "idx_memory_nodes_session_seq",
        "idx_memory_priority_rules_session",
        "idx_miss_recall_audits_session_seq",
        "idx_pending_interactions_session_status",
        "idx_working_canvas_chapters_session_idx",
        "idx_working_canvas_session_ver",
        "ingress_dedup",
        "memory_annotations",
        "memory_nodes",
        "memory_pragmatics",
        "memory_priority_rules",
        "mind_states",
        "miss_recall_audits",
        "pending_interactions",
        "sessions",
        "working_canvas_chapters",
        "working_canvas_snapshots",
      ]);
    } finally {
      second.close();
    }
  });

  it("commits on success and rolls back every statement on failure", () => {
    const database = openChorusDatabase(databasePath);
    try {
      database.exec("CREATE TABLE scratch (id INTEGER PRIMARY KEY, value TEXT NOT NULL);");
      const insert = database.prepare("INSERT INTO scratch (value) VALUES (?)");
      const values = () =>
        database
          .prepare("SELECT value FROM scratch ORDER BY id ASC")
          .all()
          .map((row) => String(row.value));

      expect(
        database.transaction(() => {
          insert.run("committed");
          return insert.run("also committed");
        }),
      ).toMatchObject({ changes: 1 });

      expect(() =>
        database.transaction(() => {
          insert.run("rolled back");
          throw new Error("boom");
        }),
      ).toThrow("boom");

      expect(values()).toEqual(["committed", "also committed"]);
      expect(readScalar(database, "SELECT COUNT(*) FROM scratch;")).toBe(2);
    } finally {
      database.close();
    }
  });

  it("rolls back only the inner savepoint when a nested transaction fails", () => {
    const database = openChorusDatabase(databasePath);
    try {
      database.exec("CREATE TABLE scratch (id INTEGER PRIMARY KEY, value TEXT NOT NULL);");
      const insert = database.prepare("INSERT INTO scratch (value) VALUES (?)");

      database.transaction(() => {
        insert.run("outer");
        expect(() =>
          database.transaction(() => {
            insert.run("inner");
            throw new Error("inner boom");
          }),
        ).toThrow("inner boom");
        insert.run("outer after inner");
      });

      expect(
        database
          .prepare("SELECT value FROM scratch ORDER BY id ASC")
          .all()
          .map((row) => String(row.value)),
      ).toEqual(["outer", "outer after inner"]);
    } finally {
      database.close();
    }
  });

  it("closes idempotently and reports the closed state", () => {
    const database = openChorusDatabase(databasePath);

    expect(database.closed).toBe(false);
    database.close();
    database.close();

    expect(database.closed).toBe(true);
    expect(() => database.exec("SELECT 1;")).toThrow();
  });
});
