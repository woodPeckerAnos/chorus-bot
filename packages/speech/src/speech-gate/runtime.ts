import { performance } from "node:perf_hooks";
import {
  getCurrentTurnTrace,
  type MindState,
  type SparkItem,
  type SpeechDeliveryResult,
  type StanceFrame,
  type TurnSpeechRequest,
} from "@chorus-bot/contracts";
import { StreamingOutputGuard } from "../output-gate/streaming-output-guard.js";
import { SpeechGateBase, runWithSavedTrace } from "./base.js";
import { waitForDoneWithGrace } from "./cancellation.js";
import {
  buildSpeechTurnFailure,
  buildTalkerRequest,
  iterateTalkerEvents,
  selectIdlePendingSpark,
  selectPendingSpark,
} from "./pump-helpers.js";
import type { ActiveUtterance, PendingHold, SessionState, SpeechErrorContext } from "./types.js";

function directiveDeliveryId(request: TurnSpeechRequest): string {
  return `directive:${request.speechId}`;
}

/** SpeechGate 的生成、取消与投递协调实现。 */
export abstract class SpeechGateRuntime extends SpeechGateBase {
  protected scheduleHold(
    session: SessionState,
    stance: StanceFrame,
    userText: string | undefined,
    consumedSparkIds: readonly string[],
  ): void {
    const id = ++this.holdSequence;
    const trace = getCurrentTurnTrace();
    // HOLD 等待期同样属于一个 turn：降级定时器由 turn 作用域托管，打断时随作用域
    // 一起销毁，不会留下幽灵 BRIDGE。
    const turnScope = session.scope.fork(`turn:${stance.turnId}`);
    session.turnScope = turnScope;
    const pending: PendingHold = {
      id,
      ...(userText !== undefined ? { userText } : {}),
      consumedSparkIds,
      ...(trace !== undefined ? { trace } : {}),
      scheduledAt: performance.now(),
    };
    turnScope.setTimeout(
      "hold-fallback",
      () => {
        // 定时器回调已脱离原 ALS 上下文：显式恢复保存的 trace，四段 TTFT 打点
        // 仍落在原 turn 上；回调重新进入同一 session 队列，不递归调用公开方法。
        const run = runWithSavedTrace(pending.trace, () =>
          this.enqueue(session.sessionId, async (current) => {
            if (current.pendingHold?.id !== id) {
              // 这一轮已被取消：兜底回收本定时器自己创建的子域，不误伤新 turn。
              if (current.turnScope === turnScope) {
                await this.disposeTurnScope(current, "HOLD_TIMEOUT_SUPERSEDED");
              }
              return;
            }
            this.recordHoldWait(pending);
            current.pendingHold = undefined;
            const latest = current.latestMindState;
            if (latest === undefined) {
              await this.disposeTurnScope(current, "HOLD_TIMEOUT_WITHOUT_MIND_STATE");
              return;
            }
            // HOLD 到期只把同一份决策改为 BRIDGE；turnId 保持不变，但 utterance
            // generation 会递增，后续 DONE 不会再次触发 DIRECT 完整回答。
            await this.startResponse(current, {
              stance: { ...stance, posture: "BRIDGE" },
              mindState: latest,
              userText: pending.userText,
              consumedSparkIds: pending.consumedSparkIds,
              abortReason: "HOLD_TIMEOUT",
            });
          }),
        );
        run.catch((error: unknown) => {
          this.reportError(error, { sessionId: session.sessionId, turnId: stance.turnId });
        });
      },
      stance.holdTimeoutMs,
    );
    session.pendingHold = pending;
  }

  protected recordHoldWait(pending: PendingHold): void {
    if (pending.trace === undefined) {
      return;
    }
    pending.trace.holdWaitMs += Math.max(0, performance.now() - pending.scheduledAt);
  }

  protected stanceForResponse(
    session: SessionState,
    mindState: MindState,
    posture: StanceFrame["posture"],
  ): StanceFrame | undefined {
    const base = session.latestStance ?? session.active?.stance;
    if (base === undefined) {
      return undefined;
    }
    return {
      ...base,
      stateVersion: mindState.stateVersion,
      posture,
    };
  }

