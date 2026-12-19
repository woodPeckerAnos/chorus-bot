import { randomUUID } from "node:crypto";
import { EffectScope } from "@chorus-bot/contracts";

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
  /** 托管聚合窗定时器的作用域；未传时自建 web-ingress 作用域。 */
  readonly scope?: EffectScope;
}

interface PendingTurn {
  readonly fragments: Array<{ readonly turnId: string; readonly text: string }>;
  /** 作用域托管的窗口定时器的取消函数；自然到期后由作用域自动摘除。 */
  cancel: (() => void) | undefined;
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
 *
 * 窗口定时器交给 EffectScope 托管：停机时作用域销毁会同步清空待发队列，
 * 不会再有悬空的 handleUserInput 打进已关闭的内核与 SQLite。
 */
export class WebIngress {
  public readonly defaultCoalesceMs: number;
  readonly #dispatch: WebIngressOptions["dispatch"];
  readonly #onDispatchError: WebIngressOptions["onDispatchError"];
  readonly #pending = new Map<string, PendingTurn>();
  readonly #scope: EffectScope;

  public constructor(options: WebIngressOptions) {
    this.defaultCoalesceMs = normalizeWindow(options.defaultCoalesceMs, 900);
    this.#dispatch = options.dispatch;
    this.#onDispatchError = options.onDispatchError;
    // 传入作用域时派生 ingress 子域：窗口定时器与同属 sessions 域的 SSE 连接互不
    // 干扰，dispose() 也只销毁自己的子域。
    this.#scope = options.scope?.fork("ingress") ?? new EffectScope("web-ingress");
    // 作用域中止即停机：定时器由作用域清掉，这里同步清空账本，保证之后
    // flushAll() 也不会派发悬空 turn。
    this.#scope.signal.addEventListener("abort", () => this.#clear(), { once: true });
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

    const pending = this.#pending.get(params.sessionId) ?? { fragments: [], cancel: undefined };
    this.#pending.set(params.sessionId, pending);
    pending.fragments.push({ turnId: messageId, text: params.text });
    // 连发：先取消上一个窗口再登记新的；自然到期后作用域会自动摘除清理项。
    pending.cancel?.();
    pending.cancel = this.#scope.setTimeout(
      `coalesce:${params.sessionId}`,
      () => {
        void this.#flush(params.sessionId);
      },
      windowMs,
    );
    return { messageId };
  }

  /** 退出前立即释放所有窗口，确保最后一组连发不会丢失。 */
  public async flushAll(): Promise<void> {
    await Promise.all([...this.#pending.keys()].map((sessionId) => this.#flush(sessionId)));
  }

  /** 丢弃尚未派发的窗口（进程关闭且不等待聚合结果时使用）。 */
  public dispose(): void {
    this.#clear();
    void this.#scope.dispose("ingress disposed");
  }

  /** 同步取消全部待发窗口并清空账本；作用域销毁时也会触发。 */
  #clear(): void {
    for (const pending of this.#pending.values()) pending.cancel?.();
    this.#pending.clear();
  }

  async #flush(sessionId: string): Promise<void> {
    const pending = this.#pending.get(sessionId);
    if (pending === undefined) return;
    this.#pending.delete(sessionId);
    // 定时器已自然到期时取消是空操作；来自 flushAll 时则真正清掉未到期的窗口。
    pending.cancel?.();
    pending.cancel = undefined;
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
    // 停机后的迟到输入一律丢弃：派发只会打进已关闭的内核与 SQLite。
    if (this.#scope.signal.aborted) return;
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
