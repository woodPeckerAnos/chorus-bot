/**
 * 独立 Talker 温和排程队列（`DecoupledSpeechQueue`）。
 *
 * 解决旧版 `SpeechGate` 在思考期打断与并发回传时的两大顽疾：
 * 1. **温和排队不粗暴腰斩正文**：正在流式输出的 `Talker` 气泡（已吐出首个正文字符）遇到
 *    后台 `JOB_FINISHED` 触发的新发言请求时，新汇报礼貌排队等待当前气泡完整说完再独立冒泡；
 * 2. **零 `No speech delivered` 空壳墓碑**：若用户在主循环思考中或 `Talker` 尚未吐出首个正文字符前
 *    补发新消息，通过 `notifyUserFollowUp` 静默回收未出字的占位气泡并触发 `onDiscardPlaceholder`，
 *    绝不向聊天流写入空 `BOT_SPOKE` 或残留 `No speech delivered` 占位卡。
 */
import { performance } from "node:perf_hooks";
import {
  EffectScope,
  getCurrentTurnTrace,
  type ChannelGateway,
  type FailureTaxonomy,
  type MindState,
  type StanceFrame,
} from "@chorus-bot/contracts";
import { DefaultOutputGuard } from "./output-gate/output-guard.js";
import { StreamingOutputGuard } from "./output-gate/streaming-output-guard.js";
import { buildSpeechTurnFailure, iterateTalkerEvents } from "./speech-gate/pump-helpers.js";
import type {
  BotSpokeDelivery,
  DeliverySink,
  ExecutiveTalkerDirective,
  OutputGuard,
  RecentTurnsProvider,
  SpeechErrorReporter,
  SpeechTurnFailureReporter,
  Talker,
  TalkerThinkMode,
} from "./speech-gate/types.js";

export interface DecoupledSpeakInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly directive: ExecutiveTalkerDirective;
  readonly mindState: MindState;
  /**
   * 单次独立 Talker 发言的动态推理开关；缺省时依次回退 `directive.think` -> `"off"`，
   * 保证日常闲聊与安抚语默认关闭推理、复杂场景按需显式开启。
   */
  readonly think?: TalkerThinkMode;
  /** 可选主循环步进临时关联键（如 `step-1`），用于在 `utterance.begin` 前后精确绑定气泡思考流。 */
  readonly stepId?: string;
  readonly userText?: string;
  readonly hasMediaInput?: boolean;
  readonly artifactUrls?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface DecoupledSpeakResult {
  readonly spokenText: string;
  readonly utteranceId?: string;
  readonly wasInterrupted: boolean;
  readonly skipped: boolean;
}

export interface DecoupledSpeechQueueOptions {
  readonly gateway: ChannelGateway;
  readonly talker: Talker;
  readonly recentTurns: RecentTurnsProvider;
  readonly onBotSpoke: DeliverySink;
  /** 未吐出首个正文字符前被新消息静默回收时回调（通知前端删除占位气泡，绝不留 No speech delivered）。 */
  readonly onDiscardPlaceholder?: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly utteranceId: string;
    readonly stepId?: string;
    readonly reason: string;
  }) => void | Promise<void>;
  readonly outputGuard?: OutputGuard;
  readonly onTurnFailure?: SpeechTurnFailureReporter;
  readonly onError?: SpeechErrorReporter;
  readonly parentScope?: EffectScope;
}

interface ActiveSpeechRun {
  readonly sessionId: string;
  readonly turnId: string;
  readonly utteranceId: string;
  readonly stepId?: string;
  readonly controller: AbortController;
  hasEmittedSpeech: boolean;
  pushedText: string;
  bargeInText?: string;
  discardedSilently: boolean;
}

interface SessionSpeechQueueState {
  tail: Promise<void>;
  active?: ActiveSpeechRun;
}

/** 构造仅用于满足 OutputGuard/Talker 最小契约的纯只读占位 Stance（不含任何旧版 HOLD/BRIDGE 语义）。 */
function neutralStance(turnId: string, mindState: MindState, intent: string): StanceFrame {
  return {
    turnId,
    stateVersion: mindState.stateVersion,
    posture: "DIRECT",
    holdTimeoutMs: 0,
    interruptCurrentSpeech: false,
    inflightActions: [],
    missingCapabilities: [],
    forbidClaimingIncapacity: false,
    forbidGuessingFacts: true,
    suggestedAngle: intent,
  };
}

/**
 * 独立于大脑主循环的按会话串行、温和排队发言执行器。
 */
