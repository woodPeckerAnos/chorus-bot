import { performance } from "node:perf_hooks";
import {
  getCurrentTurnTrace,
  type ChannelGateway,
  type OutboundSpeechChunk,
  type SpeechDeliveryResult,
} from "@chorus-bot/contracts";

interface Utterance {
  readonly turnId: string;
  deliveredText: string;
  interrupted: boolean;
  finished: boolean;
}

/** 纯文本 CLI 通道：每个 delta 已立即写向终端，因此它就是对账所需的实际送达文本。 */
export class TextChannelGateway implements ChannelGateway {
  public readonly channelId = "cli-text";
  public readonly modality = "text" as const;
  public readonly idlePushThresholdMs = 15_000;
  private readonly utterances = new Map<string, Utterance>();

  public constructor(private readonly write: (text: string) => void) {}

  public async beginUtterance(utteranceId: string, turnId: string): Promise<void> {
    this.utterances.set(utteranceId, {
      turnId,
      deliveredText: "",
      interrupted: false,
      finished: false,
    });
  }

  public async pushChunk(chunk: OutboundSpeechChunk): Promise<void> {
    const trace = getCurrentTurnTrace();
    if (trace !== undefined && chunk.deltaText.length > 0) {
      trace.tGatewayFirstChunk ??= performance.now();
    }
    const utterance = this.requireUtterance(chunk.utteranceId);
    if (utterance.interrupted || utterance.finished) return;
    if (chunk.deltaText.length > 0) {
      this.write(chunk.deltaText);
      utterance.deliveredText += chunk.deltaText;
    }
    if (chunk.isFinal) utterance.finished = true;
  }

  public async abortUtterance(utteranceId: string, _reason: string): Promise<SpeechDeliveryResult> {
    const utterance = this.requireUtterance(utteranceId);
    utterance.interrupted = true;
    utterance.finished = true;
    return this.result(utteranceId, utterance);
  }

  public async finishUtterance(utteranceId: string): Promise<SpeechDeliveryResult> {
    const utterance = this.requireUtterance(utteranceId);
    utterance.finished = true;
    const result = this.result(utteranceId, utterance);
    this.write("\n");
    return result;
  }

  private result(utteranceId: string, utterance: Utterance): SpeechDeliveryResult {
    return {
      utteranceId,
      turnId: utterance.turnId,
      actualSpokenText: utterance.deliveredText,
      wasInterrupted: utterance.interrupted,
    };
  }

  private requireUtterance(utteranceId: string): Utterance {
    const utterance = this.utterances.get(utteranceId);
    if (utterance === undefined) throw new Error(`未知 utterance：${utteranceId}`);
    return utterance;
  }
}
