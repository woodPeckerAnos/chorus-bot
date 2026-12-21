import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SAFETY_QUARANTINE_TOMBSTONE } from "@chorus-bot/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteEgressEventStore } from "../egress-event-store.js";
import { SqliteIngressDedupStore } from "../ingress-dedup-store.js";
import { SqlitePendingInteractionStore } from "../pending-interaction-store.js";
import { openChorusDatabase, type SqliteDatabase } from "../sqlite-database.js";
import { SqliteEventLog } from "../sqlite-event-log.js";
import { botSpoke, userSpoke } from "./fixtures.js";

describe("Gateway SQLite 增量迁移与存储原语", () => {
  let directory: string;
  let dbPath: string;
  let db: SqliteDatabase | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "chorus-gateway-store-"));
    dbPath = path.join(directory, "chorus.db");
  });

  afterEach(async () => {
    db?.close();
    db = undefined;
    await rm(directory, { recursive: true, force: true });
  });

  it("对既有无 visibility 列的存量 chorus.db 幂等增量迁移且完整保留旧数据", async () => {
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE domain_events (
        seq_id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    const existing = { ...userSpoke("s1", "t0", "存量消息"), seqId: 1 };
    legacy
      .prepare(
        "INSERT INTO domain_events (seq_id, event_id, session_id, event_type, payload_json, created_at) VALUES (1, ?, 's1', 'USER_SPOKE', ?, ?)",
      )
      .run(existing.eventId, JSON.stringify(existing), existing.timestamp);
    legacy.close();

    db = openChorusDatabase(dbPath);
    const eventLog = new SqliteEventLog(db);
    const replayed = await eventLog.replay("s1");
    expect(replayed).toHaveLength(1);
    expect(replayed[0]?.type === "USER_SPOKE" && replayed[0].text).toBe("存量消息");

    const quarantined = await eventLog.quarantineTurn({
      sessionId: "s1",
      turnId: "t0",
      reason: "INPUT_BLOCKED",
    });
    expect(quarantined).toEqual([existing.eventId]);

    // AuditLog 保留原文与隔离标记；listRecentTurns 自动以安全墓碑替换原文。
    const audit = await eventLog.replay("s1");
    expect(audit[0]?.type === "USER_SPOKE" && audit[0].text).toBe("存量消息");
    expect(audit[0]?.type === "USER_SPOKE" && audit[0].visibility).toBe("quarantined");
    expect(await eventLog.listRecentTurns("s1", 3)).toEqual([
      { role: "user", text: SAFETY_QUARANTINE_TOMBSTONE },
    ]);
  });

  it("游标补数自动剪枝已过期、已解决与回合已关闭的 interaction_requested，且 ack 单调不回退", () => {
    db = openChorusDatabase(dbPath);
    const store = new SqliteEgressEventStore(db);
    const baseNow = 1_700_000_000_000;

    const e1 = store.append({
      sessionId: "s1",
      turnId: "t1",
      kind: "interaction_requested",
      payload: {
        interactionId: "ix-expired",
        kind: "confirm",
        title: "已过期确认",
        prompt: "要继续吗？",
        expiresAt: baseNow + 1_000,
      },
      createdAt: baseNow,
    });
    const e2 = store.append({
      sessionId: "s1",
      turnId: "t2",
      kind: "interaction_requested",
      payload: {
        interactionId: "ix-resolved",
        kind: "select",
        title: "已解决选择",
        prompt: "选一个",
        options: [{ id: "a", label: "A" }],
        expiresAt: baseNow + 60_000,
      },
      createdAt: baseNow + 100,
    });
    const e3 = store.append({
      sessionId: "s1",
      turnId: "t2",
      kind: "interaction_resolved",
      payload: {
        interactionId: "ix-resolved",
        status: "resolved",
        response: { optionId: "a" },
        resolvedAt: baseNow + 200,
      },
      createdAt: baseNow + 200,
    });
    const e4 = store.append({
      sessionId: "s1",
      turnId: "t3",
      kind: "speech_commit",
      payload: { text: "正常稳态消息" },
      createdAt: baseNow + 300,
    });

    const pulled = store.pull({ sessionId: "s1", afterSeq: 0, limit: 20, nowMs: baseNow + 5_000 });
    expect(pulled.prunedInteractionIds).toEqual(["ix-expired", "ix-resolved"]);
    expect(pulled.events.map((item) => item.seq)).toEqual([e3.seq, e4.seq]);
    expect(pulled.lastSeq).toBe(e4.seq);
    expect(e1.seq).toBe(1);
    expect(e2.seq).toBe(2);

    const acked = store.ack("consumer-a", e4.seq);
    expect(acked.lastAckedSeq).toBe(e4.seq);
    // 乱序旧 ack 不回退游标。
    const staleAck = store.ack("consumer-a", 1);
    expect(staleAck.lastAckedSeq).toBe(e4.seq);
  });

  it("PendingInteraction 原子推进、幂等重放与过期保护，以及 IngressDedup 防重放", () => {
    db = openChorusDatabase(dbPath);
    const interactions = new SqlitePendingInteractionStore(db);
    const dedup = new SqliteIngressDedupStore(db);
    const now = 1_700_000_000_000;

    interactions.create({
      interactionId: "ix-1",
      sessionId: "s1",
      turnId: "t1",
      payload: {
        interactionId: "ix-1",
        kind: "confirm",
        title: "发布确认",
        prompt: "确认发布到生产？",
        expiresAt: now + 10_000,
      },
      expiresAt: now + 10_000,
      nowMs: now,
    });

    const first = interactions.resolve({
      interactionId: "ix-1",
      sessionId: "s1",
      response: { confirmed: true },
      nowMs: now + 500,
    });
    expect(first.outcome).toBe("resolved");

    // 重复提交必须幂等成功，不能重复唤醒。
    const duplicate = interactions.resolve({
      interactionId: "ix-1",
      sessionId: "s1",
      response: { confirmed: true },
      nowMs: now + 600,
    });
    expect(duplicate.outcome).toBe("already_resolved");

    // 已过期提交返回明确 expired 状态，不抛异常。
    interactions.create({
      interactionId: "ix-2",
      sessionId: "s1",
      turnId: "t2",
      payload: {
        interactionId: "ix-2",
        kind: "confirm",
        title: "短效确认",
        prompt: "超时测试",
        expiresAt: now + 100,
      },
      expiresAt: now + 100,
      nowMs: now,
    });
    const expired = interactions.resolve({
      interactionId: "ix-2",
      sessionId: "s1",
      response: { confirmed: true },
      nowMs: now + 500,
    });
    expect(expired.outcome).toBe("expired");

    // IngressDedup 防重放
    expect(
      dedup.claim({ idempotencyKey: "k-1", sessionId: "s1", turnId: "t1", nowMs: now }),
    ).toEqual({ duplicated: false, turnId: "t1" });
    dedup.recordResponse("k-1", { accepted: true, turnId: "t1" });
    expect(
      dedup.claim({ idempotencyKey: "k-1", sessionId: "s1", turnId: "t1-retry", nowMs: now + 10 }),
    ).toEqual({
      duplicated: true,
      turnId: "t1",
      response: { accepted: true, turnId: "t1" },
    });
  });

  it("被隔离的 BOT_SPOKE 半截草稿不会污染 listRecentTurns", async () => {
    db = openChorusDatabase(dbPath);
    const eventLog = new SqliteEventLog(db);
    await eventLog.append(userSpoke("s1", "t1", "正常提问"));
    await eventLog.append({
      ...botSpoke("s1", "t1", "半截违规输出"),
      visibility: "quarantined",
      quarantineReason: "OUTPUT_BLOCKED",
    });

    const recent = await eventLog.listRecentTurns("s1", 3);
    expect(recent).toEqual([
      { role: "user", text: "正常提问" },
      { role: "assistant", text: SAFETY_QUARANTINE_TOMBSTONE },
    ]);
  });
});