  protected async startSparkResponse(
    session: SessionState,
    mindState: MindState,
    spark: SparkItem,
    abortReason: string,
  ): Promise<void> {
    const stance: StanceFrame = {
      turnId: `spark:${spark.sparkId}`,
      stateVersion: mindState.stateVersion,
      posture: "DIRECT",
      holdTimeoutMs: 0,
      // INTERRUPT 级 Spark 需要立即熔断当前发言；posture 仍只决定如何开口。
      interruptCurrentSpeech: spark.urgency === "INTERRUPT",
      inflightActions: [],
      missingCapabilities: [],
      forbidClaimingIncapacity: true,
      forbidGuessingFacts: true,
      suggestedAngle: spark.summary,
    };
    session.latestStance = stance;
    session.latestUserText = spark.summary;
    await this.startResponse(session, {
      stance,
      mindState,
      userText: spark.summary,
      consumedSparkIds: [spark.sparkId],
      abortReason,
    });
  }

  protected async startResponse(
    session: SessionState,
    input: {
      readonly stance: StanceFrame;
      readonly mindState: MindState;
      readonly userText: string | undefined;
      readonly consumedSparkIds: readonly string[];
      readonly abortReason: string;
      readonly directiveRequest?: import("@chorus-bot/contracts").TurnSpeechRequest;
    },
  ): Promise<void> {
    // 版本栅栏/新姿态统一走 cancelActive：旧 turn 作用域在此同步中止。
    await this.cancelActive(session, input.abortReason);
    if (this.stopped) {
      return;
    }

    const generation = ++session.generation;
    const utteranceId = `${this.gateway.channelId}:${session.sessionId}:${++this.utteranceSequence}`;
    let resolveDone = (): void => undefined;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    // 本轮 utterance 的所有者：Talker 流的 signal 直接取自 turn 作用域，
    // 打断时与 HOLD 定时器、渠道截断对账一起原子中止。
    const turnScope =
      input.directiveRequest?.scope ?? session.scope.fork(`turn:${input.stance.turnId}`);
    session.turnScope = turnScope;
    const active: ActiveUtterance = {
      sessionId: session.sessionId,
      utteranceId,
      turnId: input.stance.turnId,
      generation,
      baseStateVersion: input.mindState.stateVersion,
      stance: input.stance,
      mindState: input.mindState,
      ...(input.userText !== undefined ? { userText: input.userText } : {}),
      consumedSparkIds: [...new Set(input.consumedSparkIds)],
      turnScope,
      ...(input.directiveRequest === undefined ? {} : { directiveRequest: input.directiveRequest }),
      done,
      resolveDone,
      pushedText: "",
      finalizing: false,
      interruptionRequested: false,
    };

    // begin 也处在协调队列内，其他事件不能抢先 begin 另一个 utterance。
    // dispose 可直接使 generation 失效，因此 begin 返回后必须再检查；若
    // 检查失败，要关闭刚 begin 的渠道句柄，不能留下永远无人 finish 的流。
    try {
      await this.gateway.beginUtterance(utteranceId, input.stance.turnId);
    } catch (error) {
      if (session.turnScope === turnScope) {
        session.turnScope = undefined;
      }
      active.resolveDone();
      await turnScope.dispose("BEGIN_UTTERANCE_FAILED");
      throw error;
    }
    if (this.stopped || generation !== session.generation) {
      active.interruptionRequested = true;
      try {
        const result = await this.gateway.abortUtterance(
          utteranceId,
          "GENERATION_SUPERSEDED_BEFORE_BEGIN",
        );
        this.scheduleDelivery(session, active, result, true);
      } catch (error) {
        this.reportError(error, SpeechGateRuntime.contextOf(active));
      } finally {
        if (session.turnScope === turnScope) {
          session.turnScope = undefined;
        }
        // 先放行 active.done，再回收子域：等待方不会被作用域销毁拖住。
        active.resolveDone();
        await turnScope.dispose("GENERATION_SUPERSEDED_BEFORE_BEGIN");
      }
      return;
    }

    session.active = active;
    for (const sparkId of active.consumedSparkIds) {
      session.consumedSparkIds.add(sparkId);
    }

    // 不 await pump：否则协调队列会被整个模型流占住，版本更新无法及时
    // abort。pump 内部的 finally 只负责自己的生命周期，不递归启动新流。
    void this.pump(session, active).catch((error: unknown) => {
      this.reportError(error, SpeechGateRuntime.contextOf(active));
      active.resolveDone();
      if (session.active === active) {
        session.active = undefined;
      }
    });
  }

