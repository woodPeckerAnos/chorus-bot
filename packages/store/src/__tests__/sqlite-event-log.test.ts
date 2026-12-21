import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { deserializeDomainEvent, serializeDomainEvent } from "../domain-event-codec.js";
import { openChorusDatabase } from "../sqlite-database.js";
import { SqliteEventLog } from "../sqlite-event-log.js";
import { botSpoke, proactiveTrigger, userSpoke } from "./fixtures.js";

describe("SqliteEventLog", () => {
  let directory: string;
  let databasePath: string;
  let log: SqliteEventLog | undefined;
  let inspector: DatabaseSync | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "chorus-sqlite-"));
    databasePath = path.join(directory, "events.sqlite");
  });

  afterEach(async () => {
    inspector?.close();
    inspector = undefined;
    log?.close();
    log = undefined;
    await rm(directory, { recursive: true, force: true });
  });

  function open(): SqliteEventLog {
    log = new SqliteEventLog(databasePath);
    return log;
  }

  it("enables WAL and keeps a global append sequence", async () => {
    const currentLog = open();

    await expect(currentLog.append(userSpoke("session-1", "turn-1", "one"))).resolves.toBe(1);
    await expect(currentLog.append(userSpoke("session-2", "turn-1", "two"))).resolves.toBe(2);
    await expect(currentLog.append(botSpoke("session-1", "turn-1", "answer"))).resolves.toBe(3);

    inspector = new DatabaseSync(databasePath);
    const journalMode = inspector.prepare("PRAGMA journal_mode;").get() as {
      journal_mode?: unknown;
    };
    expect(journalMode.journal_mode).toBe("wal");
    expect(existsSync(`${databasePath}-wal`)).toBe(true);
  });

  it("replays in seqId order, resumes exclusively, and survives reopening", async () => {
    const currentLog = open();
    await currentLog.append(userSpoke("session-1", "turn-1", "question"));
    await currentLog.append(proactiveTrigger("session-2"));
    await currentLog.append(botSpoke("session-1", "turn-1", "answer"));
    await currentLog.append(userSpoke("session-1", "turn-2", "pending"));

    expect((await currentLog.replay("session-1")).map((event) => event.seqId)).toEqual([1, 3, 4]);
    expect((await currentLog.replay("session-1", 1)).map((event) => event.seqId)).toEqual([3, 4]);

    currentLog.close();
    log = new SqliteEventLog(databasePath);
    expect(await log.listRecentTurns("session-1", 1)).toEqual([
      { role: "user", text: "question" },
      { role: "assistant", text: "answer" },
      { role: "user", text: "pending" },
    ]);
  });

  it("validates JSON during deserialization instead of trusting stored data", async () => {
    const event = { ...userSpoke("session-1", "turn-1", "valid"), seqId: 1 };
    const serialized = serializeDomainEvent(event);

    expect(deserializeDomainEvent(serialized)).toEqual(event);
    expect(() => deserializeDomainEvent("not json")).toThrow();
    expect(() =>
      deserializeDomainEvent(
        JSON.stringify({
          ...event,
          modality: "invalid",
        }),
      ),
    ).toThrow("Invalid domain event");

    const currentLog = open();
    await expect(
      currentLog.append({
        ...userSpoke("session-1", "turn-2", "invalid"),
        modality: "invalid",
      } as never),
    ).rejects.toThrow("Invalid domain event");
    expect(await currentLog.replay("session-1")).toEqual([]);
  });

  it("rejects corrupted database JSON at the replay boundary", async () => {
    const currentLog = open();
    await currentLog.append(userSpoke("session-1", "turn-1", "valid"));

    inspector = new DatabaseSync(databasePath);
    inspector
      .prepare("UPDATE domain_events SET payload_json = ? WHERE seq_id = 1")
      .run(JSON.stringify({ type: "UNKNOWN" }));
    inspector.close();
    inspector = undefined;

    await expect(currentLog.replay("session-1")).rejects.toThrow("Invalid domain event");
  });

  it("stores the assigned seqId inside payload_json plus event_type and created_at", async () => {
    const currentLog = open();
    const event = userSpoke("session-1", "turn-1", "stored");

    await expect(currentLog.append(event)).resolves.toBe(1);

    inspector = new DatabaseSync(databasePath);
    const row = inspector
      .prepare(`
      SELECT seq_id, event_id, session_id, event_type, payload_json, created_at
      FROM domain_events
      WHERE seq_id = 1
    `)
      .get() as {
      seq_id: number;
      event_id: string;
      session_id: string;
      event_type: string;
      payload_json: string;
      created_at: string;
    };

    expect(row.event_id).toBe(event.eventId);
    expect(row.session_id).toBe("session-1");
    expect(row.event_type).toBe("USER_SPOKE");
    expect(row.created_at).toBe(event.timestamp);
    // payload_json 必须是已经带上 seqId 的完整事件，而不是“待回填”的占位。
    expect(deserializeDomainEvent(row.payload_json)).toEqual({
      ...event,
      seqId: row.seq_id,
    });
  });

  it("rejects a duplicate eventId instead of silently deduplicating", async () => {
    const currentLog = open();
    const event = userSpoke("session-1", "turn-1", "once");

    await expect(currentLog.append(event)).resolves.toBe(1);
    await expect(currentLog.append({ ...event, text: "retried" })).rejects.toThrow(
      `Duplicate domain event id "${event.eventId}"`,
    );

    // 被拒绝的事件既没有写进日志，也没有占掉一个序号。
    expect((await currentLog.replay("session-1")).map((item) => item.type)).toEqual(["USER_SPOKE"]);
    await expect(currentLog.append(botSpoke("session-1", "turn-1", "answer"))).resolves.toBe(2);
  });

  it("migrates a legacy event_json table in place and replays it", async () => {
    const legacyPath = path.join(directory, "legacy.sqlite");
    const legacyEvents = [
      { ...userSpoke("session-1", "turn-1", "legacy question"), seqId: 1 },
      { ...botSpoke("session-1", "turn-1", "legacy answer"), seqId: 2 },
      { ...proactiveTrigger("session-2"), seqId: 3 },
    ];
    const legacy = new DatabaseSync(legacyPath);
    legacy.exec(`
      CREATE TABLE domain_events (
        seq_id INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL,
        event_json TEXT NOT NULL
      );
      CREATE INDEX domain_events_session_seq ON domain_events (session_id, seq_id);
    `);
    const insert = legacy.prepare(`
      INSERT INTO domain_events (seq_id, session_id, event_json) VALUES (?, ?, ?)
    `);
    for (const event of legacyEvents) {
      insert.run(event.seqId, event.sessionId, serializeDomainEvent(event));
    }
    legacy.close();

    const migrated = new SqliteEventLog(legacyPath);
    log = migrated;

    expect(await migrated.replay("session-1")).toEqual(legacyEvents.slice(0, 2));
    expect(await migrated.replay("session-2")).toEqual(legacyEvents.slice(2));
    expect(await migrated.listRecentTurns("session-1", 1)).toEqual([
      { role: "user", text: "legacy question" },
      { role: "assistant", text: "legacy answer" },
    ]);

    inspector = new DatabaseSync(legacyPath);
    expect(
      inspector
        .prepare("PRAGMA table_info(domain_events);")
        .all()
        .map((column) => String(column.name)),
    ).toEqual([
      "seq_id",
      "event_id",
      "session_id",
      "event_type",
      "payload_json",
      "created_at",
      "visibility",
      "quarantine_reason",
    ]);
    expect(
      inspector
        .prepare(`
      SELECT event_id, event_type, created_at FROM domain_events ORDER BY seq_id ASC
    `)
        .all()
        .map((row) => ({
          event_id: String(row.event_id),
          event_type: String(row.event_type),
          created_at: String(row.created_at),
        })),
    ).toEqual([
      {
        event_id: legacyEvents[0]?.eventId,
        event_type: "USER_SPOKE",
        created_at: legacyEvents[0]?.timestamp,
      },
      {
        event_id: legacyEvents[1]?.eventId,
        event_type: "BOT_SPOKE",
        created_at: legacyEvents[1]?.timestamp,
      },
      {
        event_id: legacyEvents[2]?.eventId,
        event_type: "PROACTIVE_TRIGGER",
        created_at: legacyEvents[2]?.timestamp,
      },
    ]);
    // 旧表与旧索引都不应残留，新索引挂在新表上。
    expect(
      inspector
        .prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name LIKE 'domain_events%'
      `)
        .all()
        .map((row) => String(row.name)),
    ).toEqual(["domain_events"]);
    expect(
      inspector
        .prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'domain_events' AND name NOT LIKE 'sqlite_%'
      `)
        .all()
        .map((row) => String(row.name)),
    ).toEqual(["idx_events_session_seq"]);

    // 迁移后 AUTOINCREMENT 接着旧序号继续分配，不会回退或复用。
    await expect(
      migrated.append(userSpoke("session-1", "turn-2", "after migration")),
    ).resolves.toBe(4);
  });

  it("rolls back a failed legacy migration and leaves the old table intact", async () => {
    const legacyPath = path.join(directory, "broken-legacy.sqlite");
    const legacy = new DatabaseSync(legacyPath);
    legacy.exec(`
      CREATE TABLE domain_events (
        seq_id INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL,
        event_json TEXT NOT NULL
      );
    `);
    // 缺少 eventId 的旧行无法满足新表的 NOT NULL 约束，迁移必须整体失败。
    legacy
      .prepare(`
      INSERT INTO domain_events (seq_id, session_id, event_json) VALUES (1, 'session-1', ?)
    `)
      .run(
        JSON.stringify({
          sessionId: "session-1",
          type: "USER_SPOKE",
          timestamp: "2026-01-01T00:00:00.000Z",
        }),
      );
    legacy.close();

    expect(() => new SqliteEventLog(legacyPath)).toThrow(
      "Failed to migrate the legacy domain_events table",
    );

    inspector = new DatabaseSync(legacyPath);
    expect(
      inspector
        .prepare("PRAGMA table_info(domain_events);")
        .all()
        .map((column) => String(column.name)),
    ).toEqual(["seq_id", "session_id", "event_json"]);
    expect(inspector.prepare("SELECT COUNT(*) AS count FROM domain_events;").get()).toMatchObject({
      count: 1,
    });
  });

  it("borrows a shared database without taking ownership of it", async () => {
    const database = openChorusDatabase(path.join(directory, "chorus.db"));
    const shared = new SqliteEventLog(database);

    try {
      await shared.append(userSpoke("session-1", "turn-1", "shared"));
      shared.close();

      // close 必须是 no-op：同库的其他 store 还在用这条连接。
      expect(database.closed).toBe(false);
      expect(await shared.replay("session-1")).toHaveLength(1);
    } finally {
      database.close();
    }
  });
});
