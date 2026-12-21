import {
  InteractionRequestedPayloadSchema,
  PendingInteractionRecordSchema,
  type InteractionRequestedPayload,
  type PendingInteractionRecord,
} from "@chorus-bot/contracts";
import { PENDING_INTERACTIONS_TABLE_SQL, type SqliteDatabase } from "./sqlite-database.js";

export interface CreatePendingInteractionInput {
  readonly interactionId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly payload: InteractionRequestedPayload;
  readonly expiresAt: number;
  readonly nowMs?: number;
}

export type ResolvePendingInteractionOutcome =
  | { readonly outcome: "resolved"; readonly record: PendingInteractionRecord }
  | { readonly outcome: "already_resolved"; readonly record: PendingInteractionRecord }
  | { readonly outcome: "expired"; readonly record: PendingInteractionRecord }
  | { readonly outcome: "cancelled"; readonly record: PendingInteractionRecord }
  | { readonly outcome: "not_found" };

/**
 * 强交互状态机持久化存储（`pending_interactions` 表）。
 *
 * 状态迁移严格在 SQLite `BEGIN IMMEDIATE` 事务中原子执行：
 * - `pending` -> `resolved`：首次合法提交，写入 `resolution_json`；
 * - `resolved` -> `already_resolved`：幂等返回已有记录，绝不重复触发下游唤醒；
 * - `pending` 且 `nowMs >= expiresAt` -> 自动落盘转为 `expired` 并返回明确状态，绝不抛异常崩溃；
 * - `cancelled` / `expired` -> 保持终态只读返回。
 */
export class SqlitePendingInteractionStore {
  readonly #database: SqliteDatabase;

  public constructor(database: SqliteDatabase) {
    this.#database = database;
    this.#database.exec(PENDING_INTERACTIONS_TABLE_SQL);
  }

  public create(input: CreatePendingInteractionInput): PendingInteractionRecord {
    const validatedPayload = InteractionRequestedPayloadSchema.parse(input.payload);
    const nowMs = input.nowMs ?? Date.now();
    const row = this.#database
      .prepare(`
        INSERT INTO pending_interactions (
          interaction_id, session_id, turn_id, status, payload_json, resolution_json,
          expires_at, created_at, updated_at
        )
        VALUES (?, ?, ?, 'pending', ?, NULL, ?, ?, ?)
        RETURNING interaction_id, session_id, turn_id, status, payload_json, resolution_json,
                  expires_at, created_at, updated_at
      `)
      .get(
        input.interactionId,
        input.sessionId,
        input.turnId,
        JSON.stringify(validatedPayload),
        input.expiresAt,
        nowMs,
        nowMs,
      );
    return this.#parseRow(row);
  }

  public get(interactionId: string): PendingInteractionRecord | null {
    const row = this.#database
      .prepare(`
        SELECT interaction_id, session_id, turn_id, status, payload_json, resolution_json,
               expires_at, created_at, updated_at
        FROM pending_interactions
        WHERE interaction_id = ?
      `)
      .get(interactionId);
    return row === undefined ? null : this.#parseRow(row);
  }

  public listPending(sessionId: string, nowMs = Date.now()): readonly PendingInteractionRecord[] {
    // 顺手把同会话已到期的 pending 交互收敛为 expired，保证读视图与状态机一致。
    this.expireStale(nowMs);
    const rows = this.#database
      .prepare(`
        SELECT interaction_id, session_id, turn_id, status, payload_json, resolution_json,
               expires_at, created_at, updated_at
        FROM pending_interactions
        WHERE session_id = ? AND status = 'pending'
        ORDER BY created_at ASC
      `)
      .all(sessionId);
    return rows.map((row) => this.#parseRow(row));
  }

  /** 原子且幂等地推进强交互状态，避免并发重复点击导致双次唤醒。 */
  public resolve(input: {
    readonly interactionId: string;
    readonly sessionId?: string;
    readonly response: unknown;
    readonly nowMs?: number;
  }): ResolvePendingInteractionOutcome {
    const nowMs = input.nowMs ?? Date.now();
    return this.#database.transaction((): ResolvePendingInteractionOutcome => {
      const existing = this.get(input.interactionId);
      if (existing === null) {
        return { outcome: "not_found" };
      }
      if (input.sessionId !== undefined && existing.sessionId !== input.sessionId) {
        return { outcome: "not_found" };
      }
      if (existing.status === "resolved") {
        return { outcome: "already_resolved", record: existing };
      }
      if (existing.status === "cancelled") {
        return { outcome: "cancelled", record: existing };
      }
      if (existing.status === "expired" || nowMs >= existing.expiresAt) {
        if (existing.status === "pending") {
          const expiredRow = this.#database
            .prepare(`
              UPDATE pending_interactions
              SET status = 'expired', updated_at = ?
              WHERE interaction_id = ?
              RETURNING interaction_id, session_id, turn_id, status, payload_json, resolution_json,
                        expires_at, created_at, updated_at
            `)
            .get(nowMs, input.interactionId);
          return { outcome: "expired", record: this.#parseRow(expiredRow) };
        }
        return { outcome: "expired", record: existing };
      }

      const resolvedRow = this.#database
        .prepare(`
          UPDATE pending_interactions
          SET status = 'resolved', resolution_json = ?, updated_at = ?
          WHERE interaction_id = ? AND status = 'pending'
          RETURNING interaction_id, session_id, turn_id, status, payload_json, resolution_json,
                    expires_at, created_at, updated_at
        `)
        .get(JSON.stringify(input.response ?? null), nowMs, input.interactionId);
      return { outcome: "resolved", record: this.#parseRow(resolvedRow) };
    });
  }

  public cancelByTurn(
    sessionId: string,
    turnId: string,
    nowMs = Date.now(),
  ): readonly PendingInteractionRecord[] {
    return this.#database.transaction(() => {
      const rows = this.#database
        .prepare(`
          UPDATE pending_interactions
          SET status = 'cancelled', updated_at = ?
          WHERE session_id = ? AND turn_id = ? AND status = 'pending'
          RETURNING interaction_id, session_id, turn_id, status, payload_json, resolution_json,
                    expires_at, created_at, updated_at
        `)
        .all(nowMs, sessionId, turnId);
      return rows.map((row) => this.#parseRow(row));
    });
  }

  public expireStale(nowMs = Date.now()): readonly PendingInteractionRecord[] {
    return this.#database.transaction(() => {
      const rows = this.#database
        .prepare(`
          UPDATE pending_interactions
          SET status = 'expired', updated_at = ?
          WHERE status = 'pending' AND expires_at <= ?
          RETURNING interaction_id, session_id, turn_id, status, payload_json, resolution_json,
                    expires_at, created_at, updated_at
        `)
        .all(nowMs, nowMs);
      return rows.map((row) => this.#parseRow(row));
    });
  }

  #parseRow(raw: unknown): PendingInteractionRecord {
    if (typeof raw !== "object" || raw === null) {
      throw new TypeError("Invalid pending_interactions SQLite row");
    }
    const row = raw as Record<string, unknown>;
    const payload: unknown = JSON.parse(String(row.payload_json));
    const resolution: unknown =
      row.resolution_json === null || row.resolution_json === undefined
        ? undefined
        : JSON.parse(String(row.resolution_json));
    return PendingInteractionRecordSchema.parse({
      interactionId: String(row.interaction_id),
      sessionId: String(row.session_id),
      turnId: String(row.turn_id),
      status: String(row.status),
      payload,
      ...(resolution === undefined ? {} : { resolution }),
      expiresAt: Number(row.expires_at),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    });
  }
}
