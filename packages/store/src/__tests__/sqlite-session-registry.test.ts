import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SqliteSessionRegistry } from "../session-registry.js";
import { openChorusDatabase } from "../sqlite-database.js";

describe("SqliteSessionRegistry", () => {
  let directory: string;
  let databasePath: string;
  let registry: SqliteSessionRegistry | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "chorus-sessions-"));
    databasePath = path.join(directory, "chorus.db");
  });

  afterEach(async () => {
    registry?.close();
    registry = undefined;
    await rm(directory, { recursive: true, force: true });
  });

  function open(): SqliteSessionRegistry {
    registry = new SqliteSessionRegistry(databasePath);
    return registry;
  }

  it("ensures a session once and keeps its creation time", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-03-01T00:00:00.000Z"));
      const current = open();
      const first = current.ensure("session-1");

      expect(first).toMatchObject({
        sessionId: "session-1",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-01T00:00:00.000Z",
      });
      expect(first.lastActivity).toBe(Date.parse(first.updatedAt));

      vi.setSystemTime(new Date("2026-03-01T00:01:00.000Z"));
      const second = current.ensure("session-1");

      // ensure 只保证“存在”，不刷新活跃时间；created_at 也不允许被改写。
      expect(second).toEqual(first);
      expect(current.list()).toEqual([first]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("touch refreshes updatedAt and creates unknown sessions", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-03-01T00:00:00.000Z"));
      const current = open();
      current.ensure("session-1");
      current.ensure("session-2");

      vi.setSystemTime(new Date("2026-03-01T00:02:00.000Z"));
      current.touch("session-1");
      vi.setSystemTime(new Date("2026-03-01T00:03:00.000Z"));
      current.touch("session-3");

      const sessions = current.list();
      expect(sessions.map((session) => session.sessionId)).toEqual([
        "session-3",
        "session-1",
        "session-2",
      ]);
      expect(sessions[0]).toMatchObject({
        createdAt: "2026-03-01T00:03:00.000Z",
        updatedAt: "2026-03-01T00:03:00.000Z",
      });
      expect(sessions[1]).toMatchObject({
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-01T00:02:00.000Z",
      });
      expect(sessions[1]?.lastActivity).toBe(Date.parse("2026-03-01T00:02:00.000Z"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("orders by updated_at DESC, created_at DESC, session_id ASC", () => {
    const database = openChorusDatabase(databasePath);
    const current = new SqliteSessionRegistry(database);
    registry = current;
    const insert = database.prepare(`
      INSERT INTO sessions (session_id, created_at, updated_at) VALUES (?, ?, ?)
    `);

    insert.run("b", "2026-03-01T00:00:00.000Z", "2026-03-01T00:05:00.000Z");
    insert.run("a", "2026-03-01T00:01:00.000Z", "2026-03-01T00:05:00.000Z");
    insert.run("c", "2026-03-01T00:02:00.000Z", "2026-03-01T00:04:00.000Z");
    insert.run("d", "2026-03-01T00:03:00.000Z", "2026-03-01T00:04:00.000Z");

    expect(current.list().map((session) => session.sessionId)).toEqual([
      "a",
      "b",
      "d",
      "c",
    ]);

    database.close();
  });

  it("restores every historical session after a restart", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-03-01T00:00:00.000Z"));
      const first = open();
      first.ensure("session-1");
      first.ensure("session-2");
      vi.setSystemTime(new Date("2026-03-01T00:01:00.000Z"));
      first.touch("session-2");
      const before = first.list();
      first.close();
      registry = undefined;

      const reopened = open();
      expect(reopened.list()).toEqual(before);
      expect(reopened.ensure("session-1").createdAt).toBe("2026-03-01T00:00:00.000Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects an empty session id", () => {
    const current = open();

    expect(() => current.ensure("")).toThrow(TypeError);
    expect(() => current.touch("")).toThrow(TypeError);
    expect(current.list()).toEqual([]);
  });

  it("borrows a shared database without taking ownership of it", () => {
    const database = openChorusDatabase(databasePath);
    const current = new SqliteSessionRegistry(database);
    registry = current;

    current.ensure("session-1");
    current.close();

    expect(database.closed).toBe(false);
    expect(current.list().map((session) => session.sessionId)).toEqual(["session-1"]);

    database.close();
  });
});
