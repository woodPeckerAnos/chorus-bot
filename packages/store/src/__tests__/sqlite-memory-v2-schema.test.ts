import { describe, expect, it } from "vitest";
import {
  CHORUS_SCHEMA_SQL,
  MEMORY_V2_SCHEMA_SQL,
  openChorusDatabase,
  readTableColumnNames,
} from "../index.js";

describe("SQLite V2 memory schema migrations", () => {
  it("creates all 7 V2 memory tables idempotently on openChorusDatabase", () => {
    const db = openChorusDatabase(":memory:");
    try {
      // 重复执行全量与增量 DDL 必须幂等。
      db.exec(CHORUS_SCHEMA_SQL);
      db.exec(MEMORY_V2_SCHEMA_SQL);

      expect(readTableColumnNames(db, "memory_priority_rules")).toEqual(
        expect.arrayContaining([
          "rule_id",
          "session_id",
          "rule_text",
          "source",
          "active",
          "created_at",
          "updated_at",
        ]),
      );
      expect(readTableColumnNames(db, "memory_nodes")).toEqual(
        expect.arrayContaining([
          "node_id",
          "session_id",
          "content",
          "evidence_quote",
          "context_brief",
          "evidence_turn_ids_json",
          "embedding_model",
          "embedding_dim",
          "embedding_blob",
          "created_seq",
          "event_time",
          "created_at",
        ]),
      );
      expect(readTableColumnNames(db, "memory_annotations")).toEqual(
        expect.arrayContaining([
          "annotation_id",
          "session_id",
          "target_node_id",
          "note",
          "source_turn_id",
          "created_seq",
        ]),
      );
      expect(readTableColumnNames(db, "working_canvas_snapshots")).toEqual(
        expect.arrayContaining([
          "canvas_version",
          "sha256_hash",
          "content_markdown",
          "referenced_node_ids_json",
          "char_count",
          "hard_limit_chars",
          "trigger_reason",
          "trigger_seq",
        ]),
      );
      expect(readTableColumnNames(db, "working_canvas_chapters")).toEqual(
        expect.arrayContaining([
          "id",
          "session_id",
          "chapter_index",
          "summary",
          "archived_markdown",
          "source_snapshot_version",
          "estimated_tokens",
          "created_at",
        ]),
      );
      expect(readTableColumnNames(db, "memory_pragmatics")).toEqual(
        expect.arrayContaining([
          "session_id",
          "cue_key",
          "last_mentioned_at",
          "last_mentioned_seq",
          "last_initiated_by",
          "mention_timestamps_json",
        ]),
      );
      expect(readTableColumnNames(db, "miss_recall_audits")).toEqual(
        expect.arrayContaining([
          "audit_id",
          "session_id",
          "turn_id",
          "detected_seq",
          "user_correction_text",
          "missed_node_id",
          "retrieval_score",
          "surfaced_to_canvas_agent",
        ]),
      );
    } finally {
      db.close();
    }
  });

  it("enforces source check on memory_priority_rules and foreign key cascade on memory_nodes", () => {
    const db = openChorusDatabase(":memory:");
    try {
      const now = "2026-12-16T00:00:00.000Z";
      // 非法 source 必须被 CHECK 约束拒绝。
      expect(() => {
        db.prepare(`
          INSERT INTO memory_priority_rules (rule_id, session_id, rule_text, source, active, created_at, updated_at)
          VALUES (?, ?, ?, ?, 1, ?, ?)
        `).run("r1", "s1", "非法来源", "MODEL_AUTO", now, now);
      }).toThrow();

      // 事务写入节点、备注与漏检审计，并验证删除节点时级联清理子表。
      db.transaction(() => {
        db.prepare(`
          INSERT INTO memory_nodes (
            node_id, session_id, content, evidence_quote, context_brief,
            evidence_turn_ids_json, embedding_model, embedding_dim, embedding_blob,
            created_seq, event_time, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          "n1",
          "s1",
          "对花生过敏",
          "我花生过敏",
          null,
          JSON.stringify(["t1"]),
          null,
          null,
          null,
          1,
          null,
          now,
        );

        db.prepare(`
          INSERT INTO memory_annotations (
            annotation_id, session_id, target_node_id, note, source_turn_id, created_seq, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run("a1", "s1", "n1", "包括花生酱也不行", "t2", 2, now);

        db.prepare(`
          INSERT INTO miss_recall_audits (
            audit_id, session_id, turn_id, detected_seq, user_correction_text,
            missed_node_id, retrieval_score, surfaced_to_canvas_agent, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
        `).run("audit-1", "s1", "t3", 3, "我都说过我花生过敏", "n1", 0.91, now);
      });

      db.prepare("DELETE FROM memory_nodes WHERE node_id = ?").run("n1");
      const annCount = db.prepare("SELECT COUNT(*) AS count FROM memory_annotations").get() as {
        count: number;
      };
      const auditCount = db.prepare("SELECT COUNT(*) AS count FROM miss_recall_audits").get() as {
        count: number;
      };
      expect(annCount.count).toBe(0);
      expect(auditCount.count).toBe(0);
    } finally {
      db.close();
    }
  });
});
