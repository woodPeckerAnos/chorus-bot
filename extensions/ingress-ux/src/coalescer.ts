import type { InputAmbient, InputEnvelope, InputPart } from "@chorus-bot/contracts";

export interface IngressCoalescerOptions {
  /** 非纯文本包的默认防抖聚合窗；默认 1500ms。 */
  readonly windowMs?: number;
  /** 连续续期允许的最长挂起上限；默认 6000ms，防止持续发图导致无限等待。 */
  readonly maxWaitMs?: number;
  /** 聚合完成后的统一回调（可同步或异步）。 */
  readonly onFlush: (merged: InputEnvelope) => void | Promise<void>;
  readonly now?: () => number;
}

interface PendingBucket {
  readonly firstArrivedAt: number;
  readonly envelopes: InputEnvelope[];
  readonly resolvers: Array<(merged: InputEnvelope) => void>;
  readonly rejecters: Array<(error: unknown) => void>;
  trailingTimer: ReturnType<typeof setTimeout> | undefined;
  maxWaitTimer: ReturnType<typeof setTimeout> | undefined;
}

/** 判断是否为纯文本单包（不含媒体、thread_log 或位置卡片）：满足条件时即时放行，零额外等待。 */
export function isPureTextEnvelope(envelope: InputEnvelope): boolean {
  if (envelope.ambient?.location !== undefined) return false;
  return envelope.parts.length > 0 && envelope.parts.every((part) => part.type === "text");
}

/** 将同一防抖窗内的多个输入信封按到达顺序合并为单个标准化 InputEnvelope。 */
export function mergeEnvelopes(envelopes: readonly InputEnvelope[]): InputEnvelope {
  const first = envelopes[0];
  const latest = envelopes.at(-1);
  if (first === undefined || latest === undefined) {
    throw new Error("mergeEnvelopes requires at least one envelope");
  }
  if (envelopes.length === 1) {
    return first;
  }

  const parts: InputPart[] = [];
  let mergedAmbient: InputAmbient | undefined;

  for (const env of envelopes) {
    parts.push(...env.parts);
    if (env.ambient !== undefined) {
      mergedAmbient = {
        clientSurface: env.ambient.clientSurface,
        ...(env.ambient.location !== undefined
          ? { location: env.ambient.location }
          : mergedAmbient?.location !== undefined
            ? { location: mergedAmbient.location }
            : {}),
        ...(env.ambient.quotedTurnId !== undefined
          ? { quotedTurnId: env.ambient.quotedTurnId }
          : mergedAmbient?.quotedTurnId !== undefined
            ? { quotedTurnId: mergedAmbient.quotedTurnId }
            : {}),
      };
    }
  }

  return {
    turnId: latest.turnId,
    sessionId: latest.sessionId,
    // 组合幂等键确定性可重现：同一批输入重放仍落到同一幂等键。
    idempotencyKey: `coalesced:${envelopes.map((item) => item.idempotencyKey).join("+")}`,
    parts,
    ...(mergedAmbient === undefined ? {} : { ambient: mergedAmbient }),
  };
}

/**
 * Ring 2/3 输入防抖聚合窗（IngressCoalescer）。
 *
 * UX 规则：
 * - 纯文本包且当前无挂起窗 -> 0ms 即时放行，绝不牺牲普通聊天的首字延迟；
 * - 纯媒体 / thread_log / 位置卡片（用户常见先发图或转发记录、1~2 秒后再补一句“帮我看看”）
 *   -> 挂起 `windowMs`（默认 1500ms），期间新包到来自动续期，但总等待硬顶 `maxWaitMs`（默认 6000ms），
 *   到点后打包为单个 `InputEnvelope` 发给 Ring 0。
 */
export class IngressCoalescer {
  readonly #windowMs: number;
  readonly #maxWaitMs: number;
  readonly #onFlush: (merged: InputEnvelope) => void | Promise<void>;
  readonly #now: () => number;
  readonly #buckets = new Map<string, PendingBucket>();

  public constructor(options: IngressCoalescerOptions) {
    this.#windowMs = Math.max(0, Math.floor(options.windowMs ?? 1_500));
    this.#maxWaitMs = Math.max(this.#windowMs, Math.floor(options.maxWaitMs ?? 6_000));
    this.#onFlush = options.onFlush;
    this.#now = options.now ?? (() => Date.now());
  }

  public get pendingCount(): number {
    return this.#buckets.size;
  }

  public push(envelope: InputEnvelope, senderKey = ""): Promise<InputEnvelope> {
    const key = `${envelope.sessionId}\u0000${senderKey}`;
    const existing = this.#buckets.get(key);

    // 无挂起窗口的纯文本包即时直出，避免无谓延迟。
    if (existing === undefined && (this.#windowMs === 0 || isPureTextEnvelope(envelope))) {
      return Promise.resolve(this.#onFlush(envelope)).then(() => envelope);
    }

    const nowMs = this.#now();
    const bucket: PendingBucket =
      existing ??
      ({
        firstArrivedAt: nowMs,
        envelopes: [],
        resolvers: [],
        rejecters: [],
        trailingTimer: undefined,
        maxWaitTimer: undefined,
      } satisfies PendingBucket);

    if (existing === undefined) {
      this.#buckets.set(key, bucket);
      bucket.maxWaitTimer = setTimeout(() => {
        void this.flushKey(key);
      }, this.#maxWaitMs);
      bucket.maxWaitTimer.unref?.();
    }

    bucket.envelopes.push(envelope);
    if (bucket.trailingTimer !== undefined) {
      clearTimeout(bucket.trailingTimer);
    }

    const elapsed = Math.max(0, nowMs - bucket.firstArrivedAt);
    const remainingBudget = Math.max(0, this.#maxWaitMs - elapsed);
    const delay = Math.min(this.#windowMs, remainingBudget);

    const promise = new Promise<InputEnvelope>((resolve, reject) => {
      bucket.resolvers.push(resolve);
      bucket.rejecters.push(reject);
    });

    if (delay === 0) {
      void this.flushKey(key);
    } else {
      bucket.trailingTimer = setTimeout(() => {
        void this.flushKey(key);
      }, delay);
      bucket.trailingTimer.unref?.();
    }

    return promise;
  }

  public async flushKey(key: string): Promise<void> {
    const bucket = this.#buckets.get(key);
    if (bucket === undefined) return;
    this.#buckets.delete(key);
    if (bucket.trailingTimer !== undefined) clearTimeout(bucket.trailingTimer);
    if (bucket.maxWaitTimer !== undefined) clearTimeout(bucket.maxWaitTimer);

    const merged = mergeEnvelopes(bucket.envelopes);
    try {
      await this.#onFlush(merged);
      for (const resolve of bucket.resolvers) resolve(merged);
    } catch (error: unknown) {
      for (const reject of bucket.rejecters) reject(error);
    }
  }

  public async flushAll(): Promise<void> {
    await Promise.all([...this.#buckets.keys()].map((key) => this.flushKey(key)));
  }

  public dispose(): void {
    for (const bucket of this.#buckets.values()) {
      if (bucket.trailingTimer !== undefined) clearTimeout(bucket.trailingTimer);
      if (bucket.maxWaitTimer !== undefined) clearTimeout(bucket.maxWaitTimer);
    }
    this.#buckets.clear();
  }
}
