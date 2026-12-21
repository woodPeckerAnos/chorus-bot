import type { InteractionRequestedPayload, InteractionResolveParams } from "@chorus-bot/contracts";

interface LocalPendingEntry {
  readonly sessionId: string;
  readonly payload: InteractionRequestedPayload;
}

export type InterceptedReplyResult =
  | { readonly intercepted: false }
  | { readonly intercepted: true; readonly resolveParams: InteractionResolveParams };

/**
 * 受限 IM 强交互编号文本降级与本地短状态拦截器。
 *
 * 工作方式：
 * 1. `renderPrompt` 将内核发出的 `interaction_requested` 渲染成紧凑编号文本
 *    （如 `回复 1 确认 / 2 取消` 或编号列表），并在本地登记带 `expiresAt` 的短期状态；
 * 2. 当用户回复消息到达受限 IM 适配器时，先经 `tryInterceptReply` 匹配编号：
 *    命中合法选项则直接构造 `interaction.resolve` 发回 Ring 0，**不唤醒 LLM 猜意图**；
 *    未命中或已过期则放行给常规对话链路。
 */
export class NumberedInteractionFallback {
  readonly #pendingBySession = new Map<string, LocalPendingEntry>();
  readonly #now: () => number;

  public constructor(options: { readonly now?: () => number } = {}) {
    this.#now = options.now ?? (() => Date.now());
  }

  public renderPrompt(sessionId: string, payload: InteractionRequestedPayload): string {
    this.#pendingBySession.set(sessionId, { sessionId, payload });

    if (payload.kind === "confirm") {
      return `【${payload.title}】\n${payload.prompt}\n回复 1 确认 / 2 取消`;
    }

    if (payload.kind === "select") {
      const options = payload.options ?? [];
      const lines = options.map((opt, idx) =>
        opt.description !== undefined
          ? `${idx + 1}. ${opt.label}（${opt.description}）`
          : `${idx + 1}. ${opt.label}`,
      );
      return `【${payload.title}】\n${payload.prompt}\n${lines.join("\n")}\n请回复对应编号（1-${Math.max(1, options.length)}）`;
    }

    // form 降级：列出必填字段提示，允许用户按 `字段=值` 或纯文本直接回复。
    const props =
      typeof payload.schema?.properties === "object" && payload.schema.properties !== null
        ? Object.keys(payload.schema.properties as Record<string, unknown>)
        : [];
    const fieldHint =
      props.length > 0
        ? `请按「${props.map((key) => `${key}=值`).join("，")}」格式回复`
        : "请直接回复所需内容";
    return `【${payload.title}】\n${payload.prompt}\n${fieldHint}`;
  }

  /** 若收到合法编号回复则直接拦截并产出 interaction.resolve 参数，避免惊动 LLM。 */
  public tryInterceptReply(
    sessionId: string,
    userText: string,
    actorId?: string,
  ): InterceptedReplyResult {
    const entry = this.#pendingBySession.get(sessionId);
    if (entry === undefined) {
      return { intercepted: false };
    }
    if (this.#now() >= entry.payload.expiresAt) {
      this.#pendingBySession.delete(sessionId);
      return { intercepted: false };
    }

    const trimmed = userText.trim();
    const { payload } = entry;

    if (payload.kind === "confirm") {
      if (trimmed === "1" || /^(?:确认|是|同意|yes|y|ok)$/iu.test(trimmed)) {
        this.#pendingBySession.delete(sessionId);
        return {
          intercepted: true,
          resolveParams: {
            interactionId: payload.interactionId,
            sessionId,
            response: { confirmed: true },
            ...(actorId === undefined ? {} : { actorId }),
          },
        };
      }
      if (trimmed === "2" || /^(?:取消|否|拒绝|no|n|cancel)$/iu.test(trimmed)) {
        this.#pendingBySession.delete(sessionId);
        return {
          intercepted: true,
          resolveParams: {
            interactionId: payload.interactionId,
            sessionId,
            response: { confirmed: false },
            ...(actorId === undefined ? {} : { actorId }),
          },
        };
      }
      return { intercepted: false };
    }

    if (payload.kind === "select") {
      const options = payload.options ?? [];
      if (/^\d+$/u.test(trimmed)) {
        const index = Number.parseInt(trimmed, 10) - 1;
        const chosen = options[index];
        if (chosen !== undefined) {
          this.#pendingBySession.delete(sessionId);
          return {
            intercepted: true,
            resolveParams: {
              interactionId: payload.interactionId,
              sessionId,
              response: { optionId: chosen.id, label: chosen.label },
              ...(actorId === undefined ? {} : { actorId }),
            },
          };
        }
      }
      return { intercepted: false };
    }

    // form：优先解析 `key=value` 对，否则作为整体表单原文提交。
    if (trimmed.length === 0) return { intercepted: false };
    const values: Record<string, string> = {};
    const pairs = trimmed.split(/[\n,，;；]+/u);
    let parsedKv = false;
    for (const pair of pairs) {
      const eq = pair.indexOf("=");
      if (eq > 0) {
        const k = pair.slice(0, eq).trim();
        const v = pair.slice(eq + 1).trim();
        if (k.length > 0) {
          values[k] = v;
          parsedKv = true;
        }
      }
    }
    this.#pendingBySession.delete(sessionId);
    return {
      intercepted: true,
      resolveParams: {
        interactionId: payload.interactionId,
        sessionId,
        response: parsedKv ? values : { rawText: trimmed },
        ...(actorId === undefined ? {} : { actorId }),
      },
    };
  }

  public clear(sessionId: string): void {
    this.#pendingBySession.delete(sessionId);
  }
}