  protected async pump(session: SessionState, active: ActiveUtterance): Promise<void> {
    const directive = active.directiveRequest?.directive;
    const guardMindState =
      directive?.kind === "ACK"
        ? { ...active.mindState, verifiedFacts: [], passthroughSlots: {} }
        : active.mindState;
    const guarded = new StreamingOutputGuard(this.outputGuard, active.stance, guardMindState);
    let deliveredGuardedText = false;
    let emittedAckChars = 0;
    let thoughtChunkIndex = 0;
    const maxAckChars = directive?.kind === "ACK" ? directive.maxChars : undefined;

    const pushGuarded = async (rawText: string): Promise<boolean> => {
      let text = rawText;
      if (text.length === 0) {
        return true;
      }
      if (maxAckChars !== undefined) {
        const remaining = Math.max(0, maxAckChars - emittedAckChars);
        text = Array.from(text).slice(0, remaining).join("");
        if (text.length === 0) return true;
        emittedAckChars += Array.from(text).length;
      }
      if (!this.isCurrent(session, active)) {
        return false;
      }
      await this.gateway.pushChunk({
        utteranceId: active.utteranceId,
        turnId: active.turnId,
        deltaText: text,
        isFinal: false,
      });
      active.pushedText += text;
      deliveredGuardedText = true;
      return this.isCurrent(session, active);
    };

    try {
      const recentTurns =
        active.directiveRequest?.turnContext.recentHistory ??
        (await this.recentTurns(active.sessionId));
      const request = buildTalkerRequest(active, recentTurns);
      const trace = getCurrentTurnTrace();
      if (trace !== undefined && trace.tTalkerDispatch === undefined) {
        trace.tTalkerDispatch = performance.now();
      }
      for await (const event of iterateTalkerEvents(this.talker, request)) {
        if (!this.isCurrent(session, active)) {
          return;
        }
        // 强不变量：OutputGuard 只作用于 speech_delta，严禁拦截或改写 thought_delta。
        if (event.type === "thought") {
          if (event.text.length > 0 && this.gateway.pushThoughtChunk !== undefined) {
            await this.gateway.pushThoughtChunk({
              utteranceId: active.utteranceId,
              turnId: active.turnId,
              deltaText: event.text,
              chunkIndex: thoughtChunkIndex++,
            });
          }
          continue;
        }
        if (!(await pushGuarded(guarded.push(event.text)))) {
          return;
        }
        if (maxAckChars !== undefined && emittedAckChars >= maxAckChars) break;
      }
      if (
        !(maxAckChars !== undefined && emittedAckChars >= maxAckChars) &&
        !(await pushGuarded(guarded.flush()))
      ) {
        return;
      }
      if (!this.isCurrent(session, active)) {
        return;
      }

      if (!deliveredGuardedText) {
        // 合法 slot 水合为空或 Talker 没有正文时，沿用确定性安全回退，
        // 避免 begin 后静默 finish；回退本身同样是普通非 final 增量。
        const fallback =
          directive?.kind === "ACK"
            ? "我还在等已确认的信息。"
            : "请补充关键细节，以便基于已确认的信息准确回答。";
        if (!(await pushGuarded(fallback))) {
          return;
        }
      }
      if (!this.isCurrent(session, active)) {
        return;
      }

      // finish 与 abort 可能和 barge-in 竞争。finalizing 让取消方知道不要
      // 并发调用 abort，而是 abort signal、等待 finish 返回渠道实际结果。
      active.finalizing = true;
      const result = await this.gateway.finishUtterance(active.utteranceId);
      const wasInterrupted = result.wasInterrupted || active.interruptionRequested;
      if (session.active === active) {
        session.active = undefined;
      }
      active.resolveDone();
      this.scheduleDelivery(session, active, result, wasInterrupted);
    } catch (error) {
      const { failure, isSafetyBlock } = buildSpeechTurnFailure({
        sessionId: active.sessionId,
        turnId: active.turnId,
        utteranceId: active.utteranceId,
        error,
        hadOutputDelta: deliveredGuardedText,
      });
      if (active.finalizing) {
        this.settleActiveBestEffort(session, active);
      } else if (this.isCurrent(session, active)) {
        active.finalizing = true;
        try {
          const result = await this.gateway.abortUtterance(
            active.utteranceId,
            isSafetyBlock ? failure.code : "TALKER_OR_GATEWAY_ERROR",
          );
          if (session.active === active) {
            session.active = undefined;
          }
          active.resolveDone();
          // 风控拦截时丢弃半截草稿（不写入正常 assistant 历史），以隔离态空对账释放协调器。
          const reconciled = isSafetyBlock
            ? { ...result, actualSpokenText: "", wasInterrupted: true }
            : result;
          this.scheduleDelivery(
            session,
            active,
            reconciled,
            true,
            isSafetyBlock ? failure.code : undefined,
          );
        } catch (abortError) {
          this.reportError(abortError, SpeechGateRuntime.contextOf(active));
          this.settleActiveBestEffort(session, active);
        }
      }
      if (!active.turnScope.signal.aborted) {
        this.reportTurnFailure(failure);
        this.reportError(error, SpeechGateRuntime.contextOf(active));
      }
    } finally {
      // turn 作用域被父域停机直接销毁时不能在这里清掉 session.active：gate 的清理项
      // 还要靠它同步发起 gateway.abortUtterance 完成截断对账。cancelActive 自己
      // 走的路径已先一步清空，这里只是兜底覆盖 pump 自行退出的分支。
      if (
        session.active === active &&
        !active.finalizing &&
        !active.turnScope.signal.aborted &&
        !this.stopped
      ) {
        session.active = undefined;
      }
      // resolveDone 是幂等 Promise 解决操作；覆盖 return、异常和取消路径，
      // 让等待旧流退出的新 generation 永远不会被卡住。
      active.resolveDone();
      if (session.turnScope === active.turnScope) {
        session.turnScope = undefined;
      }
      // 正常结束也要回收子域，保持作用域树干净。dispose 幂等：与取消路径复用
      // 同一个 Promise（且在 resolveDone 之后），因此不会死锁。
      await active.turnScope.dispose("utterance completed");
    }
  }

