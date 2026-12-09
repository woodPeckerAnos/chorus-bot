import {
  getCurrentTurnTrace,
  type ChannelGateway,
  type OutboundSpeechChunk,
  type SpeechDeliveryResult,
} from "@chorus-bot/contracts";
import type { Talker, TalkerRequest } from "./speech-gate.js";

export type MockGatewayEvent =
  | { readonly type: "begin"; readonly utteranceId: string; readonly turnId: string }
  | { readonly type: "push"; readonly chunk: OutboundSpeechChunk }
  | { readonly type: "abort"; readonly utteranceId: string; readonly reason: string }
  | { readonly type: "finish"; readonly utteranceId: string };

export interface MockChannelGatewayOptions {
  readonly channelId?: string;
  readonly modality?: "text" | "voice";
  readonly idlePushThresholdMs?: number;
  readonly beforePush?: (chunk: OutboundSpeechChunk) => void | Promise<void>;
  readonly beforeAbort?: (utteranceId: string, reason: string) => void | Promise<void>;
  readonly beforeFinish?: (utteranceId: string) => void | Promise<void>;
  /** 可模拟渠道只播出了部分文本；默认返回已经 push 的完整文本。 */
  readonly actualText?: (
    utteranceId: string,
    pushedText: string,
    interrupted: boolean,
  ) => string;
}

/** 记录真实渠道边界的 Mock；actualSpokenText 只取已经 push 的增量。 */
export class MockChannelGateway implements ChannelGateway {
  public readonly channelId: string;
  public readonly modality: "text" | "voice";
  public readonly idlePushThresholdMs: number;
  public readonly events: MockGatewayEvent[] = [];
  public readonly chunks: OutboundSpeechChunk[] = [];
  public readonly abortReasons = new Map<string, string>();
  private readonly options: MockChannelGatewayOptions;
  private readonly pushedText = new Map<string, string>();
  private readonly interrupted = new Set<string>();
  private readonly closed = new Set<string>();

  public constructor(options: MockChannelGatewayOptions = {}) {
    this.options = options;
    this.channelId = options.channelId ?? "mock-channel";
    this.modality = options.modality ?? "text";
    this.idlePushThresholdMs = options.idlePushThresholdMs ?? 30_000;
  }

  public async beginUtterance(utteranceId: string, turnId: string): Promise<void> {
    if (this.pushedText.has(utteranceId)) {
      throw new Error(`Duplicate utterance: ${utteranceId}`);
    }
    this.pushedText.set(utteranceId, "");
    this.events.push({ type: "begin", utteranceId, turnId });
  }

  public async pushChunk(chunk: OutboundSpeechChunk): Promise<void> {
    if (chunk.deltaText.length > 0) {
      const trace = getCurrentTurnTrace();
      if (trace !== undefined && trace.tGatewayFirstChunk === undefined) {
        trace.tGatewayFirstChunk = performance.now();
      }
    }
    if (!this.pushedText.has(chunk.utteranceId) || this.closed.has(chunk.utteranceId)) {
      throw new Error(`Push on closed utterance: ${chunk.utteranceId}`);
    }
    await this.options.beforePush?.(chunk);
    this.chunks.push(chunk);
    this.events.push({ type: "push", chunk });
    this.pushedText.set(
      chunk.utteranceId,
      (this.pushedText.get(chunk.utteranceId) ?? "") + chunk.deltaText,
    );
  }

  public async abortUtterance(
    utteranceId: string,
    reason: string,
  ): Promise<SpeechDeliveryResult> {
    await this.options.beforeAbort?.(utteranceId, reason);
    this.abortReasons.set(utteranceId, reason);
    this.interrupted.add(utteranceId);
    this.closed.add(utteranceId);
    this.events.push({ type: "abort", utteranceId, reason });
    return this.result(utteranceId, true);
  }

  public async finishUtterance(utteranceId: string): Promise<SpeechDeliveryResult> {
    await this.options.beforeFinish?.(utteranceId);
    this.closed.add(utteranceId);
    this.events.push({ type: "finish", utteranceId });
    return this.result(utteranceId, this.interrupted.has(utteranceId));
  }

  public textFor(utteranceId: string): string {
    return this.pushedText.get(utteranceId) ?? "";
  }

  private result(utteranceId: string, wasInterrupted: boolean): SpeechDeliveryResult {
    const pushed = this.pushedText.get(utteranceId) ?? "";
    const beginEvent = this.events.find(
      (event) => event.type === "begin" && event.utteranceId === utteranceId,
    );
    const turnId = beginEvent?.type === "begin" ? beginEvent.turnId : undefined;
    if (turnId === undefined) {
      throw new Error(`Unknown utterance: ${utteranceId}`);
    }
    return {
      utteranceId,
      turnId,
      actualSpokenText:
        this.options.actualText?.(utteranceId, pushed, wasInterrupted) ?? pushed,
      wasInterrupted,
    };
  }
}

export type MockTalkerHandler = (request: TalkerRequest) => AsyncIterable<string>;

/** 每次 streamReply 消费一个回复；handler 可精确控制 abort 与版本竞争。 */
export class MockTalker implements Talker {
  public readonly requests: TalkerRequest[] = [];
  private readonly replies: Array<readonly string[] | MockTalkerHandler> = [];

  public constructor(
    replies: readonly (readonly string[] | MockTalkerHandler)[] = [],
    private readonly defaultReply: readonly string[] = ["默认回答。"],
  ) {
    this.replies.push(...replies);
  }

  public enqueueReply(...chunks: string[]): void {
    this.replies.push(chunks);
  }

  public enqueueHandler(handler: MockTalkerHandler): void {
    this.replies.push(handler);
  }

  public streamReply(request: TalkerRequest): AsyncIterable<string> {
    this.requests.push(request);
    const reply = this.replies.shift() ?? this.defaultReply;
    if (typeof reply === "function") {
      return reply(request);
    }
    return (async function* (): AsyncIterable<string> {
      for (const chunk of reply) {
        if (request.signal.aborted) {
          return;
        }
        yield chunk;
      }
    })();
  }
}
