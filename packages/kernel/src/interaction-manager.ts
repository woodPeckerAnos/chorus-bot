import { randomUUID } from "node:crypto";
import type {
  InteractionKind,
  InteractionOption,
  InteractionRequestedPayload,
  PendingInteractionRecord,
  SteadyEgressEvent,
} from "@chorus-bot/contracts";
import type { SqlitePendingInteractionStore } from "@chorus-bot/store";
import type { EgressEventStream } from "./egress-stream.js";

export type InteractionResumeCallback = (
  record: PendingInteractionRecord,
  response: unknown,
) => void | Promise<void>;

export interface RequestInteractionInput {
  readonly interactionId?: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly kind: InteractionKind;
  readonly title: string;
  readonly prompt: string;
  readonly options?: readonly InteractionOption[];
  readonly schema?: Readonly<Record<string, unknown>>;
  readonly expiresAt: number;
  /** 合法提交后唤醒挂起任务/会话流的回调（仅首次合法解析时执行一次）。 */
  readonly onResolved?: InteractionResumeCallback;
}

export interface ResolveInteractionResult {
  readonly ok: boolean;
  readonly idempotent: boolean;
  readonly status: "resolved" | "expired" | "cancelled" | "not_found";
  readonly record?: PendingInteractionRecord;
}

export interface InteractionManagerOptions {
  readonly store: SqlitePendingInteractionStore;
  readonly egressStream?: EgressEventStream;
  readonly now?: () => number;
  readonly createId?: () => string;
  readonly onResumeError?: (error: unknown) => void;
}

/**
 * 强交互状态机协调器（PendingInteraction + 幂等唤醒 + 稳态事件落盘）。
 *
 * 职责边界：
 * - 负责持久化挂起交互并发出 `interaction_requested` 稳态事件；
 * - 收到 `interaction.resolve` 时经 SQLite 原子事务推进状态：
 *   * 首次合法提交 -> 落盘 `resolved`、发出 `interaction_resolved` 并唤醒挂起回调；
 *   * 重复提交 -> 返回 `{ ok: true, idempotent: true, status: "resolved" }`，不重复唤醒；
 *   * 已过期 / 已取消 / 不存在 -> 返回明确状态对象，绝不抛异常崩溃。
 */
export class InteractionManager {
  readonly #store: SqlitePendingInteractionStore;
  readonly #egressStream: EgressEventStream | undefined;
  readonly #now: () => number;
  readonly #createId: () => string;
  readonly #onResumeError: (error: unknown) => void;
  readonly #continuations = new Map<string, InteractionResumeCallback>();

  public constructor(options: InteractionManagerOptions) {
    this.#store = options.store;
    this.#egressStream = options.egressStream;
    this.#now = options.now ?? (() => Date.now());
    this.#createId = options.createId ?? (() => `ix_${randomUUID().slice(0, 12)}`);
    this.#onResumeError = options.onResumeError ?? ((error) => console.error(error));
  }

  public requestInteraction(input: RequestInteractionInput): {
    readonly record: PendingInteractionRecord;
    readonly event?: SteadyEgressEvent;
  } {
    const interactionId = input.interactionId ?? this.#createId();
    const payload: InteractionRequestedPayload = {
      interactionId,
      kind: input.kind,
      title: input.title,
      prompt: input.prompt,
      ...(input.options === undefined ? {} : { options: [...input.options] }),
      ...(input.schema === undefined ? {} : { schema: { ...input.schema } }),
      expiresAt: input.expiresAt,
    };
    const nowMs = this.#now();
    const record = this.#store.create({
      interactionId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      payload,
      expiresAt: input.expiresAt,
      nowMs,
    });

    if (input.onResolved !== undefined) {
      this.#continuations.set(interactionId, input.onResolved);
    }

    const event = this.#egressStream?.publish({
      sessionId: input.sessionId,
      turnId: input.turnId,
      kind: "interaction_requested",
      payload,
      expiresAt: input.expiresAt,
      createdAt: nowMs,
    });

    return { record, ...(event === undefined ? {} : { event }) };
  }

  public async resolveInteraction(input: {
    readonly interactionId: string;
    readonly sessionId?: string;
    readonly response: unknown;
    readonly nowMs?: number;
  }): Promise<ResolveInteractionResult> {
    const nowMs = input.nowMs ?? this.#now();
    const resolved = this.#store.resolve({
      interactionId: input.interactionId,
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      response: input.response,
      nowMs,
    });

    if (resolved.outcome === "not_found") {
      return { ok: false, idempotent: false, status: "not_found" };
    }
    if (resolved.outcome === "already_resolved") {
      return { ok: true, idempotent: true, status: "resolved", record: resolved.record };
    }
    if (resolved.outcome === "expired") {
      this.#continuations.delete(input.interactionId);
      return { ok: false, idempotent: false, status: "expired", record: resolved.record };
    }
    if (resolved.outcome === "cancelled") {
      this.#continuations.delete(input.interactionId);
      return { ok: false, idempotent: false, status: "cancelled", record: resolved.record };
    }

    // 首次合法推进至 resolved：发布稳态事件并执行一次性的唤醒回调。
    this.#egressStream?.publish({
      sessionId: resolved.record.sessionId,
      turnId: resolved.record.turnId,
      kind: "interaction_resolved",
      payload: {
        interactionId: resolved.record.interactionId,
        status: "resolved",
        response: input.response,
        resolvedAt: nowMs,
      },
      createdAt: nowMs,
    });

    const resume = this.#continuations.get(resolved.record.interactionId);
    this.#continuations.delete(resolved.record.interactionId);
    if (resume !== undefined) {
      try {
        await resume(resolved.record, input.response);
      } catch (error: unknown) {
        this.#onResumeError(error);
      }
    }

    return { ok: true, idempotent: false, status: "resolved", record: resolved.record };
  }

  public listPending(sessionId: string): readonly PendingInteractionRecord[] {
    return this.#store.listPending(sessionId, this.#now());
  }

  public cancelTurnInteractions(
    sessionId: string,
    turnId: string,
  ): readonly PendingInteractionRecord[] {
    const nowMs = this.#now();
    const cancelled = this.#store.cancelByTurn(sessionId, turnId, nowMs);
    for (const record of cancelled) {
      this.#continuations.delete(record.interactionId);
      this.#egressStream?.publish({
        sessionId: record.sessionId,
        turnId: record.turnId,
        kind: "interaction_resolved",
        payload: {
          interactionId: record.interactionId,
          status: "cancelled",
          resolvedAt: nowMs,
        },
        createdAt: nowMs,
      });
    }
    return cancelled;
  }
}
