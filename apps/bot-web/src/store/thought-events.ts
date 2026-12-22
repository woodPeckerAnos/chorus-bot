import type { ServerEvent } from "../types";
import {
  discardBotPlaceholder,
  ensureStreamingBot,
  ensureStreamingBotForStep,
  settleBot,
  upsertStreamingBot,
} from "./messages";
import type { State } from "./reducer";
import { bindStepThought } from "./thoughts";

/**
 * 实时 utterance/thought SSE 归约（与 reducer 主状态隔离，便于独立验证气泡交接不变量）。
 * 返回 null 表示事件不属于本模块，由主 reducer 继续处理。
 */
export function reduceThoughtServerEvent(state: State, event: ServerEvent): State | null {
  switch (event.type) {
    case "speech.chunk": {
      const bound = bindStepThought(state, {
        utteranceId: event.utteranceId,
        turnId: event.turnId,
        ...(event.stepId === undefined ? {} : { stepId: event.stepId }),
      });
      return {
        ...state,
        messages: upsertStreamingBot(
          state.messages,
          event.utteranceId,
          event.turnId,
          event.deltaText,
          event.stepId,
        ),
        thoughtsByUtterance: bound.thoughtsByUtterance,
        pendingThoughtsByStep: bound.pendingThoughtsByStep,
      };
    }
    case "utterance.discard": {
      // 只清理目标气泡与临时 step，绝不误删同 turnId 下其他已完成气泡。
      const targetMessage = state.messages.find(
        (message) =>
          (event.utteranceId.length > 0 && message.utteranceId === event.utteranceId) ||
          (event.stepId !== undefined && message.stepId === event.stepId),
      );
      const stepKeyToClean = event.stepId ?? targetMessage?.stepId;
      let nextThoughtsByUtterance = state.thoughtsByUtterance;
      if (event.utteranceId.length > 0 && event.utteranceId in state.thoughtsByUtterance) {
        const { [event.utteranceId]: _removed, ...rest } = state.thoughtsByUtterance;
        nextThoughtsByUtterance = rest;
      }
      let nextPendingThoughts = state.pendingThoughtsByStep;
      if (stepKeyToClean !== undefined && stepKeyToClean in state.pendingThoughtsByStep) {
        const { [stepKeyToClean]: _removedStep, ...restPending } = state.pendingThoughtsByStep;
        nextPendingThoughts = restPending;
      }
      return {
        ...state,
        messages: discardBotPlaceholder(state.messages, event.utteranceId, stepKeyToClean),
        thoughtsByUtterance: nextThoughtsByUtterance,
        pendingThoughtsByStep: nextPendingThoughts,
      };
    }
    case "thought.delta": {
      const explicitUtteranceId =
        event.utteranceId !== undefined && event.utteranceId.length > 0
          ? event.utteranceId
          : undefined;
      const boundUtteranceId =
        explicitUtteranceId ??
        (event.stepId !== undefined && event.stepId.length > 0
          ? state.messages.find(
              (message) =>
                message.role === "bot" &&
                message.stepId === event.stepId &&
                message.utteranceId !== undefined,
            )?.utteranceId
          : undefined);

      const previousAttemptId =
        boundUtteranceId !== undefined
          ? state.thoughtsByUtterance[boundUtteranceId]?.attemptId
          : event.stepId === undefined
            ? undefined
            : state.pendingThoughtsByStep[event.stepId]?.attemptId;
      const shouldResetAttempt =
        event.reset === true ||
        (event.attemptId !== undefined &&
          previousAttemptId !== undefined &&
          previousAttemptId !== event.attemptId);

      if (boundUtteranceId !== undefined) {
        let baseState = state;
        if (shouldResetAttempt) {
          const { [boundUtteranceId]: _oldAttempt, ...restThoughts } = state.thoughtsByUtterance;
          let restPending = state.pendingThoughtsByStep;
          if (event.stepId !== undefined && event.stepId in restPending) {
            const { [event.stepId]: _oldPending, ...remaining } = restPending;
            restPending = remaining;
          }
          baseState = {
            ...state,
            thoughtsByUtterance: restThoughts,
            pendingThoughtsByStep: restPending,
          };
        }
        const bound = bindStepThought(baseState, {
          utteranceId: boundUtteranceId,
          turnId: event.turnId,
          ...(event.stepId === undefined ? {} : { stepId: event.stepId }),
        });
        const previous = bound.thoughtsByUtterance[boundUtteranceId];
        const nextText = (previous?.text ?? "") + event.deltaText;
        const effectiveAttemptId = event.attemptId ?? previous?.attemptId;
        const nextMessages = ensureStreamingBot(
          state.messages,
          boundUtteranceId,
          event.turnId,
          event.stepId,
        );
        if (nextText.length === 0) {
          return {
            ...state,
            messages: nextMessages,
            thoughtsByUtterance: bound.thoughtsByUtterance,
            pendingThoughtsByStep: bound.pendingThoughtsByStep,
          };
        }
        return {
          ...state,
          messages: nextMessages,
          thoughtsByUtterance: {
            ...bound.thoughtsByUtterance,
            [boundUtteranceId]: {
              text: nextText,
              streaming: true,
              utteranceId: boundUtteranceId,
              turnId: event.turnId,
              ...(event.stepId === undefined ? {} : { stepId: event.stepId }),
              ...(effectiveAttemptId === undefined ? {} : { attemptId: effectiveAttemptId }),
            },
          },
          pendingThoughtsByStep: bound.pendingThoughtsByStep,
        };
      }

      if (event.stepId !== undefined && event.stepId.length > 0) {
        let basePending = state.pendingThoughtsByStep;
        if (shouldResetAttempt && event.stepId in basePending) {
          const { [event.stepId]: _oldAttempt, ...restPending } = basePending;
          basePending = restPending;
        }
        if (event.deltaText.length === 0 && shouldResetAttempt) {
          return { ...state, pendingThoughtsByStep: basePending };
        }
        if (event.deltaText.length === 0 && !(event.stepId in state.pendingThoughtsByStep)) {
          return state;
        }
        const previous = basePending[event.stepId];
        return {
          ...state,
          messages: ensureStreamingBotForStep(state.messages, event.stepId, event.turnId),
          pendingThoughtsByStep: {
            ...basePending,
            [event.stepId]: {
              text: (previous?.text ?? "") + event.deltaText,
              streaming: true,
              turnId: event.turnId,
              stepId: event.stepId,
              ...(event.attemptId === undefined ? {} : { attemptId: event.attemptId }),
            },
          },
        };
      }
      // 无 utteranceId 且无 stepId 的异常增量直接忽略，绝不回退污染 turnId。
      return state;
    }
    case "utterance.finish":
    case "utterance.abort":
    case "utterance.end": {
      const utteranceId = event.result.utteranceId;
      const targetMessage = state.messages.find((message) => message.utteranceId === utteranceId);
      const stepId = event.result.stepId ?? targetMessage?.stepId;
      const bound = bindStepThought(state, {
        utteranceId,
        turnId: event.result.turnId,
        ...(stepId === undefined ? {} : { stepId }),
      });
      const existingThought = bound.thoughtsByUtterance[utteranceId];
      let nextThoughts = bound.thoughtsByUtterance;
      const discardedEmpty =
        event.result.actualSpokenText.trim().length === 0 && event.result.wasInterrupted;
      if (existingThought !== undefined) {
        if (existingThought.text.trim().length === 0 || discardedEmpty) {
          const { [utteranceId]: _removed, ...rest } = bound.thoughtsByUtterance;
          nextThoughts = rest;
        } else {
          nextThoughts = {
            ...bound.thoughtsByUtterance,
            [utteranceId]: { ...existingThought, streaming: false },
          };
        }
      }
      return {
        ...state,
        messages: settleBot(
          state.messages,
          utteranceId,
          event.result.turnId,
          event.result.actualSpokenText,
          event.result.wasInterrupted,
          stepId,
        ),
        thoughtsByUtterance: nextThoughts,
        pendingThoughtsByStep: bound.pendingThoughtsByStep,
      };
    }
    case "utterance.begin": {
      const bound = bindStepThought(state, {
        utteranceId: event.utteranceId,
        turnId: event.turnId,
        ...(event.stepId === undefined ? {} : { stepId: event.stepId }),
      });
      return {
        ...state,
        messages: ensureStreamingBot(state.messages, event.utteranceId, event.turnId, event.stepId),
        thoughtsByUtterance: bound.thoughtsByUtterance,
        pendingThoughtsByStep: bound.pendingThoughtsByStep,
      };
    }
    default:
      return null;
  }
}
