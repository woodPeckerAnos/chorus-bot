import { INGRESS_DEDUP_TABLE_SQL, type SqliteDatabase } from "./sqlite-database.js";

export interface IngressDedupClaimResult {
  readonly duplicated: boolean;
  readonly turnId: string;
  readonly response?: unknown;
}

/**
 * 基于 `idempotency_key` 主键的上行请求幂等去重表。
 *
 * 防止外层通道或网络超时重试把同一条 `ingress.submit` 重复注入内核触发双倍回复。
 * 并发下依赖 SQLite `INSERT OR IGNORE` 与主键唯一性实现原子抢占。
 */
export class SqliteIngressDedupStore {
  readonly #database: SqliteDatabase;

  public constructor(database: SqliteDatabase) {
    this.#database = database;
    this.#database.exec(INGRESS_DEDUP_TABLE_SQL);
  }

  public claim(input: {
    readonly idempotencyKey: string;
    readonly sessionId: string;
    readonly turnId: string;
    readonly nowMs?: number;
  }): IngressDedupClaimResult {
    const nowMs = input.nowMs ?? Date.now();
    return this.#database.transaction((): IngressDedupClaimResult => {
      const inserted = this.#database
        .prepare(`
          INSERT OR IGNORE INTO ingress_dedup (
            idempotency_key, session_id, turn_id, response_json, created_at
          )
          VALUES (?, ?, ?, NULL, ?)
        `)
        .run(input.idempotencyKey, input.sessionId, input.turnId, nowMs);

      if (inserted.changes === 1) {
        return { duplicated: false, turnId: input.turnId };
      }

      const existing = this.#database
        .prepare(`
          SELECT turn_id, response_json
          FROM ingress_dedup
          WHERE idempotency_key = ?
        `)
        .get(input.idempotencyKey) as
        | { readonly turn_id?: unknown; readonly response_json?: unknown }
        | undefined;

      const parsedResponse =
        typeof existing?.response_json === "string"
          ? (JSON.parse(existing.response_json) as unknown)
          : undefined;
      return {
        duplicated: true,
        turnId: typeof existing?.turn_id === "string" ? existing.turn_id : input.turnId,
        ...(parsedResponse === undefined ? {} : { response: parsedResponse }),
      };
    });
  }

  public recordResponse(idempotencyKey: string, response: unknown): void {
    this.#database
      .prepare(`
        UPDATE ingress_dedup
        SET response_json = ?
        WHERE idempotency_key = ?
      `)
      .run(JSON.stringify(response ?? null), idempotencyKey);
  }
}
