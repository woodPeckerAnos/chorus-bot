/**
 * MCP 迟到响应 60 秒墓碑拦截层（`LateResponseTombstoneTracker` + `wrapTransportWithLateResponseTombstone`）。
 *
 * 背景根因：
 * `@modelcontextprotocol/sdk` 在请求超时或 `AbortSignal` 中止后会删除本地 `_responseHandlers`
 * 中的 `messageId`；当远端 MCP 服务（如慢速 HTTP/stdio 检索）数秒后仍发回该 `id` 的 JSON-RPC
 * 响应时，SDK 的 `Protocol._onresponse` 会抛出 `Received a response for an unknown message ID`。
 *
 * 解决机制：
 * 1. 包装底层 MCP `Transport`：在 `send()` 拦截所有出站 JSON-RPC 请求 `id` 与 `notifications/cancelled`；
 * 2. 当单次调用被超时/取消，或发送了 `notifications/cancelled` 时，将对应 `requestId` 写入
 *    60 秒 TTL 墓碑表；
 * 3. 在 `onmessage()` 入口拦截入站 JSON-RPC 响应：凡命中 60 秒墓碑表的迟到响应一律安全静默吸收，
 *    绝不进入 `Protocol._onresponse` 报错或污染共享连接健康态。
 */

/** 默认 MCP 迟到响应墓碑保留窗口（60 秒）。 */
export const DEFAULT_MCP_TOMBSTONE_TTL_MS = 60_000;

export type McpRequestId = string | number;

