import {
  ConsumerCursorRecordSchema,
  SteadyEgressEventSchema,
  type ConsumerCursorRecord,
  type FailureNotice,
  type InteractionRequestedPayload,
  type InteractionResolvedPayload,
  type SpeechCommitPayload,
  type SteadyEgressEvent,
  type SteadyEgressKind,
  type TurnClosedPayload,
} from "@chorus-bot/contracts";
import {
  CONSUMER_CURSORS_TABLE_SQL,
  EGRESS_EVENTS_INDEX_SQL,
  EGRESS_EVENTS_TABLE_SQL,
  type SqliteDatabase,
} from "./sqlite-database.js";

export type AppendSteadyEgressInput =
  | {
      readonly sessionId: string;
      readonly turnId: string;
      readonly kind: "speech_commit";
      readonly payload: SpeechCommitPayload;
      readonly expiresAt?: number | null;
      readonly createdAt?: number;
    }
  | {
      readonly sessionId: string;
      readonly turnId: string;
      readonly kind: "interaction_requested";
      readonly payload: InteractionRequestedPayload;
      readonly expiresAt?: number | null;
      readonly createdAt?: number;
    }
  | {
      readonly sessionId: string;
      readonly turnId: string;
      readonly kind: "interaction_resolved";
      readonly payload: InteractionResolvedPayload;
      readonly expiresAt?: number | null;
      readonly createdAt?: number;
    }
  | {
      readonly sessionId: string;
      readonly turnId: string;
      readonly kind: "failure_notice";
      readonly payload: FailureNotice;
      readonly expiresAt?: number | null;
      readonly createdAt?: number;
    }
  | {
      readonly sessionId: string;
      readonly turnId: string;
      readonly kind: "turn_closed";
      readonly payload: TurnClosedPayload;
      readonly expiresAt?: number | null;
      readonly createdAt?: number;
    };

export interface PullEgressEventsParams {
  readonly sessionId?: string;
  readonly afterSeq: number;
  readonly limit?: number;
  readonly nowMs?: number;
}

export interface PullEgressEventsResult {
  readonly events: readonly SteadyEgressEvent[];
  /** 补数时因过期或已有后续终态而被自动剪枝跳过的 interactionId 列表。 */
  readonly prunedInteractionIds: readonly string[];
  /** 本次扫描到达的最大原始 seq（含被剪枝事件），供消费者安全 ack 推进游标避免卡死。 */
  readonly lastSeq: number;
  readonly hasMore: boolean;
}

interface RawEgressRow {
  readonly seq: number;
  readonly session_id: string;
  readonly turn_id: string;
  readonly kind: SteadyEgressKind;
  readonly payload_json: string;
  readonly expires_at: number | null;
  readonly created_at: number;
}

/**
 * 稳态下行事件流与消费者游标存储（SQLite 单写者权威）。
 *
 * 设计要点：
 * 1. 所有稳态里程碑事件均经 `egress_events` 分配全局单调递增 `seq`，
 *    热态帧（thought_delta / speech_delta）绝不写入本表。
 * 2. 消费者通过 `afterSeq` 拉取补数，再通过 `ack(consumerId, seq)` 推进游标；
 *    `ack` 保证单调不回退（`MAX(last_acked_seq, seq)`），容忍网络乱序重放。
 * 3. 补数读取时自动执行强交互剪枝：已超过 `expires_at`、或同会话后续已存在
 *    对应 `interaction_resolved` / 同回合 `turn_closed` 的旧 `interaction_requested`
 *    将被跳过并记录在 `prunedInteractionIds`，同时 `lastSeq` 仍前推以便游标越过它。
 */
export class SqliteEgressEventStore {
  readonly #database: SqliteDatabase;

  public constructor(database: SqliteDatabase) {
    this.#database = database;
    this.#database.exec(EGRESS_EVENTS_TABLE_SQL);
    this.#database.exec(EGRESS_EVENTS_INDEX_SQL);
    this.#database.exec(CONSUMER_CURSORS_TABLE_SQL);
  }

