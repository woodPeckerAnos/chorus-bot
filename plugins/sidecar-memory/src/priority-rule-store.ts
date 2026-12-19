import { randomUUID } from "node:crypto";
import type { PriorityDirective } from "@chorus-bot/contracts";
import type { MemoryDatabase } from "./memory-db.js";

export type PriorityRuleSource = PriorityDirective["source"];

interface PriorityRuleRow {
  readonly rule_id: string;
  readonly session_id: string;
  readonly rule_text: string;
  readonly source: PriorityRuleSource;
  readonly active: number;
  readonly created_at: string;
  readonly updated_at: string;
}

function toDirective(row: PriorityRuleRow): PriorityDirective {
  return Object.freeze({
    ruleId: row.rule_id,
    ruleText: row.rule_text,
    source: row.source,
    createdAt: row.created_at,
  });
}

/**
 * Priority 护栏层确定性 CRUD 管理器。
 *
 * 物理隔离原则：
 * - 仅接受 `USER_EXPLICIT` 与 `SYSTEM` 两种显式来源；
 * - 异步画布整理侧车（AutonomousMemoryPlanner）完全不持有此 store 的写权限，
 *   从架构上杜绝模型在后台整理时意外修改或删除用户钉选的硬规则。
 */
export class PriorityRuleStore {
  readonly #db: MemoryDatabase;
  readonly #now: () => Date;

  public constructor(db: MemoryDatabase, options: { readonly now?: () => Date } = {}) {
    this.#db = db;
    this.#now = options.now ?? (() => new Date());
  }

  public addRule(input: {
    readonly sessionId: string;
    readonly ruleText: string;
    readonly source: PriorityRuleSource;
    readonly ruleId?: string;
  }): PriorityDirective {
    const sessionId = input.sessionId.trim();
    const ruleText = input.ruleText.trim();
    if (sessionId.length === 0) throw new TypeError("sessionId must not be blank.");
    if (ruleText.length === 0) throw new TypeError("ruleText must not be blank.");

    const ruleId = input.ruleId?.trim() || `prio_${randomUUID()}`;
    const timestamp = this.#now().toISOString();
    this.#db
      .prepare(`
      INSERT INTO memory_priority_rules (
        rule_id, session_id, rule_text, source, active, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 1, ?, ?)
    `)
      .run(ruleId, sessionId, ruleText, input.source, timestamp, timestamp);

    return Object.freeze({
      ruleId,
      ruleText,
      source: input.source,
      createdAt: timestamp,
    });
  }

  public updateRule(ruleId: string, ruleText: string): PriorityDirective | null {
    const trimmed = ruleText.trim();
    if (trimmed.length === 0) throw new TypeError("ruleText must not be blank.");
    const timestamp = this.#now().toISOString();
    const result = this.#db
      .prepare(`
      UPDATE memory_priority_rules
      SET rule_text = ?, updated_at = ?
      WHERE rule_id = ?
    `)
      .run(trimmed, timestamp, ruleId);
    if (Number(result.changes) === 0) return null;

    const row = this.#db
      .prepare(`
      SELECT rule_id, session_id, rule_text, source, active, created_at, updated_at
      FROM memory_priority_rules
      WHERE rule_id = ?
    `)
      .get(ruleId) as unknown as PriorityRuleRow | undefined;
    return row === undefined ? null : toDirective(row);
  }

  /** 软停用规则（保留审计记录，不再投影至 MindState.priorityDirectives）。 */
  public deactivateRule(ruleId: string): boolean {
    const timestamp = this.#now().toISOString();
    const result = this.#db
      .prepare(`
      UPDATE memory_priority_rules
      SET active = 0, updated_at = ?
      WHERE rule_id = ? AND active = 1
    `)
      .run(timestamp, ruleId);
    return Number(result.changes) > 0;
  }

  public deleteRule(ruleId: string): boolean {
    const result = this.#db
      .prepare(`
      DELETE FROM memory_priority_rules
      WHERE rule_id = ?
    `)
      .run(ruleId);
    return Number(result.changes) > 0;
  }

  /** 同步读取当前会话全部生效的 Priority 规则，供 MindState 0ms 热投影。 */
  public listActiveDirectives(sessionId: string): readonly PriorityDirective[] {
    if (sessionId.trim().length === 0) return [];
    const rows = this.#db
      .prepare(`
      SELECT rule_id, session_id, rule_text, source, active, created_at, updated_at
      FROM memory_priority_rules
      WHERE session_id = ? AND active = 1
      ORDER BY created_at ASC, rowid ASC
    `)
      .all(sessionId) as unknown as readonly PriorityRuleRow[];
    return Object.freeze(rows.map(toDirective));
  }
}
