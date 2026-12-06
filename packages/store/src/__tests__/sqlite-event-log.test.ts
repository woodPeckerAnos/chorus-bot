import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  deserializeDomainEvent,
  serializeDomainEvent,
} from "../domain-event-codec.js";
import { SqliteEventLog } from "../sqlite-event-log.js";
import {
  botSpoke,
  proactiveTrigger,
  userSpoke,
} from "./fixtures.js";

describe("SqliteEventLog", () => {
  let directory: string;
  let databasePath: string;
  let log: SqliteEventLog | undefined;
  let inspector: DatabaseSync | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "chorus-sqlite-"));
    databasePath = path.join(directory, "events.sqlite");
    log = new SqliteEventLog(databasePath);
  });

  afterEach(async () => {
    inspector?.close();
    inspector = undefined;
    log?.close();
    log = undefined;
    await rm(directory, { recursive: true, force: true });
  });

  it("enables WAL and keeps a global append sequence", async () => {
    expect(log).toBeDefined();
    const currentLog = log as SqliteEventLog;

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
    expect(log).toBeDefined();
    const currentLog = log as SqliteEventLog;
    await currentLog.append(userSpoke("session-1", "turn-1", "question"));
    await currentLog.append(proactiveTrigger("session-2"));
    await currentLog.append(botSpoke("session-1", "turn-1", "answer"));
    await currentLog.append(userSpoke("session-1", "turn-2", "pending"));

    expect((await currentLog.replay("session-1")).map((event) => event.seqId)).toEqual([
      1,
      3,
      4,
    ]);
    expect((await currentLog.replay("session-1", 1)).map((event) => event.seqId)).toEqual([
      3,
      4,
    ]);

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
    expect(() => deserializeDomainEvent(JSON.stringify({
      ...event,
      modality: "invalid",
    }))).toThrow("Invalid domain event");

    expect(log).toBeDefined();
    const currentLog = log as SqliteEventLog;
    await expect(currentLog.append({
      ...userSpoke("session-1", "turn-2", "invalid"),
      modality: "invalid",
    } as never)).rejects.toThrow("Invalid domain event");
    expect(await currentLog.replay("session-1")).toEqual([]);
  });

  it("rejects corrupted database JSON at the replay boundary", async () => {
    expect(log).toBeDefined();
    const currentLog = log as SqliteEventLog;
    await currentLog.append(userSpoke("session-1", "turn-1", "valid"));

    inspector = new DatabaseSync(databasePath);
    inspector.prepare("UPDATE domain_events SET event_json = ? WHERE seq_id = 1")
      .run(JSON.stringify({ type: "UNKNOWN" }));
    inspector.close();
    inspector = undefined;

    await expect(currentLog.replay("session-1")).rejects.toThrow(
      "Invalid domain event",
    );
  });
});
