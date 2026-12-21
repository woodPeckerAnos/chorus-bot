import { classifyLlmFailure } from "@chorus-bot/llm";
import type { SparkItem, MindState } from "@chorus-bot/contracts";
import type {
  ActiveUtterance,
  SessionState,
  SpeechConversationTurn,
  SpeechTurnFailure,
  Talker,
  TalkerRequest,
  TalkerStreamEvent,
} from "./types.js";

/**
 * 统一将 Talker 输出归一化为分轨事件流（thought / speech）。
 * 若 Talker 仅实现旧版 streamReply，则全部片段按正文 speech 归类，保证向后兼容。
 */
export async function* iterateTalkerEvents(
  talker: Talker,
  request: TalkerRequest,
): AsyncIterable<TalkerStreamEvent> {
  if (talker.streamReplyEvents !== undefined) {
    yield* talker.streamReplyEvents(request);
    return;
  }
  for await (const chunk of talker.streamReply(request)) {
    yield { type: "speech", text: chunk };
  }
}

/**
 * 将流式生成期异常映射为结构化 SpeechTurnFailure，供上层决定：
 * - INPUT_BLOCKED / OUTPUT_BLOCKED：必须丢弃半截草稿并隔离毒丸，禁止进入正常 assistant 历史；
 * - UPSTREAM_TRANSIENT / TOOL_OR_SCHEMA_FAIL：上报友好可重试提示。
 */
export function buildSpeechTurnFailure(input: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly utteranceId: string;
  readonly error: unknown;
  readonly hadOutputDelta: boolean;
}): { readonly failure: SpeechTurnFailure; readonly isSafetyBlock: boolean } {
  const classified = classifyLlmFailure(input.error, { hadOutputDelta: input.hadOutputDelta });
  const isSafetyBlock = classified.code === "INPUT_BLOCKED" || classified.code === "OUTPUT_BLOCKED";
  return {
    isSafetyBlock,
    failure: {
      sessionId: input.sessionId,
      turnId: input.turnId,
      utteranceId: input.utteranceId,
      code: classified.code,
      retryable: classified.retryable,
      userHint: classified.userHint,
      partialDiscarded: isSafetyBlock && input.hadOutputDelta,
    },
  };
}

export function buildTalkerRequest(
  active: ActiveUtterance,
  recentTurns: readonly SpeechConversationTurn[],
): TalkerRequest {
  return {
    ...(active.directiveRequest !== undefined
      ? { userText: active.directiveRequest.turnContext.userMessage }
      : active.userText !== undefined
        ? { userText: active.userText }
        : {}),
    stance: active.stance,
    mindState: active.mindState,
    recentTurns,
    signal: active.turnScope.signal,
    ...(active.directiveRequest === undefined
      ? {}
      : {
          speechDirective: active.directiveRequest.directive,
          verifiedFacts: active.directiveRequest.verifiedFacts,
          turnContext: active.directiveRequest.turnContext,
          mindVersion: active.directiveRequest.mindVersion,
        }),
  };
}

export function selectPendingSpark(
  session: SessionState,
  mindState: MindState,
  urgency?: SparkItem["urgency"],
): SparkItem | undefined {
  return mindState.pendingSparks.find(
    (spark) =>
      !session.consumedSparkIds.has(spark.sparkId) &&
      (urgency === undefined || spark.urgency === urgency),
  );
}

export function selectIdlePendingSpark(
  mindState: MindState,
  session: SessionState,
): SparkItem | undefined {
  const eligible = mindState.pendingSparks.filter(
    (spark) =>
      !session.consumedSparkIds.has(spark.sparkId) &&
      (spark.urgency === "OPPORTUNISTIC" || spark.urgency === "IDLE_PUSH"),
  );
  return eligible.find((spark) => spark.urgency === "IDLE_PUSH") ?? eligible[0];
}
