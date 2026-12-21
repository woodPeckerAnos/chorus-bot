/**
 * 语音门控模块入口。
 *
 * 导出 `DefaultSpeechGate` 与门控契约，对外承接 stance、MindState 更新和打断事件。
 * 实现按继承层次拆分在 `./speech-gate/`：`base.ts` 管理状态与 EffectScope，
 * `runtime.ts` 管理 HOLD 调度、流式输出、取消与投递，`types.ts` 定义输入输出契约。
 */
import type { MindState } from "@chorus-bot/contracts";
import {
  MAX_BARGE_IN_TEXT_CHARS,
  hasNewVerifiedInformation,
  runWithSavedTrace,
} from "./speech-gate/base.js";
import { SpeechGateRuntime } from "./speech-gate/runtime.js";
import type { MindStateUpdatedInput, SpeechGate, StanceFrameInput } from "./speech-gate/types.js";

export type {
  BotSpokeDelivery,
  DefaultSpeechGateOptions,
  DeliverySink,
  MindStateUpdatedInput,
  OutputGuard,
  OutputGuardRequest,
  OutputGuardResult,
  RecentTurnsProvider,
  SpeechConversationTurn,
  SpeechErrorContext,
  SpeechErrorReporter,
  SpeechGate,
  SpeechScheduler,
  SpeechTurnFailure,
  SpeechTurnFailureReporter,
  SpeechUpdateTrigger,
  StanceFrameInput,
  Talker,
  TalkerRequest,
  TalkerStreamEvent,
} from "./speech-gate/types.js";

/**
 * SpeechGate 的单会话、单 utterance 状态机。
 *
 * 协调与写流分离：onXxx 只在一个短队列里更新快照、取消旧流、启动新流；
 * 模型迭代在队列外运行。因此 WORKER_DONE 到来时不必等旧模型自然结束，
 * 可以先 abort，再基于最新 MindState 重生成。每个 session 同一时刻最多一个
 * ActiveUtterance，新流 begin 之前会等待旧流 done，避免渠道写入交错。
 */
export class DefaultSpeechGate extends SpeechGateRuntime implements SpeechGate {
  public onStanceFrame(input: StanceFrameInput): Promise<void> {
    return this.enqueue(input.sessionId, async (session) => {
      if (!this.acceptMindState(session, input.mindState)) {
        return;
      }
      // stance 自己也带版本；即使 MindState 快照相同，也不能让旧 stance 覆盖
      // 新决策。同版本的新帧允许替换，以支持协调层修正 posture。
      if (
        session.latestStance !== undefined &&
        input.stance.stateVersion < session.latestStance.stateVersion
      ) {
        return;
      }
      session.latestStance = input.stance;
      session.latestUserText = input.userText;
      // 新 stance 到来即作废当前 turn：未到期 HOLD 定时器与活跃流同属一个 turn
      // 作用域，下面三条分支都会紧接着取消活跃 utterance 完成截断对账。
      this.disposeTurnScope(session, "STANCE_SUPERSEDES_TURN");

      /*
       * 两阶段确定性语义（docs/PREEMPT_SEMANTICS.md）：
       * 阶段 1（抢占熔断）：interruptCurrentSpeech 是独立于 posture 的信号。
       *   为 true 时立即中止当前活跃 Talker 流并触发渠道截断对账；未到期
       *   HOLD 定时器已随 turn 作用域销毁。会话空闲时 cancelActive 是安全 no-op。
       * 阶段 2（姿态派发）：严格按 posture 决定本轮如何开口。
       */
      if (input.stance.interruptCurrentSpeech) {
        await this.cancelActive(session, "INTERRUPT_CURRENT_SPEECH");
      }

      if (input.stance.posture === "HOLD") {
        // HOLD 只启动一次 timer。timer 回调重新进入同一 session 队列，不在
        // 回调里递归调用公开方法；WORKER_DONE 会先清掉它，保证只回答一次。
        await this.cancelActive(session, "HOLD_SUPERSEDES_UTTERANCE");
        this.scheduleHold(session, input.stance, input.userText, []);
        return;
      }

      await this.startResponse(session, {
        stance: input.stance,
        mindState: input.mindState,
        userText: input.userText,
        // 创作成品在“下一轮直接回答”里顺嘴带出。只有 DIRECT 消费
        // OPPORTUNISTIC；BRIDGE 暖场可能并未提到成品，不能提前从内核清除。
        consumedSparkIds:
          input.stance.posture === "DIRECT"
            ? input.mindState.pendingSparks
                .filter(
                  (spark) =>
                    spark.urgency === "OPPORTUNISTIC" &&
                    !session.consumedSparkIds.has(spark.sparkId),
                )
                .map((spark) => spark.sparkId)
            : [],
        abortReason: input.stance.interruptCurrentSpeech
          ? "INTERRUPT_CURRENT_SPEECH"
          : "STANCE_SUPERSEDES_UTTERANCE",
      });
    });
  }

