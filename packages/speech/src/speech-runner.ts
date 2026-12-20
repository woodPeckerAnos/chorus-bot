import type { StanceFrame, TurnSpeechRequest } from "@chorus-bot/contracts";
import { DefaultSpeechGate } from "./speech-gate.js";

/**
 * 无策略的 directive 执行器：是否发言由内核 Gate 决定，这里只负责单飞、流式防护与投递。
 * 继承仅复用经过验证的 Spark/idle、barge-in 和 EffectScope 生命周期，不读取旧 HOLD 策略。
 */
export class DefaultSpeechRunner extends DefaultSpeechGate {
  public startDirective(request: TurnSpeechRequest): void {
    void this.enqueue(request.sessionId, async (session) => {
      try {
        if (!this.acceptMindState(session, request.mindState)) {
          // 内核已经为每条 directive 计入 speechInFlight；stale 也必须空对账。
          // 只调度后台 sink，绝不在 session 队列里 await sink -> kernel 的重入链。
          this.scheduleDirectiveInterruption(session, request);
          await request.scope.dispose("STALE_DIRECTIVE");
          return;
        }
        const stance: StanceFrame = {
          turnId: request.turnId,
          stateVersion: request.mindState.stateVersion,
          posture: "DIRECT",
          holdTimeoutMs: 0,
          interruptCurrentSpeech: false,
          inflightActions: [],
          missingCapabilities: [],
          forbidClaimingIncapacity: request.directive.kind === "ACK",
          forbidGuessingFacts: true,
          suggestedAngle:
            request.directive.kind === "ACK" ? request.directive.focusHint : request.directive.mode,
        };
        session.latestStance = stance;
        session.latestUserText = request.turnContext.userMessage;
        const consumedSparkIds =
          request.directive.kind === "UTTER" && request.directive.mode === "initial"
            ? request.mindState.pendingSparks
                .filter(
                  (spark) =>
                    spark.urgency === "OPPORTUNISTIC" &&
                    !session.consumedSparkIds.has(spark.sparkId),
                )
                .map((spark) => spark.sparkId)
            : [];
        await this.startResponse(session, {
          stance,
          mindState: request.mindState,
          userText: request.turnContext.userMessage,
          consumedSparkIds,
          abortReason: "DIRECTIVE_SERIALIZES_SPEECH",
          directiveRequest: request,
        });
      } catch (error: unknown) {
        this.reportError(error, { sessionId: request.sessionId, turnId: request.turnId });
        // begin/调度失败也必须释放内核的 speechInFlight；空文本不会进入长期记忆。
        this.scheduleDirectiveInterruption(session, request);
      }
    }).catch((error: unknown) => {
      this.reportError(error, { sessionId: request.sessionId, turnId: request.turnId });
    });
  }

  public cancelDirective(sessionId: string, turnId: string, reason: string): Promise<void> {
    return this.enqueue(sessionId, async (session) => {
      if (session.active?.turnId !== turnId) return;
      await this.cancelActive(session, reason);
    });
  }
}
