import { randomUUID } from "node:crypto";

export interface IngressDispatchInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly userText: string;
  readonly modality: "text" | "voice";
}

export interface WebIngressOptions {
  readonly defaultCoalesceMs?: number;
  readonly dispatch: (input: IngressDispatchInput) => Promise<unknown>;
  readonly onDispatchError?: (
    error: unknown,
    context: { readonly sessionId: string; readonly turnId: string },
  ) => void;
}

interface PendingTurn {
  readonly fragments: Array<{ readonly turnId: string; readonly text: string }>;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const MAX_COALESCE_MS = 10_000;

function normalizeWindow(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(MAX_COALESCE_MS, Math.max(0, Math.floor(value)));
}

/**
 * Web 侧的同 session trailing 聚合窗。
 *
 * 连发碎片在窗口内合并为一个 Turn，只跑一次 Step 0；HTTP 入口因此可以立刻
 * 返回 202 Accepted，姿态与回复统一走 SSE。合并只拼接正文，不加机械头，
 * SilentKernel.handleUserInput 的签名保持不变。
 */
export class WebIngress {
  public readonly defaultCoalesceMs: number;
  readonly #dispatch: WebIngressOptions["dispatch"];
  readonly #onDispatchError: WebIngressOptions["onDispatchError"];
  readonly #pending = new Map<string, PendingTurn>();

  public constructor(options: WebIngressOptions) {
    this.defaultCoalesceMs = normalizeWindow(options.defaultCoalesceMs, 900);
    this.#dispatch = options.dispatch;
    this.#onDispatchError = options.onDispatchError;
  }

  public enqueue(params: {
    readonly sessionId: string;
    readonly text: string;
    readonly modality: "text";
    readonly coalesceMs: number;
  }): { readonly messageId: string } {
    const messageId = randomUUID();
    const windowMs = normalizeWindow(params.coalesceMs, this.defaultCoalesceMs);
    if (windowMs === 0) {
      this.#run(params.sessionId, messageId, params.text, params.modality);
      return { messageId };
    }

    const pending = this.#pending.get(params.sessionId) ?? { fragments: [], timer: undefined };
    this.#pending.set(params.sessionId, pending);
    pending.fragments.push({ turnId: messageId, text: params.text });
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      void this.#flush(params.sessionId);
    }, windowMs);
    return { messageId };
  }

  /** 退出前立即释放所有窗口，确保最后一组连发不会丢失。 */
  public async flushAll(): Promise<void> {
    await Promise.all([...this.#pending.keys()].map((sessionId) => this.#flush(sessionId)));
  }

  /** 丢弃尚未派发的窗口（进程关闭且不等待聚合结果时使用）。 */
  public dispose(): void {
    for (const pending of this.#pending.values()) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
    }
    this.#pending.clear();
  }

  async #flush(sessionId: string): Promise<void> {
    const pending = this.#pending.get(sessionId);
    if (pending === undefined) return;
    this.#pending.delete(sessionId);
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    const latest = pending.fragments.at(-1);
    if (latest === undefined) return;
    const userText = pending.fragments
      .map((fragment) => fragment.text.trim())
      .filter((text) => text.length > 0)
      .join("\n");
    if (userText.length === 0) return;
    this.#run(sessionId, latest.turnId, userText, "text");
  }

  #run(sessionId: string, turnId: string, userText: string, modality: "text" | "voice"): void {
    // 派发是后台任务：HTTP 入口已经在 202 返回，绝不能让慢核拖住响应。
    void Promise.resolve()
      .then(() => this.#dispatch({ sessionId, turnId, userText, modality }))
      .catch((error: unknown) => {
        try {
          this.#onDispatchError?.(error, { sessionId, turnId });
        } catch {
          // 观测回调失败不能形成第二个未处理异常。
        }
      });
  }
}