export class DecoupledSpeechQueue {
  readonly #gateway: ChannelGateway;
  readonly #talker: Talker;
  readonly #recentTurns: RecentTurnsProvider;
  readonly #onBotSpoke: DeliverySink;
  readonly #onDiscardPlaceholder: DecoupledSpeechQueueOptions["onDiscardPlaceholder"];
  readonly #outputGuard: OutputGuard;
  readonly #onTurnFailure: SpeechTurnFailureReporter | undefined;
  readonly #onError: SpeechErrorReporter | undefined;
  readonly #scope: EffectScope;
  readonly #sessions = new Map<string, SessionSpeechQueueState>();
  #utteranceSeq = 0;

  public constructor(options: DecoupledSpeechQueueOptions) {
    this.#gateway = options.gateway;
    this.#talker = options.talker;
    this.#recentTurns = options.recentTurns;
    this.#onBotSpoke = options.onBotSpoke;
    this.#onDiscardPlaceholder = options.onDiscardPlaceholder;
    this.#outputGuard = options.outputGuard ?? new DefaultOutputGuard();
    this.#onTurnFailure = options.onTurnFailure;
    this.#onError = options.onError;
    this.#scope = options.parentScope?.fork("speech-queue") ?? new EffectScope("speech-queue");

    this.#scope.onDispose("abort-active-speech", async () => {
      const tails: Promise<void>[] = [];
      for (const state of this.#sessions.values()) {
        state.active?.controller.abort("speech queue disposed");
        tails.push(state.tail.catch(() => undefined));
      }
      await Promise.all(tails);
    });
  }

  public get scope(): EffectScope {
    return this.#scope;
  }

  /**
   * 将一次独立发言请求排入会话队列尾部：
   * - 若当前已有气泡正在流式吐字，本请求温和等待其完整说完后再独立起新气泡；
   * - 返回 Talker 实际说出口的原文，写回主循环 `[BOT_SPOKE]` 回执。
   */
  public speak(input: DecoupledSpeakInput): Promise<DecoupledSpeakResult> {
    if (this.#scope.signal.aborted || input.signal?.aborted) {
      return Promise.resolve({ spokenText: "", wasInterrupted: true, skipped: true });
    }
    const state = this.#getOrCreateSession(input.sessionId);
    const run = state.tail.catch(() => undefined).then(() => this.#executeSpeech(state, input));
    state.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * 用户在思考期或 Talker 尚未吐出首个正文字符前补发新消息时调用：
   * 仅当当前占位气泡尚未输出任何正文字符时静默回收该占位气泡，绝不粗暴腰斩已经开口的正文。
   */
  public async notifyUserFollowUp(sessionId: string): Promise<boolean> {
    const state = this.#sessions.get(sessionId);
    const active = state?.active;
    if (active === undefined || active.hasEmittedSpeech) {
      return false;
    }
    active.discardedSilently = true;
    active.controller.abort("superseded_before_first_speech_char");
    return true;
  }

  /**
   * 显式用户打断（barge-in）：
   * - 若尚未吐出正文首字，静默回收占位气泡（零 `No speech delivered` 墓碑）；
   * - 若已吐出正文，立即中止流并按渠道实际已播文本完成截断对账。
   */
  public async bargeIn(sessionId: string, actualSpokenText?: string): Promise<void> {
    const state = this.#sessions.get(sessionId);
    const active = state?.active;
    if (active === undefined) return;
    if (
      !active.hasEmittedSpeech &&
      (actualSpokenText === undefined || actualSpokenText.trim().length === 0)
    ) {
      active.discardedSilently = true;
    } else if (actualSpokenText !== undefined) {
      active.bargeInText = actualSpokenText;
    }
    active.controller.abort("user_barge_in");
    await state?.tail.catch(() => undefined);
  }

  public async dispose(): Promise<void> {
    await this.#scope.dispose("speech queue disposed");
  }

  #getOrCreateSession(sessionId: string): SessionSpeechQueueState {
    let state = this.#sessions.get(sessionId);
    if (state === undefined) {
      state = { tail: Promise.resolve() };
      this.#sessions.set(sessionId, state);
    }
    return state;
  }

  async #executeSpeech(
    state: SessionSpeechQueueState,
    input: DecoupledSpeakInput,
  ): Promise<DecoupledSpeakResult> {
    if (this.#scope.signal.aborted || input.signal?.aborted) {
      return { spokenText: "", wasInterrupted: true, skipped: true };
    }

    const utteranceId = `${this.#gateway.channelId}:${input.sessionId}:${++this.#utteranceSeq}`;
    const controller = new AbortController();
    const combinedSignal = AbortSignal.any([
      this.#scope.signal,
      controller.signal,
      ...(input.signal === undefined ? [] : [input.signal]),
    ]);

    const active: ActiveSpeechRun = {
      sessionId: input.sessionId,
      turnId: input.turnId,
      utteranceId,
      ...(input.stepId === undefined ? {} : { stepId: input.stepId }),
      controller,
      hasEmittedSpeech: false,
      pushedText: "",
      discardedSilently: false,
    };
    state.active = active;

    // 单次调用显式传入的 think 优先，其次取 directive.think，缺省严格为 "off"。
    const effectiveThink: TalkerThinkMode = input.think ?? input.directive.think ?? "off";
    const stance = neutralStance(input.turnId, input.mindState, input.directive.intent);
    const guarded = new StreamingOutputGuard(this.#outputGuard, stance, input.mindState);
    let thoughtChunkIndex = 0;

    try {
      if (input.stepId !== undefined) {
        await this.#gateway.beginUtterance(utteranceId, input.turnId, { stepId: input.stepId });
      } else {
        await this.#gateway.beginUtterance(utteranceId, input.turnId);
      }
    } catch (error: unknown) {
      if (state.active === active) delete state.active;
      this.#reportError(error, input.sessionId, input.turnId, utteranceId);
      return { spokenText: "", wasInterrupted: true, skipped: true };
    }

    try {
      const recentTurns = await this.#recentTurns(input.sessionId);
      const trace = getCurrentTurnTrace();
      if (trace !== undefined) {
        trace.tTalkerDispatch ??= performance.now();
      }

      const talkerRequest = {
        stance,
        mindState: input.mindState,
        recentTurns,
        signal: combinedSignal,
        executiveDirective: {
          ...input.directive,
          think: effectiveThink,
        },
        think: effectiveThink,
        ...(input.userText === undefined ? {} : { userText: input.userText }),
        ...(input.hasMediaInput === true
          ? {
              turnContext: {
                userMessage: input.userText ?? "",
                recentHistory: recentTurns,
                spokenInThisTurn: [],
                hasMediaInput: true,
              },
            }
          : {}),
      };

      for await (const event of iterateTalkerEvents(this.#talker, talkerRequest)) {
        if (combinedSignal.aborted) break;
        if (event.type === "thought") {
          if (event.text.length > 0 && this.#gateway.pushThoughtChunk !== undefined) {
            await this.#gateway.pushThoughtChunk({
              utteranceId,
              turnId: input.turnId,
              ...(input.stepId === undefined ? {} : { stepId: input.stepId }),
              deltaText: event.text,
              chunkIndex: thoughtChunkIndex++,
            });
          }
          continue;
        }
        const safe = guarded.push(event.text);
        if (safe.length > 0 && !combinedSignal.aborted) {
          active.hasEmittedSpeech = true;
          active.pushedText += safe;
          await this.#gateway.pushChunk({
            utteranceId,
            turnId: input.turnId,
            deltaText: safe,
            isFinal: false,
          });
        }
      }

      if (!combinedSignal.aborted) {
        const tail = guarded.flush();
        if (tail.length > 0) {
          active.hasEmittedSpeech = true;
          active.pushedText += tail;
          await this.#gateway.pushChunk({
            utteranceId,
            turnId: input.turnId,
            deltaText: tail,
            isFinal: true,
          });
        }
      }

      // 若在尚未吐出首个正文字符前被静默回收（如用户连发补问或停机），不落盘空 BOT_SPOKE，
      // 通知前端移除空占位气泡，彻底杜绝 No speech delivered 残骸。
      if (!active.hasEmittedSpeech && (active.discardedSilently || combinedSignal.aborted)) {
        await this.#discardSilently(active, "superseded_before_first_char");
        return { spokenText: "", utteranceId, wasInterrupted: true, skipped: true };
      }

      if (combinedSignal.aborted) {
        const delivery = await this.#gateway.abortUtterance(utteranceId, "interrupted");
        const finalSpoken = active.bargeInText ?? (delivery.actualSpokenText || active.pushedText);
        if (finalSpoken.trim().length === 0) {
          await this.#discardSilently(active, "aborted_empty");
          return { spokenText: "", utteranceId, wasInterrupted: true, skipped: true };
        }
        await this.#commitDelivery({
          sessionId: input.sessionId,
          turnId: input.turnId,
          utteranceId,
          actualSpokenText: finalSpoken,
          wasInterrupted: true,
          consumedSparkIds: [],
          speechKind: "utter",
        });
        return { spokenText: finalSpoken, utteranceId, wasInterrupted: true, skipped: false };
      }

      // 正常流结束但正文仍为空（包括只输出空白字符）时，必须先走静默 discard 再返回。
      // 严禁先 finishUtterance 再补救：finish 会留下一个 non-streaming 空气泡，并让前端
      // 错失专门的 utterance.discard 清理帧；此处直接回收占位且不提交空 BOT_SPOKE。
      if (active.pushedText.trim().length === 0) {
        await this.#discardSilently(active, "empty_model_output");
        return { spokenText: "", utteranceId, wasInterrupted: false, skipped: true };
      }

      const delivery = await this.#gateway.finishUtterance(utteranceId);
      const finalSpoken = delivery.actualSpokenText || active.pushedText;
      if (finalSpoken.trim().length === 0) {
        await this.#discardSilently(active, "empty_model_output");
        return { spokenText: "", utteranceId, wasInterrupted: false, skipped: true };
      }
      await this.#commitDelivery({
        sessionId: input.sessionId,
        turnId: input.turnId,
        utteranceId,
        actualSpokenText: finalSpoken,
        wasInterrupted: false,
        consumedSparkIds: [],
        speechKind: "utter",
      });
      return { spokenText: finalSpoken, utteranceId, wasInterrupted: false, skipped: false };
    } catch (error: unknown) {
      if (combinedSignal.aborted && !active.hasEmittedSpeech) {
        await this.#discardSilently(active, "aborted_before_speech");
        return { spokenText: "", utteranceId, wasInterrupted: true, skipped: true };
      }
      const { failure } = buildSpeechTurnFailure({
        sessionId: input.sessionId,
        turnId: input.turnId,
        utteranceId,
        error,
        hadOutputDelta: active.hasEmittedSpeech,
      });
      try {
        await this.#gateway.abortUtterance(utteranceId, failure.code);
      } catch {
        // 渠道中止异常不覆盖主失败原因。
      }
      await this.#reportFailure(
        failure.code,
        failure.retryable,
        failure.userHint,
        input,
        utteranceId,
        failure.partialDiscarded,
      );
      this.#reportError(error, input.sessionId, input.turnId, utteranceId);
      return {
        spokenText: active.pushedText,
        utteranceId,
        wasInterrupted: true,
        skipped: !active.hasEmittedSpeech,
      };
    } finally {
      if (state.active === active) {
        delete state.active;
      }
    }
  }

  async #discardSilently(active: ActiveSpeechRun, reason: string): Promise<void> {
    try {
      const discardable = this.#gateway as ChannelGateway & {
        discardUtterance?: (utteranceId: string, reason: string) => Promise<void> | void;
      };
      if (typeof discardable.discardUtterance === "function") {
        await discardable.discardUtterance(active.utteranceId, reason);
      } else {
        await this.#gateway.abortUtterance(active.utteranceId, reason);
      }
    } catch {
      // 忽略静默回收时的渠道清理异常。
    }
    try {
      await this.#onDiscardPlaceholder?.({
        sessionId: active.sessionId,
        turnId: active.turnId,
        utteranceId: active.utteranceId,
        ...(active.stepId === undefined ? {} : { stepId: active.stepId }),
        reason,
      });
    } catch {
      // 观测回调失败不影响队列推进。
    }
  }

  async #commitDelivery(delivery: BotSpokeDelivery): Promise<void> {
    try {
      await this.#onBotSpoke(delivery);
    } catch (error: unknown) {
      this.#reportError(error, delivery.sessionId, delivery.turnId);
    }
  }

  async #reportFailure(
    code: FailureTaxonomy,
    retryable: boolean,
    userHint: string,
    input: DecoupledSpeakInput,
    utteranceId: string,
    partialDiscarded: boolean,
  ): Promise<void> {
    try {
      await this.#onTurnFailure?.({
        sessionId: input.sessionId,
        turnId: input.turnId,
        utteranceId,
        code,
        retryable,
        userHint,
        partialDiscarded,
      });
    } catch {
      // 忽略失败通知回调自身错误。
    }
  }

  #reportError(error: unknown, sessionId: string, turnId?: string, utteranceId?: string): void {
    try {
      this.#onError?.(error, {
        sessionId,
        ...(turnId === undefined ? {} : { turnId }),
        ...(utteranceId === undefined ? {} : { utteranceId }),
      });
    } catch {
      // 忽略观测错误回调异常。
    }
  }
}
