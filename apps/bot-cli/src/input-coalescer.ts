import { performance } from "node:perf_hooks";

export interface CoalescedTurnAcceptance {
  readonly turnId: string;
  readonly status?: string;
  readonly state?: string;
}

export interface ChannelInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly userText: string;
  readonly modality: "text" | "voice";
  /** 群聊适配器必须提供；单用户 CLI 可省略。 */
  readonly senderId?: string;
}

export interface LogicalTurnMetadata {
  readonly sourceTurnIds: readonly string[];
  readonly sourceTexts: readonly string[];
  readonly coalesceWaitMs: number;
}

type DispatchInput = Omit<ChannelInput, "senderId">;
type Dispatch = (
  input: DispatchInput,
  metadata: LogicalTurnMetadata,
) => Promise<CoalescedTurnAcceptance>;

interface PendingFragment {
  readonly input: ChannelInput;
  readonly arrivedAt: number;
  readonly resolve: (acceptance: CoalescedTurnAcceptance) => void;
  readonly reject: (error: unknown) => void;
}

interface PendingTurn {
  readonly fragments: PendingFragment[];
  timer: ReturnType<typeof setTimeout> | undefined;
}

export interface InputCoalescerOptions {
  readonly windowMs?: number;
  readonly dispatch: Dispatch;
  readonly now?: () => number;
}

/**
 * 通道前置的同 session + sender trailing 防抖窗。只合并文本与结构化元数据，
 * 不向正文添加机械头；kernel 的 SilentKernel.handleUserInput 签名保持不变。
 */
export class InputCoalescer {
  private readonly windowMs: number;
  private readonly dispatch: Dispatch;
  private readonly now: () => number;
  private readonly pending = new Map<string, PendingTurn>();

  public constructor(options: InputCoalescerOptions) {
    this.windowMs = options.windowMs ?? 900;
    if (!Number.isFinite(this.windowMs) || this.windowMs < 0) {
      throw new RangeError("输入聚合窗必须是非负有限毫秒数");
    }
    this.dispatch = options.dispatch;
    this.now = options.now ?? (() => performance.now());
  }

  public get pendingTurnCount(): number {
    return this.pending.size;
  }

  public push(input: ChannelInput): Promise<CoalescedTurnAcceptance> {
    if (this.windowMs === 0) {
      return this.dispatch(stripSender(input), {
        sourceTurnIds: [input.turnId],
        sourceTexts: [input.userText],
        coalesceWaitMs: 0,
      });
    }
    const key = `${input.sessionId}\u0000${input.senderId ?? ""}`;
    const pending = this.pending.get(key) ?? { fragments: [], timer: undefined };
    this.pending.set(key, pending);
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    const result = new Promise<CoalescedTurnAcceptance>((resolve, reject) => {
      pending.fragments.push({ input, arrivedAt: this.now(), resolve, reject });
    });
    pending.timer = setTimeout(() => {
      void this.flushKey(key).catch(() => undefined);
    }, this.windowMs);
    return result;
  }

  /** 退出前立即释放所有窗口，确保最后一组连发不会丢失。 */
  public async flushAll(): Promise<void> {
    await Promise.all([...this.pending.keys()].map((key) => this.flushKey(key)));
  }

  private async flushKey(key: string): Promise<void> {
    const pending = this.pending.get(key);
    if (pending === undefined) return;
    this.pending.delete(key);
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    const fragments = pending.fragments;
    const first = fragments[0];
    const latest = fragments.at(-1);
    if (first === undefined || latest === undefined) return;
    const sourceTexts = fragments.map((fragment) => fragment.input.userText);
    const input: DispatchInput = {
      sessionId: latest.input.sessionId,
      turnId: latest.input.turnId,
      userText: sourceTexts
        .map((text) => text.trim())
        .filter((text) => text.length > 0)
        .join("\n"),
      modality: latest.input.modality,
    };
    try {
      const stance = await this.dispatch(input, {
        sourceTurnIds: fragments.map((fragment) => fragment.input.turnId),
        sourceTexts,
        coalesceWaitMs: Math.max(0, this.now() - first.arrivedAt),
      });
      for (const fragment of fragments) fragment.resolve(stance);
    } catch (error) {
      for (const fragment of fragments) fragment.reject(error);
    }
  }
}

function stripSender(input: ChannelInput): DispatchInput {
  return {
    sessionId: input.sessionId,
    turnId: input.turnId,
    userText: input.userText,
    modality: input.modality,
  };
}