  public append(input: AppendSteadyEgressInput): SteadyEgressEvent {
    const createdAt = input.createdAt ?? Date.now();
    // interaction_requested 未显式传顶层 expiresAt 时自动继承 payload.expiresAt，确保剪枝查询走统一索引列。
    const expiresAt =
      input.expiresAt !== undefined
        ? input.expiresAt
        : input.kind === "interaction_requested"
          ? input.payload.expiresAt
          : null;
    const payloadJson = JSON.stringify(input.payload);

    const row = this.#database
      .prepare(`
        INSERT INTO egress_events (session_id, turn_id, kind, payload_json, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        RETURNING seq, session_id, turn_id, kind, payload_json, expires_at, created_at
      `)
      .get(input.sessionId, input.turnId, input.kind, payloadJson, expiresAt, createdAt);

    return this.#parseRow(row);
  }

  /**
   * 游标补数（Pull-Catchup）+ 过期/已终结强交互自动剪枝。
   *
   * 一次查询多取 1 条用于准确判断 `hasMore`；在返回给消费者前检查本批中的
   * `interaction_requested` 是否已被时间过期或被数据库里后续已写入的终态事件覆盖。
   */
  public pull(params: PullEgressEventsParams): PullEgressEventsResult {
    const afterSeq = Math.max(0, Math.floor(params.afterSeq));
    const limit = Math.min(500, Math.max(1, Math.floor(params.limit ?? 100)));
    const nowMs = params.nowMs ?? Date.now();

    const rawRows =
      params.sessionId === undefined
        ? this.#database
            .prepare(`
              SELECT seq, session_id, turn_id, kind, payload_json, expires_at, created_at
              FROM egress_events
              WHERE seq > ?
              ORDER BY seq ASC
              LIMIT ?
            `)
            .all(afterSeq, limit + 1)
        : this.#database
            .prepare(`
              SELECT seq, session_id, turn_id, kind, payload_json, expires_at, created_at
              FROM egress_events
              WHERE session_id = ? AND seq > ?
              ORDER BY seq ASC
              LIMIT ?
            `)
            .all(params.sessionId, afterSeq, limit + 1);

    const hasMore = rawRows.length > limit;
    const slice = hasMore ? rawRows.slice(0, limit) : rawRows;
    const parsed = slice.map((row) => this.#parseRow(row));

    const lastSeq = parsed.length > 0 ? (parsed.at(-1)?.seq ?? afterSeq) : afterSeq;
    const interactionCandidates = parsed.filter((event) => event.kind === "interaction_requested");

    // 仅当本批包含 interaction_requested 时才反查后续终态，避免常规拉取产生额外开销。
    const resolvedIds = new Set<string>();
    const closedTurnKeys = new Set<string>();
    if (interactionCandidates.length > 0) {
      this.#collectTerminalMarkers(afterSeq, params.sessionId, resolvedIds, closedTurnKeys);
    }

    const events: SteadyEgressEvent[] = [];
    const prunedInteractionIds: string[] = [];
    for (const event of parsed) {
      if (event.kind === "interaction_requested") {
        const effectiveExpiresAt = event.expiresAt ?? event.payload.expiresAt;
        const expired = effectiveExpiresAt <= nowMs;
        const alreadyResolved = resolvedIds.has(event.payload.interactionId);
        const turnAlreadyClosed = closedTurnKeys.has(`${event.sessionId}\u0000${event.turnId}`);
        if (expired || alreadyResolved || turnAlreadyClosed) {
          prunedInteractionIds.push(event.payload.interactionId);
          continue;
        }
      }
      events.push(event);
    }

    return { events, prunedInteractionIds, lastSeq, hasMore };
  }

  /** 单调推进消费者游标；较旧 seq 的乱序 ack 会被安全忽略，不回退消费进度。 */
  public ack(consumerId: string, seq: number, nowMs = Date.now()): ConsumerCursorRecord {
    const safeSeq = Math.max(0, Math.floor(seq));
    const row = this.#database
      .prepare(`
        INSERT INTO consumer_cursors (consumer_id, last_acked_seq, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(consumer_id) DO UPDATE SET
          last_acked_seq = MAX(consumer_cursors.last_acked_seq, excluded.last_acked_seq),
          updated_at = excluded.updated_at
        RETURNING consumer_id, last_acked_seq, updated_at
      `)
      .get(consumerId, safeSeq, nowMs);

    return this.#parseCursorRow(row);
  }

  public getCursor(consumerId: string): ConsumerCursorRecord {
    const row = this.#database
      .prepare(`
        SELECT consumer_id, last_acked_seq, updated_at
        FROM consumer_cursors
        WHERE consumer_id = ?
      `)
      .get(consumerId);
    if (row === undefined) {
      return { consumerId, lastAckedSeq: 0, updatedAt: 0 };
    }
    return this.#parseCursorRow(row);
  }

  public listCursors(): readonly ConsumerCursorRecord[] {
    const rows = this.#database
      .prepare(`
        SELECT consumer_id, last_acked_seq, updated_at
        FROM consumer_cursors
        ORDER BY consumer_id ASC
      `)
      .all();
    return rows.map((row) => this.#parseCursorRow(row));
  }

  public latestSeq(sessionId?: string): number {
    const row =
      sessionId === undefined
        ? this.#database.prepare("SELECT COALESCE(MAX(seq), 0) AS latest FROM egress_events").get()
        : this.#database
            .prepare(
              "SELECT COALESCE(MAX(seq), 0) AS latest FROM egress_events WHERE session_id = ?",
            )
            .get(sessionId);
    const latest =
      typeof row === "object" && row !== null ? (row as Record<string, unknown>).latest : 0;
    return typeof latest === "number" && Number.isFinite(latest) ? latest : 0;
  }

  /** 统计某消费者当前尚未确认的积压事件条数，用于背压判定（绝不阻塞写入）。 */
  public countUnacked(consumerId: string, sessionId?: string): number {
    const cursor = this.getCursor(consumerId);
    const row =
      sessionId === undefined
        ? this.#database
            .prepare("SELECT COUNT(*) AS cnt FROM egress_events WHERE seq > ?")
            .get(cursor.lastAckedSeq)
        : this.#database
            .prepare("SELECT COUNT(*) AS cnt FROM egress_events WHERE session_id = ? AND seq > ?")
            .get(sessionId, cursor.lastAckedSeq);
    const count =
      typeof row === "object" && row !== null ? (row as Record<string, unknown>).cnt : 0;
    return typeof count === "number" && Number.isFinite(count) ? count : 0;
  }

  #collectTerminalMarkers(
    afterSeq: number,
    sessionId: string | undefined,
    resolvedIds: Set<string>,
    closedTurnKeys: Set<string>,
  ): void {
    const rows =
      sessionId === undefined
        ? this.#database
            .prepare(`
              SELECT session_id, turn_id, kind, payload_json
              FROM egress_events
              WHERE seq > ? AND kind IN ('interaction_resolved', 'turn_closed')
            `)
            .all(afterSeq)
        : this.#database
            .prepare(`
              SELECT session_id, turn_id, kind, payload_json
              FROM egress_events
              WHERE session_id = ? AND seq > ? AND kind IN ('interaction_resolved', 'turn_closed')
            `)
            .all(sessionId, afterSeq);

    for (const raw of rows) {
      if (typeof raw !== "object" || raw === null) continue;
      const row = raw as Record<string, unknown>;
      const kind = String(row.kind);
      if (kind === "turn_closed") {
        closedTurnKeys.add(`${String(row.session_id)}\u0000${String(row.turn_id)}`);
      } else if (kind === "interaction_resolved") {
        try {
          const payload = JSON.parse(String(row.payload_json)) as Record<string, unknown>;
          if (typeof payload.interactionId === "string") {
            resolvedIds.add(payload.interactionId);
          }
        } catch {
          // 单条损坏载荷不破坏剪枝主流程。
        }
      }
    }
  }

  #parseRow(raw: unknown): SteadyEgressEvent {
    if (typeof raw !== "object" || raw === null) {
      throw new TypeError("Invalid egress_events SQLite row");
    }
    const row = raw as unknown as RawEgressRow;
    const payload: unknown = JSON.parse(row.payload_json);
    return SteadyEgressEventSchema.parse({
      seq: row.seq,
      sessionId: row.session_id,
      turnId: row.turn_id,
      kind: row.kind,
      payload,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    });
  }

  #parseCursorRow(raw: unknown): ConsumerCursorRecord {
    if (typeof raw !== "object" || raw === null) {
      throw new TypeError("Invalid consumer_cursors SQLite row");
    }
    const row = raw as Record<string, unknown>;
    return ConsumerCursorRecordSchema.parse({
      consumerId: String(row.consumer_id),
      lastAckedSeq: Number(row.last_acked_seq),
      updatedAt: Number(row.updated_at),
    });
  }
}
