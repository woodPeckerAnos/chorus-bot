import { createHash } from "node:crypto";
import type { BenchmarkCategory, MessageKind } from "../schema.js";
import type { QqConversation, QqConversationTurn } from "../qq-logs.js";
import { replayDelay } from "../timeline.js";
import { hasObviousSensitiveContent, maskQqText } from "./anonymize.js";
import {
  MAX_MESSAGES,
  MAX_TARGET_MESSAGES,
  MIN_TARGET_MESSAGES,
  WORKER_BUDGET_MS,
} from "./constants.js";
import {
  actionableQqText,
  classifyIntentCues,
  contentShape,
  creativeIntent,
  generalIntent,
  isLowSignal,
  isPrivateConversation,
  preemptIntent,
  realtimeIntent,
  realtimeWorkerProfile,
  recallIntent,
} from "./signals.js";

export interface CandidateTurn {
  readonly raw: QqConversationTurn;
  readonly text: string;
  readonly actionText: string;
  readonly kind: MessageKind;
  readonly standaloneNonText: boolean;
  readonly lowSignal: boolean;
}

export interface SliceCandidate {
  readonly key: string;
  readonly conversationKey: string;
  readonly targetSpeaker: string;
  readonly turns: readonly CandidateTurn[];
  readonly targetCount: number;
  readonly scores: Readonly<Record<BenchmarkCategory, number>>;
  readonly validRecallOrders: ReadonlySet<number>;
  readonly tailIdleMs?: number;
  readonly privateConversation: boolean;
  /** 按 30s→20s 压缩后的纯时间轴回放时长；用于优先选择紧凑窗口。 */
  readonly estimatedReplayMs: number;
  /** 工具请求之后、受控 Worker 仍在途时就出现改口/取消线索的次数。 */
  readonly inflightPreemptCount: number;
  /** 带创作/实时检索线索的目标回合数：intent 的“隐式真需求”子层。 */
  readonly toolCueCount: number;
  /** 只有领域词、没有请求线索的目标回合数：intent 的“吐槽假阳性”子层。 */
  readonly topicOnlyCount: number;
}

export interface SliceStats {
  readonly conversations: number;
  readonly privateConversationsFiltered: number;
  readonly candidates: number;
  readonly sensitiveCandidatesFiltered: number;
  readonly oversizedWindowsFiltered: number;
  readonly truncatedMessages: number;
}

export interface SliceOptions {
  readonly includePrivate?: boolean;
}

export interface SliceResult {
  readonly candidates: readonly SliceCandidate[];
  readonly stats: SliceStats;
}

export function sliceQqConversations(
  conversations: readonly QqConversation[],
  options: SliceOptions = {},
): SliceResult {
  const candidates: SliceCandidate[] = [];
  const candidateKeys = new Set<string>();
  let privateConversationsFiltered = 0;
  let sensitiveCandidatesFiltered = 0;
  let oversizedWindowsFiltered = 0;
  let truncatedMessages = 0;
  for (const conversation of conversations) {
    const privateConversation = isPrivateConversation(conversation.key);
    if (privateConversation && options.includePrivate !== true) {
      privateConversationsFiltered += 1;
      continue;
    }
    // 被引用作者可能从未在本窗口发言，但名字会随引用头出现；一并加入掩码名单。
    const knownSpeakers = [
      ...new Set([
        ...conversation.turns.map((turn) => turn.speaker),
        ...conversation.turns.flatMap((turn) =>
          [...turn.text.matchAll(/\[引用(?:消息| ([^\]\r\n]+))?\]/gu)]
            .map((match) => match[1])
            .filter((name): name is string => name !== undefined),
        ),
      ]),
    ];
    const masked = conversation.turns.map((raw) => {
      const result = maskQqText(raw.text, knownSpeakers);
      if (result.truncated) truncatedMessages += 1;
      const shape = contentShape(result.text, raw.role);
      const actionText = actionableQqText(result.text);
      return {
        raw,
        text: result.text,
        actionText,
        kind: shape.kind,
        standaloneNonText: shape.standaloneNonText,
        lowSignal: isLowSignal(actionText, shape.standaloneNonText),
      } satisfies CandidateTurn;
    });
    const speakers = [
      ...new Set(
        conversation.turns.filter((turn) => turn.role === "user").map((turn) => turn.speaker),
      ),
    ].sort((left, right) => left.localeCompare(right));
    for (const speaker of speakers) {
      const targetIndices = masked
        .map((turn, index) =>
          turn.raw.role === "user" && turn.raw.speaker === speaker ? index : -1,
        )
        .filter((index) => index >= 0);
      if (targetIndices.length < MIN_TARGET_MESSAGES) continue;
      for (let start = 0; start <= targetIndices.length - MIN_TARGET_MESSAGES; start += 1) {
        const counts = new Set([
          5,
          8,
          12,
          15,
          Math.min(MAX_TARGET_MESSAGES, targetIndices.length - start),
        ]);
        for (const targetCount of [...counts].sort((left, right) => left - right)) {
          if (
            targetCount < MIN_TARGET_MESSAGES ||
            targetCount > MAX_TARGET_MESSAGES ||
            start + targetCount > targetIndices.length
          )
            continue;
          const first = targetIndices[start];
          const lastTarget = targetIndices[start + targetCount - 1];
          if (first === undefined || lastTarget === undefined) continue;
          let end = lastTarget;
          for (
            let index = lastTarget + 1;
            index < masked.length && end < lastTarget + 2;
            index += 1
          ) {
            if (masked[index]?.raw.role === "user" && masked[index]?.raw.speaker === speaker) break;
            end = index;
          }
          let turns = masked.slice(first, end + 1);
          if (turns.length > MAX_MESSAGES) {
            turns = masked.slice(first, lastTarget + 1);
            if (turns.length > MAX_MESSAGES) {
              oversizedWindowsFiltered += 1;
              continue;
            }
          }
          if (turns.some((turn) => hasObviousSensitiveContent(turn.raw.text))) {
            sensitiveCandidatesFiltered += 1;
            continue;
          }
          const key = createHash("sha256")
            .update(
              JSON.stringify({
                conversation: conversation.key,
                speaker,
                first: turns[0]?.raw.source,
                last: turns.at(-1)?.raw.source,
                targetCount,
              }),
            )
            .digest("hex");
          if (candidateKeys.has(key)) continue;
          candidateKeys.add(key);
          const next = masked[end + 1];
          const last = turns.at(-1);
          const tailGap =
            next !== undefined && last !== undefined ? Math.max(0, next.raw.ts - last.raw.ts) : 0;
          candidates.push(
            makeCandidate({
              key,
              conversationKey: conversation.key,
              targetSpeaker: speaker,
              turns,
              targetCount,
              tailIdleMs: tailGap,
              privateConversation,
            }),
          );
        }
      }
    }
  }
  return {
    candidates,
    stats: {
      conversations: conversations.length,
      privateConversationsFiltered,
      candidates: candidates.length,
      sensitiveCandidatesFiltered,
      oversizedWindowsFiltered,
      truncatedMessages,
    },
  };
}