  protected async cancelActive(session: SessionState, reason: string): Promise<void> {
    const active = session.active;
    /*
     * 关键时序（下面第一条 await 之前不得再插入 await）：
     * dispose() 的 abort 是同步的，但返回一个 Promise，所以这里只同步发起销毁，
     * 让 turn 作用域的 signal 在同一 tick 内中止，随后继续同步走到
     * gateway.abortUtterance(...)。若中途 await，pump 可能抢先清空 session.active，
     * 截断对账（actualSpokenText / wasInterrupted）就会丢失。
     */
    const disposing = this.disposeTurnScope(session, reason);
    if (active === undefined) {
      session.generation += 1;
      await disposing;
      return;
    }
    session.generation += 1;
    active.interruptionRequested = true;

    if (active.finalizing) {
      // gateway.finish 已在进行，不能再对同一渠道并发 abort；等它给出
      // actualSpokenText/wasInterrupted，pump 会把该真实结果送到 sink。finish
      // 不合作时只给有限宽限，随后以最佳已知文本收尾，不能堵住新流/dispose。
      await waitForDoneWithGrace(session.scope, active.done);
      this.settleActiveBestEffort(session, active);
      await disposing;
      return;
    }

    if (session.active === active) {
      session.active = undefined;
    }
    let result: SpeechDeliveryResult;
    try {
      result = await this.gateway.abortUtterance(active.utteranceId, reason);
    } catch (error) {
      this.reportError(error, SpeechGateRuntime.contextOf(active));
      // generation/active identity 已先失效，旧 Talker 之后不能再写新 chunk。
      // 给合作流一次短宽限；abort 失败且 Talker 不合作时也不能无界等待。
      await waitForDoneWithGrace(session.scope, active.done);
      this.settleActiveBestEffort(session, active);
      await disposing;
      return;
    }
    // abort 已结束渠道写入；再等 pump 退出 async iterator，之后新流才能
    // begin。delivery 去重以 utteranceId 为键，同 turn 的重生成仍可分别记录。
    // 渠道 abort 已封闭旧写流；不再等待一个可能完全忽略 AbortSignal 的 Talker。
    // generation/active identity 会拦住它以后交付的任何 chunk，finally 仍可自行回收。
    active.resolveDone();
    await disposing;
    this.scheduleDelivery(session, active, result, true);
  }

  /** 渠道无法提供终态时，以最后成功 push 的文本做 interrupted 对账并释放 active。 */
  private settleActiveBestEffort(session: SessionState, active: ActiveUtterance): void {
    if (session.active === active) {
      session.active = undefined;
    }
    active.resolveDone();
    this.scheduleDelivery(
      session,
      active,
      {
        utteranceId: active.utteranceId,
        turnId: active.turnId,
        actualSpokenText: active.pushedText,
        wasInterrupted: true,
      },
      true,
    );
  }

