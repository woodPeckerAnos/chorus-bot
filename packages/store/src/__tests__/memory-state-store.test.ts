import type { MindState } from "@chorus-bot/contracts";
import { describe, expect, it, vi } from "vitest";

import { ConcurrencyError, MemoryStateStore } from "../memory-state-store.js";
import { mindState } from "./fixtures.js";

describe("MemoryStateStore", () => {
  it("creates an isolated initial MindState for each session", async () => {
    const store = new MemoryStateStore();

    const first = await store.get("session-1");
    const second = await store.get("session-2");

    expect(first).toMatchObject({
      sessionId: "session-1",
      stateVersion: 0,
      emotionalState: {},
      verifiedFacts: [],
    });
    expect(second.sessionId).toBe("session-2");
    expect(Date.parse(first.updatedAt)).not.toBeNaN();
  });

  it("stamps stateVersion and updatedAt on every successful update", async () => {
    const store = new MemoryStateStore(mindState("template"));
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-03T04:05:06.000Z"));

    try {
      const updated = await store.update(
        "session-1",
        (current) => ({
          ...current,
          verifiedFacts: [...current.verifiedFacts, "verified"],
        }),
        0,
      );

      expect(updated).toMatchObject({
        sessionId: "session-1",
        stateVersion: 1,
        updatedAt: "2026-02-03T04:05:06.000Z",
        verifiedFacts: ["initial", "verified"],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects stale expectedVersion without running the updater", async () => {
    const store = new MemoryStateStore(mindState("session-1"));
    await store.update("session-1", (current) => ({
      ...current,
      verifiedFacts: ["new"],
    }));
    const updater = vi.fn((current: MindState) => ({
      ...current,
      verifiedFacts: ["must not commit"],
    }));

    const result = store.update("session-1", updater, 0);

    await expect(result).rejects.toMatchObject({
      name: "ConcurrencyError",
      sessionId: "session-1",
      expectedVersion: 0,
      actualVersion: 1,
    });
    await expect(result).rejects.toBeInstanceOf(ConcurrencyError);
    expect(updater).not.toHaveBeenCalled();
    expect((await store.get("session-1")).verifiedFacts).toEqual(["new"]);
  });

  it("allows only one writer when concurrent updates use the same CAS version", async () => {
    const store = new MemoryStateStore(mindState("session-1"));
    const updateWith = (fact: string) =>
      store.update(
        "session-1",
        (current) => ({
          ...current,
          verifiedFacts: [...current.verifiedFacts, fact],
        }),
        0,
      );

    const results = await Promise.allSettled([updateWith("writer-a"), updateWith("writer-b")]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({
      reason: expect.any(ConcurrencyError),
    });
    const state = await store.get("session-1");
    expect(state.stateVersion).toBe(1);
    expect(state.verifiedFacts).toHaveLength(2);
  });

  it("deep-copies constructor, get, updater, and returned state references", async () => {
    const initial = mindState("template");
    const store = new MemoryStateStore(initial);
    initial.verifiedFacts = ["external constructor mutation"];
    initial.emotionalState.mood = "angry";

    const firstGet = await store.get("session-1");
    (firstGet.verifiedFacts as string[]).push("external get mutation");
    firstGet.emotionalState.mood = "external";

    let retainedDraft: MindState | undefined;
    const updated = await store.update("session-1", (current) => {
      retainedDraft = current;
      return {
        ...current,
        recalledMemories: [...current.recalledMemories, "memory"],
      };
    });
    expect(retainedDraft).toBeDefined();
    (retainedDraft as unknown as MindState).emotionalState.mood = "draft mutation";
    (retainedDraft as unknown as MindState).verifiedFacts = ["draft mutation"];
    (updated.recalledMemories as string[]).push("external result mutation");

    const persisted = await store.get("session-1");
    expect(persisted.emotionalState).toEqual({ mood: "calm" });
    expect(persisted.verifiedFacts).toEqual(["initial"]);
    expect(persisted.recalledMemories).toEqual(["memory"]);
  });

  it("leaves state unchanged when the updater throws", async () => {
    const store = new MemoryStateStore(mindState("session-1"));
    const before = await store.get("session-1");

    await expect(
      store.update("session-1", () => {
        throw new Error("updater failed");
      }),
    ).rejects.toThrow("updater failed");

    expect(await store.get("session-1")).toEqual(before);
  });
});