function makeCandidate(input: {
  readonly key: string;
  readonly conversationKey: string;
  readonly targetSpeaker: string;
  readonly turns: readonly CandidateTurn[];
  readonly targetCount: number;
  readonly tailIdleMs: number;
  readonly privateConversation: boolean;
}): SliceCandidate {
  const targets = input.turns.filter(
    (turn) => turn.raw.role === "user" && turn.raw.speaker === input.targetSpeaker,
  );
  const gaps = targets
    .slice(1)
    .map((turn, index) => Math.max(0, turn.raw.ts - (targets[index]?.raw.ts ?? turn.raw.ts)));
  const close10 = gaps.filter((gap) => gap <= 10_000).length;
  const close30 = gaps.filter((gap) => gap <= 30_000).length;
  let adjacent = 0;
  for (let index = 1; index < input.turns.length; index += 1) {
    if (
      isTarget(input.turns[index], input.targetSpeaker) &&
      isTarget(input.turns[index - 1], input.targetSpeaker)
    )
      adjacent += 1;
  }
  const denominator = Math.max(1, gaps.length);
  const intentCount = targets.filter((turn) => generalIntent(turn.actionText)).length;
  const toolCount = targets.filter(
    (turn) => creativeIntent(turn.actionText) || realtimeIntent(turn.actionText),
  ).length;
  const preemptCount = targets.filter((turn) => preemptIntent(turn.actionText)).length;
  const lastPreempt =
    targets.at(-1) !== undefined && preemptIntent(targets.at(-1)?.actionText ?? "");
  const validRecallOrders = new Set<number>();
  for (let index = 0; index < input.turns.length; index += 1) {
    const turn = input.turns[index];
    if (
      turn === undefined ||
      !isTarget(turn, input.targetSpeaker) ||
      !recallIntent(turn.actionText)
    )
      continue;
    const earlier = input.turns.slice(0, index);
    const hasUserContext = earlier.some(
      (candidate) => isTarget(candidate, input.targetSpeaker) && !candidate.lowSignal,
    );
    const hasBotContext = earlier.some(
      (candidate) => candidate.raw.role === "assistant" && candidate.text.length > 0,
    );
    if (hasUserContext && hasBotContext) validRecallOrders.add(turn.raw.source.order);
  }
  const otherCount = input.turns.filter(
    (turn) => turn.raw.role === "user" && turn.raw.speaker !== input.targetSpeaker,
  ).length;
  const lowSignalCount = targets.filter((turn) => turn.lowSignal).length;
  const nonTextCount = targets.filter((turn) => turn.standaloneNonText).length;
  const estimatedReplayMs = estimateReplayMs(input.turns, input.tailIdleMs);
  const inflightPreemptCount = countInflightPreempts(targets);
  const cues = targets.map((turn) => classifyIntentCues(turn.actionText));
  const toolCueCount = cues.filter((cue) => cue.creative || cue.realtime).length;
  const topicOnlyCount = cues.filter((cue) => cue.topicOnly).length;
  const long60 = gaps.filter((gap) => gap >= 60_000).length + (input.tailIdleMs >= 60_000 ? 1 : 0);
  const long300 =
    gaps.filter((gap) => gap >= 300_000).length + (input.tailIdleMs >= 300_000 ? 1 : 0);
  return {
    key: input.key,
    conversationKey: input.conversationKey,
    targetSpeaker: input.targetSpeaker,
    turns: input.turns,
    targetCount: input.targetCount,
    validRecallOrders,
    ...(input.tailIdleMs >= 60_000 ? { tailIdleMs: input.tailIdleMs } : {}),
    privateConversation: input.privateConversation,
    estimatedReplayMs,
    inflightPreemptCount,
    toolCueCount,
    topicOnlyCount,
    scores: {
      burst:
        (0.55 * close10) / denominator +
        (0.25 * close30) / denominator +
        (0.2 * adjacent) / denominator,
      intent: Math.min(1, intentCount / 3) * 0.7 + Math.min(1, toolCount / 2) * 0.3,
      preempt:
        Math.min(1, preemptCount / 2) * 0.5 +
        (lastPreempt ? 0.2 : 0) +
        Math.min(1, inflightPreemptCount) * 0.3,
      memory:
        Math.min(1, validRecallOrders.size / 2) * 0.8 + (validRecallOrders.size > 0 ? 0.2 : 0),
      idle: Math.min(1, long60 / 2) * 0.55 + Math.min(1, long300 / 2) * 0.45,
      noise:
        Math.min(1, (lowSignalCount + nonTextCount) / 3) * 0.75 +
        Math.min(1, otherCount / 4) * 0.25,
    },
  };
}