  protected isCurrent(session: SessionState, active: ActiveUtterance): boolean {
    return (
      !this.stopped &&
      session.active === active &&
      session.generation === active.generation &&
      !active.turnScope.signal.aborted
    );
  }

  protected scheduleDelivery(
    session: SessionState,
    active: ActiveUtterance,
    result: SpeechDeliveryResult,
    wasInterrupted: boolean,
    quarantineReason?: string,
  ): void {
    /*
     * 对账绝不能在 session 协调队列内 await。常见桥接是 sink -> kernel ->
     * 同一 session 串行队列；若这里等待 sink，而 kernel 正等待 gate 回调，
     * 就会形成跨层死锁。delivery 只追踪到后台集合，dispose 时才统一等待。
     */
    const delivery = this.deliver(session, active, result, wasInterrupted, quarantineReason);
    this.trackDelivery(delivery, SpeechGateRuntime.contextOf(active));
  }

  /** stale/begin 失败 directive 的空对账，同样在 session 队列外追踪 sink。 */
  protected scheduleDirectiveInterruption(session: SessionState, request: TurnSpeechRequest): void {
    const delivery = this.deliverDirectiveInterruption(session, request);
    this.trackDelivery(delivery, { sessionId: request.sessionId, turnId: request.turnId });
  }

  private trackDelivery(delivery: Promise<void>, context: SpeechErrorContext): void {
    this.pendingDeliveries.add(delivery);
    void delivery
      .catch((error: unknown) => {
        this.reportError(error, context);
      })
      .finally(() => this.pendingDeliveries.delete(delivery));
  }

  private async deliverDirectiveInterruption(
    session: SessionState,
    request: TurnSpeechRequest,
  ): Promise<void> {
    const deliveryId = directiveDeliveryId(request);
    if (session.deliveredUtteranceIds.has(deliveryId)) {
      return;
    }
    session.deliveredUtteranceIds.add(deliveryId);
    await this.onBotSpoke({
      sessionId: request.sessionId,
      turnId: request.turnId,
      actualSpokenText: "",
      wasInterrupted: true,
      consumedSparkIds: [],
      speechKind: request.directive.kind === "ACK" ? "ack" : "utter",
      mindVersion: request.mindVersion,
      speechId: request.speechId,
    });
  }

  protected async deliver(
    session: SessionState,
    active: ActiveUtterance,
    result: SpeechDeliveryResult,
    wasInterrupted: boolean,
    quarantineReason?: string,
  ): Promise<void> {
    const deliveryIds = [
      active.utteranceId,
      result.utteranceId,
      ...(active.directiveRequest === undefined
        ? []
        : [directiveDeliveryId(active.directiveRequest)]),
    ];
    if (deliveryIds.some((id) => session.deliveredUtteranceIds.has(id))) {
      return;
    }
    for (const id of deliveryIds) {
      session.deliveredUtteranceIds.add(id);
    }
    // 截断对账：渠道回传的实际已播文本优先于服务端已推送缓冲，保证
    // BotSpokeEvent 与用户真正听到/看到的内容一致。
    const override = session.bargeInOverride;
    const actualSpokenText =
      override !== undefined &&
      (override.utteranceId === active.utteranceId || override.utteranceId === result.utteranceId)
        ? override.text
        : result.actualSpokenText;
    if (override !== undefined && override.utteranceId === active.utteranceId) {
      session.bargeInOverride = undefined;
    }
    await this.onBotSpoke({
      sessionId: active.sessionId,
      turnId: result.turnId,
      actualSpokenText,
      wasInterrupted,
      consumedSparkIds: active.consumedSparkIds,
      ...(quarantineReason === undefined
        ? {}
        : { visibility: "quarantined" as const, quarantineReason }),
      ...(active.directiveRequest === undefined
        ? {}
        : {
            speechKind:
              active.directiveRequest.directive.kind === "ACK"
                ? ("ack" as const)
                : ("utter" as const),
            mindVersion: active.directiveRequest.mindVersion,
            speechId: active.directiveRequest.speechId,
          }),
    });
  }

  protected selectSpark(
    session: SessionState,
    mindState: MindState,
    urgency?: SparkItem["urgency"],
  ): SparkItem | undefined {
    return selectPendingSpark(session, mindState, urgency);
  }

  protected selectIdleSpark(mindState: MindState, session: SessionState): SparkItem | undefined {
    return selectIdlePendingSpark(mindState, session);
  }
}
