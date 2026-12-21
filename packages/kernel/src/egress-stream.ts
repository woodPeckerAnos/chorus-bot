import type {
  ConsumerCursorDiagnostic,
  ConsumerCursorRecord,
  SteadyEgressEvent,
  StreamHintParams,
} from "@chorus-bot/contracts";
import type {
  AppendSteadyEgressInput,
  PullEgressEventsResult,
  SqliteEgressEventStore,
} from "@chorus-bot/store";

export type StreamHintListener = (hint: StreamHintParams) => void | Promise<void>;

export interface RegisterStreamConsumerInput {
  readonly consumerId: string;
  /** 可选只订阅单个会话的 hint；省略则接收全局稳态事件 hint。 */
  readonly sessionId?: string;
  readonly onHint: StreamHintListener;
}

export interface EgressEventStreamOptions {
  /** 单消费者未确认积压上限；超过该值暂停向该消费者推送并标为 lagging，默认 50 条。 */
  readonly maxUnackedThreshold?: number;
  readonly now?: () => number;
}

interface OnlineConsumer {
  readonly consumerId: string;
  readonly sessionId?: string;
  readonly onHint: StreamHintListener;
  lagging: boolean;
}

/**
 * 稳态事件游标流服务（Push-Hint + Pull-Catchup + 单消费者背压隔离）。
 *
 * 关键隔离机制：
 * - 写入稳态事件后仅异步发送轻量 `stream.hint`，不推送完整载荷，内核写入零等待；
 * - 若某个消费者未确认积压超过 `maxUnackedThreshold`（默认 50 条），仅暂停向该消费者
 *   发送 hint 并标记 `lagging = true`，绝不阻塞内核写入与其他健康消费者；
 * - 慢消费者恢复后随时通过 `pull(consumerId, afterSeq, limit)` 追平并调用 `ack` 解除 lagging。
 */
export class EgressEventStream {
  readonly #store: SqliteEgressEventStore;
  readonly #maxUnackedThreshold: number;
  readonly #now: () => number;
  readonly #consumers = new Map<string, OnlineConsumer>();

  public constructor(store: SqliteEgressEventStore, options: EgressEventStreamOptions = {}) {
    this.#store = store;
    this.#maxUnackedThreshold = Math.max(1, Math.floor(options.maxUnackedThreshold ?? 50));
    this.#now = options.now ?? (() => Date.now());
  }

  public get maxUnackedThreshold(): number {
    return this.#maxUnackedThreshold;
  }

  public registerConsumer(input: RegisterStreamConsumerInput): () => void {
    const consumer: OnlineConsumer = {
      consumerId: input.consumerId,
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      onHint: input.onHint,
      lagging:
        this.#store.countUnacked(input.consumerId, input.sessionId) > this.#maxUnackedThreshold,
    };
    this.#consumers.set(input.consumerId, consumer);
    return () => {
      if (this.#consumers.get(input.consumerId) === consumer) {
        this.#consumers.delete(input.consumerId);
      }
    };
  }

  public isConsumerLagging(consumerId: string): boolean {
    const online = this.#consumers.get(consumerId);
    if (online !== undefined) {
      return online.lagging;
    }
    return this.#store.countUnacked(consumerId) > this.#maxUnackedThreshold;
  }

  /** 落盘稳态里程碑事件并异步向健康在线消费者扇出 stream.hint。 */
  public publish(input: AppendSteadyEgressInput): SteadyEgressEvent {
    const event = this.#store.append({
      ...input,
      createdAt: input.createdAt ?? this.#now(),
    });
    const hint: StreamHintParams = {
      sessionId: event.sessionId,
      latestSeq: event.seq,
      turnId: event.turnId,
      kind: event.kind,
    };

    // 异步派发 hint：单消费者回调慢或抛错绝不能反向拖慢或阻断内核主流程。
    queueMicrotask(() => {
      for (const consumer of this.#consumers.values()) {
        if (consumer.sessionId !== undefined && consumer.sessionId !== event.sessionId) {
          continue;
        }
        const unacked = this.#store.countUnacked(consumer.consumerId, consumer.sessionId);
        if (unacked > this.#maxUnackedThreshold) {
          consumer.lagging = true;
          continue;
        }
        consumer.lagging = false;
        try {
          void Promise.resolve(consumer.onHint(hint)).catch(() => undefined);
        } catch {
          // 隔离单个消费者推送异常。
        }
      }
    });

    return event;
  }

  public pull(params: {
    readonly consumerId: string;
    readonly sessionId?: string;
    readonly afterSeq?: number;
    readonly limit?: number;
    readonly nowMs?: number;
  }): PullEgressEventsResult {
    const afterSeq =
      params.afterSeq !== undefined
        ? params.afterSeq
        : this.#store.getCursor(params.consumerId).lastAckedSeq;
    return this.#store.pull({
      ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
      afterSeq,
      ...(params.limit === undefined ? {} : { limit: params.limit }),
      nowMs: params.nowMs ?? this.#now(),
    });
  }

  public ack(consumerId: string, seq: number): ConsumerCursorRecord {
    const record = this.#store.ack(consumerId, seq, this.#now());
    const online = this.#consumers.get(consumerId);
    if (online !== undefined) {
      const unacked = this.#store.countUnacked(consumerId, online.sessionId);
      online.lagging = unacked > this.#maxUnackedThreshold;
    }
    return record;
  }

  public getCursor(consumerId: string): ConsumerCursorRecord {
    return this.#store.getCursor(consumerId);
  }

  /** 返回全部消费者游标与积压诊断快照（供 /api/debug/extensions 实时展示）。 */
  public listConsumerDiagnostics(): readonly ConsumerCursorDiagnostic[] {
    const latestGlobal = this.#store.latestSeq();
    const byId = new Map<string, ConsumerCursorDiagnostic>();

    for (const cursor of this.#store.listCursors()) {
      const online = this.#consumers.get(cursor.consumerId);
      const latestSeq =
        online?.sessionId !== undefined ? this.#store.latestSeq(online.sessionId) : latestGlobal;
      const unackedCount = this.#store.countUnacked(cursor.consumerId, online?.sessionId);
      byId.set(cursor.consumerId, {
        consumerId: cursor.consumerId,
        lastAckedSeq: cursor.lastAckedSeq,
        latestSeq,
        unackedCount,
        lagging: online?.lagging ?? unackedCount > this.#maxUnackedThreshold,
        updatedAt: cursor.updatedAt,
      });
    }

    for (const online of this.#consumers.values()) {
      if (byId.has(online.consumerId)) continue;
      const cursor = this.#store.getCursor(online.consumerId);
      const latestSeq =
        online.sessionId !== undefined ? this.#store.latestSeq(online.sessionId) : latestGlobal;
      const unackedCount = this.#store.countUnacked(online.consumerId, online.sessionId);
      byId.set(online.consumerId, {
        consumerId: online.consumerId,
        lastAckedSeq: cursor.lastAckedSeq,
        latestSeq,
        unackedCount,
        lagging: online.lagging,
        updatedAt: cursor.updatedAt,
      });
    }

    return [...byId.values()].sort((a, b) => a.consumerId.localeCompare(b.consumerId));
  }
}
