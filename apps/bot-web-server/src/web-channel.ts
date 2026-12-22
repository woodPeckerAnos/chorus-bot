import { performance } from "node:perf_hooks";
import {
  createTurnLatencyTrace,
  getCurrentTurnTrace,
  type ChannelGateway,
  type OutboundSpeechChunk,
  type OutboundThoughtChunk,
  type SpeechDeliveryResult,
  type TurnLatencyTrace,
} from "@chorus-bot/contracts";
import type { EventBus } from "./event-bus.js";
import type { TelemetryRecorder } from "./telemetry.js";

interface Utterance {
  readonly turnId: string;
  readonly sessionId: string;
  deliveredText: string;
  interrupted: boolean;
  finished: boolean;
}

export interface WebChannelGatewayOptions {
  readonly bus: EventBus;
  readonly telemetry: TelemetryRecorder;
  /** 与内核 prefetchTimeoutMs 对齐，仅用于遥测展示。 */
  readonly prefetchBudgetMs: number;
  /** 冷场多久后允许主动推送 Spark；默认 15000ms。 */
  readonly idlePushThresholdMs?: number;
}

/**
 * Web 调试台的文本通道：每个 delta 立即经 SSE 推给浏览器，同时承担对账
 * （actualSpokenText）与单 Turn 遥测快照。
 *
 * 由于 utterance 可能被后续 turn 打断（abort 发生在新 turn 的 ALS 上下文里），
 * trace 不能只在 finish/abort 时读取；首个 chunk 到达时就按 turnId 缓存引用。
 */
export class WebChannelGateway implements ChannelGateway {
  public readonly channelId = "web-text";
  public readonly modality = "text" as const;
  public readonly idlePushThresholdMs: number;

  readonly #bus: EventBus;
  readonly #telemetry: TelemetryRecorder;
  readonly #prefetchBudgetMs: number;
  readonly #utterances = new Map<string, Utterance>();
  readonly #traceByTurn = new Map<string, TurnLatencyTrace>();

  public constructor(options: WebChannelGatewayOptions) {
    this.#bus = options.bus;
    this.#telemetry = options.telemetry;
    this.#prefetchBudgetMs = options.prefetchBudgetMs;
    this.idlePushThresholdMs = options.idlePushThresholdMs ?? 15_000;
  }