function estimateReplayMs(turns: readonly CandidateTurn[], tailIdleMs: number): number {
  let total = 0;
  for (let index = 1; index < turns.length; index += 1) {
    const previous = turns[index - 1];
    const current = turns[index];
    if (previous === undefined || current === undefined) continue;
    total += replayDelay(Math.max(0, current.raw.ts - previous.raw.ts));
  }
  return total + replayDelay(tailIdleMs);
}

export function sourceTurnKey(turn: CandidateTurn): string {
  return `${turn.raw.source.sourceName}\0${turn.raw.source.fileName}\0${turn.raw.source.line}`;
}

/** 只有当回放后的间隔短于受控 Worker 时长时，改口才真的能取消一个在途动作。 */
function countInflightPreempts(targets: readonly CandidateTurn[]): number {
  let count = 0;
  for (let index = 0; index < targets.length; index += 1) {
    const request = targets[index];
    if (request === undefined) continue;
    const creative = creativeIntent(request.actionText);
    const realtime = !creative && realtimeIntent(request.actionText);
    if (!creative && !realtime) continue;
    const budget = WORKER_BUDGET_MS[creative ? "LONG" : realtimeWorkerProfile(request.actionText)];
    for (let next = index + 1; next < targets.length; next += 1) {
      const followUp = targets[next];
      if (followUp === undefined || !preemptIntent(followUp.actionText)) continue;
      if (replayDelay(Math.max(0, followUp.raw.ts - request.raw.ts)) < budget) count += 1;
      break;
    }
  }
  return count;
}

export function isTarget(turn: CandidateTurn | undefined, speaker: string): boolean {
  return turn?.raw.role === "user" && turn.raw.speaker === speaker;
}

export function eligible(candidate: SliceCandidate, category: BenchmarkCategory): boolean {
  const targets = candidate.turns.filter((turn) => isTarget(turn, candidate.targetSpeaker));
  const gaps = targets
    .slice(1)
    .map((turn, index) => Math.max(0, turn.raw.ts - (targets[index]?.raw.ts ?? turn.raw.ts)));
  switch (category) {
    case "burst":
      return gaps.filter((gap) => gap <= 10_000).length >= 2;
    case "intent":
      return targets.some((turn) => generalIntent(turn.actionText));
    case "preempt":
      return targets.some((turn) => preemptIntent(turn.actionText));
    case "memory":
      return candidate.validRecallOrders.size > 0;
    case "idle":
      return gaps.some((gap) => gap >= 60_000) || (candidate.tailIdleMs ?? 0) >= 60_000;
    case "noise": {
      const noise = targets.filter((turn) => turn.lowSignal || turn.standaloneNonText).length;
      const other = candidate.turns.filter(
        (turn) => turn.raw.role === "user" && turn.raw.speaker !== candidate.targetSpeaker,
      ).length;
      return noise >= 2 || (noise >= 1 && other >= 2);
    }
  }
}
