import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { MindState } from "@chorus-bot/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConcurrencyError, createInitialMindState } from "../memory-state-store.js";
import { openChorusDatabase } from "../sqlite-database.js";
import { SqliteMindStateStore } from "../sqlite-state-store.js";
import { mindState } from "./fixtures.js";

describe("SqliteMindStateStore", () => {
  let directory: string;
  let databasePath: string;
  let store: SqliteMindStateStore | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "chorus-mind-state-"));
    databasePath = path.join(directory, "chorus.db");
  });

  afterEach(async () => {
    store?.close();
    store = undefined;
    await rm(directory, { recursive: true, force: true });
  });

  function open(): SqliteMindStateStore {
    store = new SqliteMindStateStore(databasePath);
    return store;
  }

  it("returns the same initial MindState as the memory store without writing a row", async () => {
    const database = openChorusDatabase(databasePath);
    const current = new SqliteMindStateStore(database);
    store = current;

    const state = await current.get("session-1");
    const reference = createInitialMindState("session-1");

    expect(Object.keys(state).sort()).toEqual(Object.keys(reference).sort());
    expect(state).toMatchObject({
      sessionId: "session-1",
      stateVersion: 0,
      emotionalState: {},
      recalledMemories: [],
      verifiedFacts: [],
      pendingSparks: [],
      passthroughSlots: {},
    });
    expect(Date.parse(state.updatedAt)).not.toBeNaN();
    // 读取不存在的会话不能留下占位行，否则版本号会凭空从 1 开始。
    expect(database.prepare("SELECT COUNT(*) AS count FROM mind_states").get()).toMatchObject({
      count: 0,
    });

    database.close();
  });

  it("stamps stateVersion and updatedAt on every successful update", async () => {
    const current = open();

    const first = await current.update(
      "session-1",
      (state) => ({
        ...state,
        verifiedFacts: [...state.verifiedFacts, "verified"],
      }),
      0,
    );
    const second = await current.update(
      "session-1",
      (state) => ({
        ...state,
        verifiedFacts: [...state.verifiedFacts, "also verified"],
      }),
      1,
    );

    expect(first).toMatchObject({
      sessionId: "session-1",
      stateVersion: 1,
      verifiedFacts: ["verified"],
    });
    expect(second).toMatchObject({
      sessionId: "session-1",
      stateVersion: 2,
      verifiedFacts: ["verified", "also verified"],
    });
    expect(Date.parse(second.updatedAt)).not.toBeNaN();
    expect(await current.get("session-1")).toEqual(second);
  });

  it("rejects a stale expectedVersion without running the updater", async () => {
    const current = open();
    await current.update("session-1", (state) => ({
      ...state,
      verifiedFacts: ["new"],
    }));
    const updater = vi.fn((state: MindState) => ({
      ...state,
      verifiedFacts: ["must not commit"],
    }));

    const result = current.update("session-1", updater, 0);

    await expect(result).rejects.toMatchObject({
      name: "ConcurrencyError",
      sessionId: "session-1",
      expectedVersion: 0,
      actualVersion: 1,
    });
    await expect(result).rejects.toBeInstanceOf(ConcurrencyError);
    expect(updater).not.toHaveBeenCalled();
    expect((await current.get("session-1")).verifiedFacts).toEqual(["new"]);
  });

  it("rolls back and leaves the state unchanged when the updater throws", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-03T04:05:06.000Z"));

    try {
      const database = openChorusDatabase(databasePath);
      const current = new SqliteMindStateStore(database);
      store = current;
      const before = await current.get("session-1");

      await expect(
        current.update("session-1", () => {
          throw new Error("updater failed");
        }),
      ).rejects.toThrow("updater failed");

      expect(await current.get("session-1")).toEqual(before);
      expect(database.prepare("SELECT COUNT(*) AS count FROM mind_states").get()).toMatchObject({
        count: 0,
      });

      // 已提交的状态同样不能被失败的后续更新污染。
      const committed = await current.update("session-1", (state) => ({
        ...state,
        verifiedFacts: ["committed"],
      }));
      await expect(
        current.update("session-1", () => {
          throw new Error("updater failed again");
        }),
      ).rejects.toThrow("updater failed again");

      expect(await current.get("session-1")).toEqual(committed);
      expect(committed.stateVersion).toBe(1);

      database.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the version strictly monotonic and never reuses one", async () => {
    const current = open();
    const versions: number[] = [];

    for (let index = 0; index < 3; index += 1) {
      const next = await current.update("session-1", (state) => ({
        ...state,
        recalledMemories: [...state.recalledMemories, `memory-${index}`],
      }));
      versions.push(next.stateVersion);
    }

    expect(versions).toEqual([1, 2, 3]);
    expect((await current.get("session-1")).recalledMemories).toEqual([
      "memory-0",
      "memory-1",
      "memory-2",
    ]);
  });

  it("restores stateVersion and content after closing and reopening", async () => {
    const first = open();
    const template = mindState("session-1");
    const committed = await first.update("session-1", () => ({
      ...template,
      verifiedFacts: ["persisted"],
      pendingSparks: [
        {
          sparkId: "spark-1",
          capId: "cap-1",
          summary: "summary",
          urgency: "INTERRUPT" as const,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    }));
    const again = await first.update(
      "session-1",
      (state) => ({
        ...state,
        recalledMemories: ["memory"],
      }),
      committed.stateVersion,
    );
    first.close();
    store = undefined;

    const reopened = open();
    expect(await reopened.get("session-1")).toEqual(again);
    expect(again.stateVersion).toBe(2);

    // 重开后版本号接着往下走，不回退到 1。
    const next = await reopened.update("session-1", (state) => ({
      ...state,
      verifiedFacts: [...state.verifiedFacts, "after reopen"],
    }));
    expect(next.stateVersion).toBe(3);
    expect(next.verifiedFacts).toEqual(["persisted", "after reopen"]);
  });

  it("throws a ConcurrencyError when the CAS fence loses", async () => {
    const database = openChorusDatabase(databasePath);
    const current = new SqliteMindStateStore(database);
    store = current;
    await current.update("session-1", (state) => ({
      ...state,
      verifiedFacts: ["committed"],
    }));

    // 同一个事务里把版本号顶掉，模拟另一个写者抢先提交：随后带
    // state_version = 1 栅栏的 UPDATE 必须一行都改不到。
    const result = current.update("session-1", (state) => {
      database
        .prepare("UPDATE mind_states SET state_version = 99 WHERE session_id = ?")
        .run("session-1");
      return { ...state, verifiedFacts: ["must not commit"] };
    });

    await expect(result).rejects.toMatchObject({
      name: "ConcurrencyError",
      sessionId: "session-1",
      expectedVersion: 1,
      actualVersion: 99,
    });
    // 失败的更新整体回滚，之前的提交原样保留。
    const stored = await current.get("session-1");
    expect(stored.stateVersion).toBe(1);
    expect(stored.verifiedFacts).toEqual(["committed"]);

    database.close();
  });

  it("validates stored JSON instead of trusting the database", async () => {
    const database = openChorusDatabase(databasePath);
    const current = new SqliteMindStateStore(database);
    store = current;
    const insert = database.prepare(`
      INSERT INTO mind_states (session_id, state_version, state_json, updated_at)
      VALUES (?, ?, ?, ?)
    `);

    insert.run("broken", 0, '{"sessionId":"broken"}', "2026-01-01T00:00:00.000Z");
    await expect(current.get("broken")).rejects.toThrow();

    // 行键与快照里的 sessionId 对不上时同样必须报错，而不是读出一份错位状态。
    insert.run(
      "mismatch",
      1,
      JSON.stringify({ ...mindState("other-session"), stateVersion: 1 }),
      "2026-01-01T00:00:00.000Z",
    );
    await expect(current.get("mismatch")).rejects.toThrow("does not match row session");

    database.close();
  });

  it("borrows a shared database without taking ownership of it", async () => {
    const database = openChorusDatabase(databasePath);
    const current = new SqliteMindStateStore(database);
    store = current;

    await current.update("session-1", (state) => ({
      ...state,
      verifiedFacts: ["shared"],
    }));
    current.close();

    expect(database.closed).toBe(false);
    expect((await current.get("session-1")).verifiedFacts).toEqual(["shared"]);

    database.close();
  });
});