  public async beginUtterance(utteranceId: string, turnId: string): Promise<void> {
    const trace = getCurrentTurnTrace();
    const sessionId = trace?.sessionId ?? this.#parseSessionId(utteranceId);
    const effectiveTrace = trace ?? createTurnLatencyTrace(sessionId, turnId);
    this.#rememberTrace(turnId, effectiveTrace);
    this.#utterances.set(utteranceId, {
      turnId,
      sessionId,
      deliveredText: "",
      interrupted: false,
      finished: false,
    });
    this.#bus.publish(sessionId, {
      type: "utterance.begin",
      sessionId,
      turnId,
      utteranceId,
    });
  }

  public async pushChunk(chunk: OutboundSpeechChunk): Promise<void> {
    const trace = getCurrentTurnTrace() ?? this.#traceByTurn.get(chunk.turnId);
    if (trace !== undefined && chunk.deltaText.length > 0) {
      trace.tGatewayFirstChunk ??= performance.now();
      this.#rememberTrace(chunk.turnId, trace);
    }
    const utterance = this.#requireUtterance(chunk.utteranceId);
    if (utterance.interrupted || utterance.finished) return;
    if (chunk.deltaText.length > 0) {
      utterance.deliveredText += chunk.deltaText;
    }
    if (chunk.isFinal) utterance.finished = true;
    this.#bus.publish(utterance.sessionId, {
      type: "speech.chunk",
      sessionId: utterance.sessionId,
      turnId: chunk.turnId,
      utteranceId: chunk.utteranceId,
      deltaText: chunk.deltaText,
      isFinal: chunk.isFinal,
    });
  }

  /** 热态思维链分轨推送：不落盘、不进入 OutputGuard，仅用于前端独立折叠思考流展示。 */
  public async pushThoughtChunk(chunk: OutboundThoughtChunk): Promise<void> {
    const utterance = this.#utterances.get(chunk.utteranceId);
    if (utterance === undefined || utterance.interrupted || utterance.finished) return;
    this.#bus.publish(utterance.sessionId, {
      type: "thought.delta",
      sessionId: utterance.sessionId,
      turnId: chunk.turnId,
      utteranceId: chunk.utteranceId,
      deltaText: chunk.deltaText,
      chunkIndex: chunk.chunkIndex,
    });
  }

  public async abortUtterance(utteranceId: string, reason: string): Promise<SpeechDeliveryResult> {
    const utterance = this.#requireUtterance(utteranceId);
    utterance.interrupted = true;
    utterance.finished = true;
    const result = this.#result(utteranceId, utterance);
    this.#bus.publish(utterance.sessionId, {
      type: "utterance.abort",
      sessionId: utterance.sessionId,
      reason,
      result,
    });
    this.#publishTelemetry(utterance);
    this.#dispose(utteranceId, utterance);
    return result;
  }

  /**
   * 首字前静默回收未出字的占位气泡：发布 `utterance.discard` 让前端直接摘除该占位气泡，
   * 绝不留下 `No speech delivered` 墓碑。
   */
  public async discardUtterance(utteranceId: string, reason: string): Promise<void> {
    const utterance = this.#utterances.get(utteranceId);
    if (utterance === undefined) return;
    utterance.interrupted = true;
    utterance.finished = true;
    this.#bus.publish(utterance.sessionId, {
      type: "utterance.discard",
      sessionId: utterance.sessionId,
      turnId: utterance.turnId,
      utteranceId,
      reason,
    });
    this.#dispose(utteranceId, utterance);
  }

  public async finishUtterance(utteranceId: string): Promise<SpeechDeliveryResult> {
    const utterance = this.#requireUtterance(utteranceId);
    utterance.finished = true;
    const result = this.#result(utteranceId, utterance);
    this.#bus.publish(utterance.sessionId, {
      type: "utterance.finish",
      sessionId: utterance.sessionId,
      result,
    });
    this.#publishTelemetry(utterance);
    this.#dispose(utteranceId, utterance);
    return result;
  }

  #publishTelemetry(utterance: Utterance): void {
    const trace = this.#traceByTurn.get(utterance.turnId);
    if (trace === undefined) return;
    this.#bus.publish(utterance.sessionId, {
      type: "turn.telemetry",
      telemetry: this.#telemetry.snapshot(trace, this.#prefetchBudgetMs),
    });
  }

  #rememberTrace(turnId: string, trace: TurnLatencyTrace): void {
    // 上限防御：正常 turn 完结即清理，这里只兜底永不发声的异常路径。
    if (this.#traceByTurn.size > 256) this.#traceByTurn.clear();
    this.#traceByTurn.set(turnId, trace);
  }

  #dispose(utteranceId: string, utterance: Utterance): void {
    this.#utterances.delete(utteranceId);
    this.#traceByTurn.delete(utterance.turnId);
  }

  #result(utteranceId: string, utterance: Utterance): SpeechDeliveryResult {
    return {
      utteranceId,
      turnId: utterance.turnId,
      actualSpokenText: utterance.deliveredText,
      wasInterrupted: utterance.interrupted,
    };
  }

  /** Spark/空闲破冰等非用户 turn 没有 trace，从 `${channelId}:${sessionId}:${seq}` 还原。 */
  #parseSessionId(utteranceId: string): string {
    const prefix = `${this.channelId}:`;
    const body = utteranceId.startsWith(prefix) ? utteranceId.slice(prefix.length) : utteranceId;
    const separator = body.lastIndexOf(":");
    return separator > 0 ? body.slice(0, separator) : body;
  }

  #requireUtterance(utteranceId: string): Utterance {
    const utterance = this.#utterances.get(utteranceId);
    if (utterance === undefined) throw new Error(`未知 utterance：${utteranceId}`);
    return utterance;
  }
}