  public onMindStateUpdated(input: MindStateUpdatedInput): Promise<void> {
    return this.enqueue(input.sessionId, async (session) => {
      const previousMindState = session.latestMindState;
      if (!this.acceptMindState(session, input.mindState)) {
        return;
      }
      const hasVerifiedCompletion =
        input.triggerReason === "WORKER_DONE" &&
        hasNewVerifiedInformation(previousMindState, input.mindState);

      const interruptSpark = this.selectSpark(session, input.mindState, "INTERRUPT");
      if (
        interruptSpark !== undefined &&
        (input.triggerReason === "SPARK_ADDED" ||
          input.triggerReason === "PROACTIVE" ||
          input.triggerReason === "WORKER_DONE")
      ) {
        // 自定义 projector 可能在 DONE 才产出高优告警。INTERRUPT 的优先级
        // 高于 HOLD 的普通完成释放：销毁当前 turn 作用域（timer + 旧流），
        // 立即按最新状态播报。
        this.disposeTurnScope(session, "INTERRUPT_SPARK");
        await this.startSparkResponse(session, input.mindState, interruptSpark, "INTERRUPT_SPARK");
        return;
      }

      const pendingHold = session.pendingHold;
      if (input.triggerReason === "WORKER_DONE" && pendingHold !== undefined) {
        // HOLD 到期前的完成事件是唯一出口：先记录实际等待，再销毁 turn 作用域
        // （定时器随之清除），随后强制 DIRECT。重复 DONE、timer 回调都无法再触发
        // 第二次或重复累计。
        this.recordHoldWait(pendingHold);
        const disposing = this.disposeTurnScope(session, "WORKER_DONE_RELEASES_HOLD");
        const stance = this.stanceForResponse(session, input.mindState, "DIRECT");
        if (stance !== undefined) {
          await runWithSavedTrace(pendingHold.trace, () =>
            this.startResponse(session, {
              stance,
              mindState: input.mindState,
              userText: pendingHold.userText,
              consumedSparkIds: pendingHold.consumedSparkIds,
              abortReason: "WORKER_DONE_VERSION_FENCE",
            }),
          );
        } else {
          // 没有可用 stance 就没有 utterance 需要作废：只回收 turn 作用域，
          // 不递增 generation，避免把后续正常轮次判成旧 generation。
          await disposing;
        }
        return;
      }

      if (input.triggerReason === "PROACTIVE") {
        const spark = this.selectSpark(session, input.mindState);
        if (spark !== undefined) {
          this.disposeTurnScope(session, "PROACTIVE_SPARK");
          await this.startSparkResponse(session, input.mindState, spark, "PROACTIVE_SPARK");
          return;
        }
      }

      /*
       * 版本栅栏的关键判断：
       * - WORKER_CLUE / 普通 SPARK_ADDED 只更新快照，不打断正在说话的流；
       * - WORKER_DONE 还必须带来新 verifiedFacts 或槽位变化。仅新增创作
       *   Spark 的 DONE 留给下一轮/idle，绝不能粗暴截断当前对话；
       * - 有 active 时仍要求 stateVersion 高于 base，避免同版本通知反复重生；
       * - 暖场 BRIDGE 已自然结束、active 为空时，事实型 DONE 仍要补发一次
       *   DIRECT 完整回答，否则最终事实会永远烂在 MindState 里。
       */
      const active = session.active;
      const shouldReplaceActive =
        active !== undefined &&
        input.mindState.stateVersion > active.baseStateVersion &&
        (hasVerifiedCompletion || input.triggerReason === "PROACTIVE");
      if (shouldReplaceActive && active !== undefined) {
        const stance = this.stanceForResponse(
          session,
          input.mindState,
          hasVerifiedCompletion ? "DIRECT" : active.stance.posture,
        );
        if (stance !== undefined) {
          await this.startResponse(session, {
            stance,
            mindState: input.mindState,
            userText: session.latestUserText ?? active.userText,
            consumedSparkIds: active.consumedSparkIds,
            abortReason: `${input.triggerReason}_VERSION_FENCE`,
          });
        }
        return;
      }

      if (
        hasVerifiedCompletion &&
        active === undefined &&
        (session.latestStance?.posture === "HOLD" || session.latestStance?.posture === "BRIDGE")
      ) {
        const stance = this.stanceForResponse(session, input.mindState, "DIRECT");
        if (stance !== undefined) {
          await this.startResponse(session, {
            stance,
            mindState: input.mindState,
            userText: session.latestUserText,
            consumedSparkIds: [],
            abortReason: "WORKER_DONE_AFTER_BRIDGE",
          });
        }
      }
    });
  }

  public onUserBargeIn(sessionId: string, actualSpokenText?: string): Promise<void> {
    return this.enqueue(sessionId, async (session) => {
      // 统一熔断入口：turn 作用域同步中止，HOLD 定时器与 Talker 流一起作废。
      this.disposeTurnScope(session, "USER_BARGE_IN");
      const active = session.active;
      session.bargeInOverride =
        actualSpokenText !== undefined && active !== undefined
          ? {
              utteranceId: active.utteranceId,
              text: Array.from(actualSpokenText).slice(0, MAX_BARGE_IN_TEXT_CHARS).join(""),
            }
          : undefined;
      // generation 在 cancelActive 内递增。旧流即使在 abort 后又产出一个
      // chunk，也会在 await 后的 token 检查处退出，不能再 push/finish。
      await this.cancelActive(session, "USER_BARGE_IN");
    });
  }

  public onIdleTick(sessionId: string, idleMs: number, mindState: MindState): Promise<void> {
    return this.enqueue(sessionId, async (session) => {
      if (!this.acceptMindState(session, mindState)) {
        return;
      }
      if (idleMs < this.gateway.idlePushThresholdMs || session.active !== undefined) {
        return;
      }
      const spark = this.selectIdleSpark(mindState, session);
      if (spark === undefined) {
        return;
      }
      this.disposeTurnScope(session, "IDLE_SPARK");
      await this.startSparkResponse(session, mindState, spark, "IDLE_SPARK");
    });
  }
}
