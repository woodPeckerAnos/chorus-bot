import { performance } from "node:perf_hooks";
import {
  createTurnLatencyTrace,
  getCurrentTurnTrace,
  type ChannelGateway,
  type OutboundSpeechChunk,
  type OutboundThoughtChunk,
  type SpeechDeliveryResult,
  type TurnLatencyTrace,
  type UtteranceBeginOptions,
} from "@chorus-bot/contracts";
import type { EventBus } from "./event-bus.js";
import type { TelemetryRecorder } from "./telemetry.js";

/** 单条发声气泡的内存态思考快照（严格按 utteranceId 独立归档，供历史回放与重连对齐）。 */
export interface UtteranceThoughtSnapshot {
  readonly utteranceId: string;
  readonly turnId: string;
  readonly stepId?: string;
  readonly attemptId?: string;
  readonly text: string;
  readonly streaming: boolean;
}

/** 静默回收的有界 tombstone：重连漏收 discard 时仍可清除本地占位与思考缓存。 */
export interface DiscardedUtteranceSnapshot {
  readonly utteranceId: string;
  readonly turnId: string;
  readonly stepId?: string;
}

interface Utterance {
  readonly utteranceId: string;
  readonly turnId: string;
  readonly sessionId: string;
  readonly stepId?: string;
  attemptId?: string;
  deliveredText: string;
  thoughtText: string;
  interrupted: boolean;
  finished: boolean;
  discarded: boolean;
}

interface PendingStepThought {
  readonly sessionId: string;
  readonly turnId: string;
  readonly stepId: string;
  attemptId?: string;
  text: string;
}

