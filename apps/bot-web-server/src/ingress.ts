import { randomUUID } from "node:crypto";
import {
  EffectScope,
  type InputAmbient,
  type InputEnvelope,
  type InputPart,
} from "@chorus-bot/contracts";

export interface IngressDispatchInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly userText: string;
  readonly modality: "text" | "voice";
  /** 当上游提交了多模态/情景 InputEnvelope 时完整透传给 Ring0Gateway。 */
  readonly envelope?: InputEnvelope;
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

interface PendingFragment {
  readonly turnId: string;
  readonly text: string;
  readonly envelope?: InputEnvelope;
}

interface PendingTurn {
  readonly fragments: PendingFragment[];
  /** 作用域托管的窗口定时器的取消函数；自然到期后由作用域自动摘除。 */
  cancel: (() => void) | undefined;
}

const MAX_COALESCE_MS = 10_000;

function normalizeWindow(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(MAX_COALESCE_MS, Math.max(0, Math.floor(value)));
}

function summarizeEnvelopeText(envelope: InputEnvelope): string {
  return envelope.parts
    .map((part) => {
      if (part.type === "text") return part.content.trim();
      if (part.type === "media") {
        return part.fastSummary?.trim() || `[media:${part.kind} assetId=${part.assetId}]`;
      }
      return part.title?.trim() || `[thread_log:${part.messages.length} messages]`;
    })
    .filter((item) => item.length > 0)
    .join("\n");
}

function mergePendingEnvelopes(
  sessionId: string,
  latestTurnId: string,
  fragments: readonly PendingFragment[],
): InputEnvelope | undefined {
  const hasAnyEnvelope = fragments.some((fragment) => fragment.envelope !== undefined);
  if (!hasAnyEnvelope) return undefined;

  const parts: InputPart[] = [];
  let mergedAmbient: InputAmbient | undefined;
  const keys: string[] = [];

  for (const fragment of fragments) {
    if (fragment.envelope !== undefined) {
      parts.push(...fragment.envelope.parts);
      keys.push(fragment.envelope.idempotencyKey);
      const ambient = fragment.envelope.ambient;
      if (ambient !== undefined) {
        mergedAmbient = {
          clientSurface: ambient.clientSurface,
          ...(ambient.location !== undefined
            ? { location: ambient.location }
            : mergedAmbient?.location !== undefined
              ? { location: mergedAmbient.location }
              : {}),
          ...(ambient.quotedTurnId !== undefined
            ? { quotedTurnId: ambient.quotedTurnId }
            : mergedAmbient?.quotedTurnId !== undefined
              ? { quotedTurnId: mergedAmbient.quotedTurnId }
              : {}),
        };
      }
    } else if (fragment.text.trim().length > 0) {
      parts.push({ type: "text", content: fragment.text.trim() });
      keys.push(`web:${sessionId}:${fragment.turnId}`);
    }
  }

  if (parts.length === 0) return undefined;

  return {
    turnId: latestTurnId,
    sessionId,
    idempotencyKey:
      keys.length === 1 && keys[0] !== undefined ? keys[0] : `coalesced:${keys.join("+")}`,
    parts,
    ...(mergedAmbient === undefined ? {} : { ambient: mergedAmbient }),
  };
}

/**
 * Web 侧的同 session trailing 聚合窗。
 *
 * 连发碎片（含纯文本与多模态/情景 InputEnvelope）在窗口内合并为一个 Turn，只跑一次决策门；
 * HTTP 入口因此可以立刻返回 202 Accepted，姿态与回复统一走 SSE。
 *
 * 窗口定时器交给 EffectScope 托管：停机时作用域销毁会同步清空待发队列，
 * 不会再有悬空的派发打进已关闭的内核与 SQLite。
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
    this.#scope = options.scope?.fork("ingress") ?? new EffectScope("web-ingress");
    this.#scope.signal.addEventListener("abort", () => this.#clear(), { once: true });
  }

  public enqueue(params: {
    readonly sessionId: string;
    readonly text: string;
    readonly modality: "text";
    readonly coalesceMs: number;
    readonly envelope?: InputEnvelope;
  }): { readonly messageId: string } {
    const messageId = params.envelope?.turnId ?? randomUUID();
    const windowMs = normalizeWindow(params.coalesceMs, this.defaultCoalesceMs);
    if (windowMs === 0) {
      this.#run(params.sessionId, messageId, params.text, params.modality, params.envelope);
      return { messageId };
    }

    const pending = this.#pending.get(params.sessionId) ?? { fragments: [], cancel: undefined };
    this.#pending.set(params.sessionId, pending);
    pending.fragments.push({
      turnId: messageId,
      text: params.text,
      ...(params.envelope === undefined ? {} : { envelope: params.envelope }),
    });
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

  #clear(): void {
    for (const pending of this.#pending.values()) pending.cancel?.();
    this.#pending.clear();
  }

  async #flush(sessionId: string): Promise<void> {
    const pending = this.#pending.get(sessionId);
    if (pending === undefined) return;
    this.#pending.delete(sessionId);
    pending.cancel?.();
    pending.cancel = undefined;
    const latest = pending.fragments.at(-1);
    if (latest === undefined) return;

    const mergedEnvelope = mergePendingEnvelopes(sessionId, latest.turnId, pending.fragments);
    const userText =
      mergedEnvelope !== undefined
        ? summarizeEnvelopeText(mergedEnvelope)
        : pending.fragments
            .map((fragment) => fragment.text.trim())
            .filter((text) => text.length > 0)
            .join("\n");
    if (userText.length === 0 && mergedEnvelope === undefined) return;
    this.#run(sessionId, latest.turnId, userText, "text", mergedEnvelope);
  }

  #run(
    sessionId: string,
    turnId: string,
    userText: string,
    modality: "text" | "voice",
    envelope?: InputEnvelope,
  ): void {
    if (this.#scope.signal.aborted) return;
    void Promise.resolve()
      .then(() =>
        this.#dispatch({
          sessionId,
          turnId,
          userText,
          modality,
          ...(envelope === undefined ? {} : { envelope }),
        }),
      )
      .catch((error: unknown) => {
        try {
          this.#onDispatchError?.(error, { sessionId, turnId });
        } catch {
          // 观测回调失败不能形成第二个未处理异常。
        }
      });
  }
}