function normalizeRequestIdKey(id: McpRequestId): string {
  return `${typeof id}:${String(id)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 单连接粒度的在途 JSON-RPC 请求追踪器 + 60 秒迟到响应墓碑表。
 */
export class LateResponseTombstoneTracker {
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #inFlight = new Set<string>();
  /** normalizedKey -> expiresAtMs */
  readonly #tombstones = new Map<string, number>();
  #absorbedCount = 0;

  public constructor(options?: {
    readonly ttlMs?: number;
    readonly now?: () => number;
  }) {
    this.#ttlMs = Math.max(1_000, Math.floor(options?.ttlMs ?? DEFAULT_MCP_TOMBSTONE_TTL_MS));
    this.#now = options?.now ?? (() => Date.now());
  }

  public get absorbedCount(): number {
    return this.#absorbedCount;
  }

  public get tombstoneCount(): number {
    this.pruneExpired();
    return this.#tombstones.size;
  }

  /** 记录一个刚发出的 JSON-RPC 请求 ID。 */
  public recordInFlight(id: McpRequestId): void {
    this.#inFlight.add(normalizeRequestIdKey(id));
  }

  /** 将某个已取消/超时的请求 ID 记入 60 秒墓碑表，后续迟到响应会被安全吸收。 */
  public markCancelled(id: McpRequestId): void {
    const key = normalizeRequestIdKey(id);
    this.#inFlight.delete(key);
    this.pruneExpired();
    this.#tombstones.set(key, this.#now() + this.#ttlMs);
  }

  /** 返回当前在途请求 ID 键集合的快照（供单次调用前后差集识别本调用发出的 requestId）。 */
  public snapshotInFlightKeys(): ReadonlySet<string> {
    return new Set(this.#inFlight);
  }

  /** 将指定在途键集合（例如某次超时调用期间发出的请求）整体移入 60 秒墓碑表。 */
  public markKeysCancelled(keys: Iterable<string>): number {
    this.pruneExpired();
    const expiresAt = this.#now() + this.#ttlMs;
    let count = 0;
    for (const key of keys) {
      if (this.#inFlight.delete(key)) {
        this.#tombstones.set(key, expiresAt);
        count += 1;
      }
    }
    return count;
  }

  /** 收到正常入站响应时清理在途集合，并判定是否属于已墓碑化的迟到响应。 */
  public consumeInboundResponse(id: McpRequestId): boolean {
    const key = normalizeRequestIdKey(id);
    this.#inFlight.delete(key);
    this.pruneExpired();
    const expiresAt = this.#tombstones.get(key);
    if (expiresAt !== undefined && expiresAt >= this.#now()) {
      this.#absorbedCount += 1;
      return true;
    }
    return false;
  }

  /** 判断一个请求 ID 当前是否处于 60 秒墓碑有效期内。 */
  public isTombstoned(id: McpRequestId): boolean {
    this.pruneExpired();
    const expiresAt = this.#tombstones.get(normalizeRequestIdKey(id));
    return expiresAt !== undefined && expiresAt >= this.#now();
  }

  /**
   * 兜底解析 SDK `Protocol._onresponse` 抛出的 `Received a response for an unknown message ID` 错误，
   * 若能提取出已墓碑化的 `id` 则返回 true，供 `client.onerror` 安全静默吸收。
   */
  public shouldAbsorbUnknownIdError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? "");
    const match = /Received a response for an unknown message ID:\s*(\{[\s\S]*\})/iu.exec(message);
    if (match === null) {
      return false;
    }
    try {
      const parsed: unknown = JSON.parse(match[1]!);
      if (isRecord(parsed) && (typeof parsed.id === "number" || typeof parsed.id === "string")) {
        if (this.isTombstoned(parsed.id)) {
          this.#absorbedCount += 1;
          return true;
        }
      }
    } catch {
      // JSON 解析失败时不误吞真实协议错误。
    }
    return false;
  }

  /** 惰性清理超过 TTL 的过期墓碑，防止长连连接内存增长。 */
  public pruneExpired(): void {
    const nowMs = this.#now();
    for (const [key, expiresAt] of this.#tombstones) {
      if (expiresAt < nowMs) {
        this.#tombstones.delete(key);
      }
    }
  }
}

/**
 * 使用透明 Proxy 包装 MCP `Transport`（兼容 stdio / streamable HTTP / SSE 与测试替身），
 * 拦截出站 `send()` 与入站 `onmessage()` 以精确吸收 60 秒内的迟到响应。
 */
export function wrapTransportWithLateResponseTombstone<T>(
  transport: T,
  tracker: LateResponseTombstoneTracker,
  onAbsorbed?: (requestId: McpRequestId) => void,
): T {
  if (typeof transport !== "object" || transport === null) {
    return transport;
  }

  const target = transport as Record<string, unknown>;
  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (prop === "send" && typeof obj["send"] === "function") {
        const originalSend = obj["send"] as (message: unknown, ...rest: unknown[]) => unknown;
        return (message: unknown, ...rest: unknown[]) => {
          if (isRecord(message)) {
            const method = message["method"];
            const id = message["id"];
            if (typeof method === "string" && (typeof id === "number" || typeof id === "string")) {
              tracker.recordInFlight(id);
            } else if (method === "notifications/cancelled" && isRecord(message["params"])) {
              const cancelledId = message["params"]["requestId"];
              if (typeof cancelledId === "number" || typeof cancelledId === "string") {
                tracker.markCancelled(cancelledId);
              }
            }
          }
          return originalSend.call(obj, message, ...rest);
        };
      }
      const value = Reflect.get(obj, prop, receiver);
      return typeof value === "function" ? value.bind(obj) : value;
    },
    set(obj, prop, value, receiver) {
      if (prop === "onmessage" && typeof value === "function") {
        const downstream = value as (message: unknown, ...rest: unknown[]) => unknown;
        const guarded = (message: unknown, ...rest: unknown[]): unknown => {
          if (
            isRecord(message) &&
            !("method" in message && typeof message["method"] === "string") &&
            (typeof message["id"] === "number" || typeof message["id"] === "string")
          ) {
            if (tracker.consumeInboundResponse(message["id"])) {
              onAbsorbed?.(message["id"]);
              return undefined;
            }
          }
          return downstream(message, ...rest);
        };
        return Reflect.set(obj, prop, guarded, obj);
      }
      return Reflect.set(obj, prop, value, receiver);
    },
  }) as T;
}