/** 单个会话最多在内存中保留的独立气泡思考记录数，避免长驻进程内存无限增长。 */
const MAX_THOUGHTS_PER_SESSION = 200;
/** 尚未绑定到 utteranceId 的临时 stepId 思考缓冲全局上限。 */
const MAX_PENDING_STEP_THOUGHTS = 128;
/** 每个会话保留的 discard tombstone 上限（防止长驻进程无限增长）。 */
const MAX_DISCARDS_PER_SESSION = 200;
/** 全局保留的最近 utterance 元数据上限，支持 finish 后幂等 discard。 */
const MAX_RECENT_UTTERANCES = 512;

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
  /** 最近生命周期元数据：finish/abort 只移出 active map，仍允许后续空输出 discard 幂等清理。 */
  readonly #recentUtterances = new Map<string, Utterance>();
  /** 思考流早于 utterance.begin 启动时的临时关联缓冲（`${sessionId}\0${stepId}` -> PendingStepThought）。 */
  readonly #pendingThoughtsByStep = new Map<string, PendingStepThought>();
  /** 按 sessionId -> utteranceId 独立归档的内存态思考记录（绝不按 turnId 合并）。 */
  readonly #thoughtsBySession = new Map<string, Map<string, UtteranceThoughtSnapshot>>();
  readonly #discardedBySession = new Map<string, Map<string, DiscardedUtteranceSnapshot>>();
  readonly #traceByTurn = new Map<string, TurnLatencyTrace>();

  public constructor(options: WebChannelGatewayOptions) {
    this.#bus = options.bus;
    this.#telemetry = options.telemetry;
    this.#prefetchBudgetMs = options.prefetchBudgetMs;
    this.idlePushThresholdMs = options.idlePushThresholdMs ?? 15_000;
  }

  public async beginUtterance(
    utteranceId: string,
    turnId: string,
    options?: UtteranceBeginOptions,
  ): Promise<void> {
    const trace = getCurrentTurnTrace();
    const sessionId = trace?.sessionId ?? this.#parseSessionId(utteranceId);
    const effectiveTrace = trace ?? createTurnLatencyTrace(sessionId, turnId);
    this.#rememberTrace(turnId, effectiveTrace);

    // 若在 utterance.begin 之前已有按临时 stepId 暂存的思考流，在此原子接管并绑定至本次 utteranceId。
    let inheritedThoughtText = "";
    let inheritedAttemptId: string | undefined;
    const stepId = options?.stepId;
    if (stepId !== undefined && stepId.length > 0) {
      const pendingKey = this.#stepKey(sessionId, stepId);
      const pending = this.#pendingThoughtsByStep.get(pendingKey);
      if (pending !== undefined) {
        inheritedThoughtText = pending.text;
        inheritedAttemptId = pending.attemptId;
        this.#pendingThoughtsByStep.delete(pendingKey);
      }
    }

    const utterance: Utterance = {
      utteranceId,
      turnId,
      sessionId,
      ...(stepId === undefined ? {} : { stepId }),
      ...(inheritedAttemptId === undefined ? {} : { attemptId: inheritedAttemptId }),
      deliveredText: "",
      thoughtText: inheritedThoughtText,
      interrupted: false,
      finished: false,
      discarded: false,
    };
    this.#utterances.set(utteranceId, utterance);
    this.#recentUtterances.set(utteranceId, utterance);
    if (this.#recentUtterances.size > MAX_RECENT_UTTERANCES) {
      const oldest = this.#recentUtterances.keys().next().value;
      if (oldest !== undefined) this.#recentUtterances.delete(oldest);
    }
    if (inheritedThoughtText.trim().length > 0) {
      this.#setThoughtRecord(sessionId, {
        utteranceId,
        turnId,
        ...(stepId === undefined ? {} : { stepId }),
        ...(inheritedAttemptId === undefined ? {} : { attemptId: inheritedAttemptId }),
        text: inheritedThoughtText,
        streaming: true,
      });
    }
    this.#bus.publish(sessionId, {
      type: "utterance.begin",
      sessionId,
      turnId,
      utteranceId,
      ...(stepId === undefined ? {} : { stepId }),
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
      ...(utterance.stepId === undefined ? {} : { stepId: utterance.stepId }),
      deltaText: chunk.deltaText,
      isFinal: chunk.isFinal,
    });
  }

  /** 热态思维链分轨推送：不落盘、不进入 OutputGuard，仅用于前端独立折叠思考流展示。 */
  public async pushThoughtChunk(chunk: OutboundThoughtChunk): Promise<void> {
    if (chunk.deltaText.length === 0) return;
    const utterance = this.#utterances.get(chunk.utteranceId);
    if (utterance === undefined) {
      // 兜底：若调用方在 utterance.begin 之前已带 stepId 推送增量且 utteranceId 为空，转入临时关联缓冲。
      if (
        chunk.utteranceId.trim().length === 0 &&
        chunk.stepId !== undefined &&
        chunk.stepId.length > 0
      ) {
        const trace = getCurrentTurnTrace();
        const sessionId = trace?.sessionId;
        if (sessionId !== undefined) {
          this.pushPendingThoughtChunk({
            sessionId,
            turnId: chunk.turnId,
            stepId: chunk.stepId,
            deltaText: chunk.deltaText,
            chunkIndex: chunk.chunkIndex,
          });
        }
      }
      return;
    }
    if (utterance.interrupted || utterance.finished) return;
    utterance.thoughtText += chunk.deltaText;
    if (utterance.thoughtText.trim().length > 0) {
      this.#setThoughtRecord(utterance.sessionId, {
        utteranceId: chunk.utteranceId,
        turnId: chunk.turnId,
        ...(utterance.stepId === undefined ? {} : { stepId: utterance.stepId }),
        ...(utterance.attemptId === undefined ? {} : { attemptId: utterance.attemptId }),
        text: utterance.thoughtText,
        streaming: true,
      });
    }
    const effectiveStepId = chunk.stepId ?? utterance.stepId;
    this.#bus.publish(utterance.sessionId, {
      type: "thought.delta",
      sessionId: utterance.sessionId,
      turnId: chunk.turnId,
      utteranceId: chunk.utteranceId,
      ...(effectiveStepId === undefined ? {} : { stepId: effectiveStepId }),
      ...(utterance.attemptId === undefined ? {} : { attemptId: utterance.attemptId }),
      deltaText: chunk.deltaText,
      chunkIndex: chunk.chunkIndex,
    });
  }

  /**
   * 在 `utterance.begin` 尚未发出前接收思考流增量：
   * - 若该 session 已存在绑定同一 `stepId` 的活跃气泡，则直接归并到该 `utteranceId`；
   * - 否则暂存于 `#pendingThoughtsByStep`，并以仅携带 `stepId` 的 `thought.delta` 推送前端，
   *   待随后 `beginUtterance(..., { stepId })` 时精确原子交接给最终 `utteranceId`。
   */
  public pushPendingThoughtChunk(chunk: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly stepId: string;
    readonly deltaText: string;
    readonly chunkIndex: number;
    readonly attemptId?: string;
  }): void {
    if (chunk.deltaText.length === 0 || chunk.stepId.trim().length === 0) return;

    // 若同一 stepId 的气泡已经开启，直接走正式 utteranceId 归属路径。
    for (const active of this.#utterances.values()) {
      if (
        active.sessionId === chunk.sessionId &&
        active.stepId === chunk.stepId &&
        !active.interrupted &&
        !active.finished
      ) {
        if (chunk.attemptId !== undefined && active.attemptId !== chunk.attemptId) {
          if (active.thoughtText.length > 0) {
            active.thoughtText = "";
            this.clearUtteranceThought(active.sessionId, active.utteranceId);
            this.#publishThoughtReset(
              active.sessionId,
              active.turnId,
              chunk.stepId,
              chunk.attemptId,
              active.utteranceId,
            );
          }
          active.attemptId = chunk.attemptId;
        }
        active.thoughtText += chunk.deltaText;
        if (active.thoughtText.trim().length > 0) {
          this.#setThoughtRecord(active.sessionId, {
            utteranceId: active.utteranceId,
            turnId: active.turnId,
            stepId: chunk.stepId,
            ...(active.attemptId === undefined ? {} : { attemptId: active.attemptId }),
            text: active.thoughtText,
            streaming: true,
          });
        }
        this.#bus.publish(active.sessionId, {
          type: "thought.delta",
          sessionId: active.sessionId,
          turnId: active.turnId,
          utteranceId: active.utteranceId,
          stepId: chunk.stepId,
          ...(chunk.attemptId === undefined ? {} : { attemptId: chunk.attemptId }),
          deltaText: chunk.deltaText,
          chunkIndex: chunk.chunkIndex,
        });
        return;
      }
    }

    const key = this.#stepKey(chunk.sessionId, chunk.stepId);
    let pending = this.#pendingThoughtsByStep.get(key);
    if (pending === undefined) {
      if (this.#pendingThoughtsByStep.size >= MAX_PENDING_STEP_THOUGHTS) {
        const oldest = this.#pendingThoughtsByStep.keys().next().value;
        if (oldest !== undefined) this.#pendingThoughtsByStep.delete(oldest);
      }
      pending = {
        sessionId: chunk.sessionId,
        turnId: chunk.turnId,
        stepId: chunk.stepId,
        ...(chunk.attemptId === undefined ? {} : { attemptId: chunk.attemptId }),
        text: "",
      };
      this.#pendingThoughtsByStep.set(key, pending);
    }
    if (chunk.attemptId !== undefined && pending.attemptId !== chunk.attemptId) {
      // 同一 step 的新模型 attempt 是全新请求：丢弃旧 attempt 文本并先通知前端 reset，绝不 OLD+NEW 拼接。
      pending.text = "";
      pending.attemptId = chunk.attemptId;
      this.#publishThoughtReset(chunk.sessionId, chunk.turnId, chunk.stepId, chunk.attemptId);
    }
    pending.text += chunk.deltaText;
    this.#bus.publish(chunk.sessionId, {
      type: "thought.delta",
      sessionId: chunk.sessionId,
      turnId: chunk.turnId,
      stepId: chunk.stepId,
      ...(chunk.attemptId === undefined ? {} : { attemptId: chunk.attemptId }),
      deltaText: chunk.deltaText,
      chunkIndex: chunk.chunkIndex,
    });
  }

  public async abortUtterance(utteranceId: string, reason: string): Promise<SpeechDeliveryResult> {
    const utterance = this.#requireUtterance(utteranceId);
    utterance.interrupted = true;
    utterance.finished = true;
    this.#finalizeThoughtRecord(utteranceId, utterance);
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
   * 并同步清理其关联思考缓存（含临时 stepId 缓冲），确保绝不串扰下一条气泡或留下 `No speech delivered` 墓碑。
   */
  public async discardUtterance(utteranceId: string, reason: string): Promise<void> {
    // active 已释放时仍可从 recent 元数据完成一次幂等 discard（覆盖 finish 后才发现空输出的兜底路径）。
    const utterance = this.#utterances.get(utteranceId) ?? this.#recentUtterances.get(utteranceId);
    if (utterance === undefined) {
      this.clearUtteranceThought(this.#parseSessionId(utteranceId), utteranceId);
      return;
    }
    if (utterance.discarded) return;
    utterance.discarded = true;
    utterance.interrupted = true;
    utterance.finished = true;
    this.clearUtteranceThought(utterance.sessionId, utteranceId, utterance.stepId);
    this.#recordDiscard(utterance.sessionId, {
      utteranceId,
      turnId: utterance.turnId,
      ...(utterance.stepId === undefined ? {} : { stepId: utterance.stepId }),
    });
    this.#bus.publish(utterance.sessionId, {
      type: "utterance.discard",
      sessionId: utterance.sessionId,
      turnId: utterance.turnId,
      utteranceId,
      ...(utterance.stepId === undefined ? {} : { stepId: utterance.stepId }),
      reason,
    });
    this.#dispose(utteranceId, utterance);
  }

  public async finishUtterance(utteranceId: string): Promise<SpeechDeliveryResult> {
    const utterance = this.#requireUtterance(utteranceId);
    utterance.finished = true;
    this.#finalizeThoughtRecord(utteranceId, utterance);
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

  /** 显式清理单条气泡及其可选临时 stepId 关联的思考缓存（供 discard 兜底调用）。 */
  public clearUtteranceThought(sessionId: string, utteranceId: string, stepId?: string): void {
    const sessionMap = this.#thoughtsBySession.get(sessionId);
    if (sessionMap !== undefined) {
      sessionMap.delete(utteranceId);
      if (sessionMap.size === 0) {
        this.#thoughtsBySession.delete(sessionId);
      }
    }
    if (stepId !== undefined && stepId.length > 0) {
      this.#pendingThoughtsByStep.delete(this.#stepKey(sessionId, stepId));
    }
  }

  /** 无 speak 步进结束时清理 pending，并发布带 stepId 的 discard，避免前端永久临时占位。 */
  public discardPendingThought(sessionId: string, stepId: string): void {
    const key = this.#stepKey(sessionId, stepId);
    const pending = this.#pendingThoughtsByStep.get(key);
    if (pending === undefined) return;
    this.#pendingThoughtsByStep.delete(key);
    const temporaryUtteranceId = `step:${stepId}`;
    this.#recordDiscard(sessionId, {
      utteranceId: temporaryUtteranceId,
      turnId: pending.turnId,
      stepId,
    });
    this.#bus.publish(sessionId, {
      type: "utterance.discard",
      sessionId,
      turnId: pending.turnId,
      utteranceId: temporaryUtteranceId,
      stepId,
      reason: "step_completed_without_utterance",
    });
  }

  /** 页面刷新/重连时尚未绑定 utteranceId 的前置思考快照。 */
  public getPendingThoughts(sessionId: string): Readonly<Record<string, UtteranceThoughtSnapshot>> {
    const out: Record<string, UtteranceThoughtSnapshot> = {};
    for (const pending of this.#pendingThoughtsByStep.values()) {
      if (pending.sessionId !== sessionId || pending.text.trim().length === 0) continue;
      out[pending.stepId] = {
        utteranceId: "",
        turnId: pending.turnId,
        stepId: pending.stepId,
        ...(pending.attemptId === undefined ? {} : { attemptId: pending.attemptId }),
        text: pending.text,
        streaming: true,
      };
    }
    return out;
  }

  /** 有界 discard tombstone，供重连时清理漏收事件留下的本地占位。 */
  public getDiscardedUtterances(sessionId: string): readonly DiscardedUtteranceSnapshot[] {
    return [...(this.#discardedBySession.get(sessionId)?.values() ?? [])].map((item) => ({
      ...item,
    }));
  }

  /**
   * 返回指定会话全部非空独立气泡思考记录（严格以 utteranceId 为键，供历史回放与重连快照使用）。
   */
  public getSessionThoughts(sessionId: string): Readonly<Record<string, UtteranceThoughtSnapshot>> {
    const sessionMap = this.#thoughtsBySession.get(sessionId);
    if (sessionMap === undefined || sessionMap.size === 0) {
      return {};
    }
    const out: Record<string, UtteranceThoughtSnapshot> = {};
    for (const [utteranceId, record] of sessionMap.entries()) {
      if (record.text.trim().length > 0) {
        out[utteranceId] = { ...record };
      }
    }
    return out;
  }

  #finalizeThoughtRecord(utteranceId: string, utterance: Utterance): void {
    // 仅当本次气泡既有真实非空思考又有实际说出口的正文时才保留终态思考记录；
    // `--think off`（空思考）或未出字中止气泡一律移除，避免历史回放出现空思考条或幽灵记录。
    if (utterance.thoughtText.trim().length > 0 && utterance.deliveredText.trim().length > 0) {
      this.#setThoughtRecord(utterance.sessionId, {
        utteranceId,
        turnId: utterance.turnId,
        ...(utterance.stepId === undefined ? {} : { stepId: utterance.stepId }),
        ...(utterance.attemptId === undefined ? {} : { attemptId: utterance.attemptId }),
        text: utterance.thoughtText,
        streaming: false,
      });
    } else {
      this.clearUtteranceThought(utterance.sessionId, utteranceId, utterance.stepId);
    }
  }

  #setThoughtRecord(sessionId: string, record: UtteranceThoughtSnapshot): void {
    let sessionMap = this.#thoughtsBySession.get(sessionId);
    if (sessionMap === undefined) {
      sessionMap = new Map();
      this.#thoughtsBySession.set(sessionId, sessionMap);
    }
    if (!sessionMap.has(record.utteranceId) && sessionMap.size >= MAX_THOUGHTS_PER_SESSION) {
      const oldest = sessionMap.keys().next().value;
      if (oldest !== undefined) sessionMap.delete(oldest);
    }
    sessionMap.set(record.utteranceId, record);
  }

  #stepKey(sessionId: string, stepId: string): string {
    return `${sessionId}\u0000${stepId}`;
  }

  #publishThoughtReset(
    sessionId: string,
    turnId: string,
    stepId: string,
    attemptId: string,
    utteranceId?: string,
  ): void {
    this.#bus.publish(sessionId, {
      type: "thought.delta",
      sessionId,
      turnId,
      ...(utteranceId === undefined ? {} : { utteranceId }),
      stepId,
      attemptId,
      reset: true,
      deltaText: "",
      chunkIndex: 0,
    });
  }

  #recordDiscard(sessionId: string, record: DiscardedUtteranceSnapshot): void {
    let sessionMap = this.#discardedBySession.get(sessionId);
    if (sessionMap === undefined) {
      sessionMap = new Map();
      this.#discardedBySession.set(sessionId, sessionMap);
    }
    if (!sessionMap.has(record.utteranceId) && sessionMap.size >= MAX_DISCARDS_PER_SESSION) {
      const oldest = sessionMap.keys().next().value;
      if (oldest !== undefined) sessionMap.delete(oldest);
    }
    sessionMap.set(record.utteranceId, record);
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
      ...(utterance.stepId === undefined ? {} : { stepId: utterance.stepId }),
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
