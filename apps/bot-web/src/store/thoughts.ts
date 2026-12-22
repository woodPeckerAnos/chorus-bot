import type { ChatMessage, DiscardedUtterance, ThoughtEntry } from "../types";
import { ensureStreamingBot, ensureStreamingBotForStep } from "./messages";

/** 前端思考状态的两个严格分离索引：正式 utteranceId 与 begin 前临时 stepId。 */
export interface ThoughtMaps {
  readonly thoughtsByUtterance: Readonly<Record<string, ThoughtEntry>>;
  readonly pendingThoughtsByStep: Readonly<Record<string, ThoughtEntry>>;
}

/** Executive attempt ID 尾部序号；缺失/旧格式按 0 处理，保证新 attempt 单调覆盖旧 attempt。 */
function attemptOrder(attemptId: string | undefined): number {
  const matched = /:attempt-(\d+)$/u.exec(attemptId ?? "");
  return matched?.[1] === undefined ? 0 : Number(matched[1]);
}

/** 清洗正式思考回放，空白/off 条目一律不进入前端状态。 */
export function sanitizeThoughtsByUtterance(
  raw: Readonly<Record<string, ThoughtEntry>> | undefined,
): Readonly<Record<string, ThoughtEntry>> {
  if (raw === undefined) return {};
  const cleaned: Record<string, ThoughtEntry> = {};
  for (const [utteranceId, entry] of Object.entries(raw)) {
    if (utteranceId.length === 0 || entry.text.trim().length === 0) continue;
    cleaned[utteranceId] = {
      text: entry.text,
      streaming: entry.streaming,
      utteranceId: entry.utteranceId ?? utteranceId,
      ...(entry.turnId === undefined ? {} : { turnId: entry.turnId }),
      ...(entry.stepId === undefined ? {} : { stepId: entry.stepId }),
      ...(entry.attemptId === undefined ? {} : { attemptId: entry.attemptId }),
    };
  }
  return cleaned;
}

/** 清洗 begin 前 pending 快照；键始终是 stepId，绝不回退到 turnId。 */
export function sanitizePendingThoughtsByStep(
  raw: Readonly<Record<string, ThoughtEntry>> | undefined,
): Readonly<Record<string, ThoughtEntry>> {
  if (raw === undefined) return {};
  const cleaned: Record<string, ThoughtEntry> = {};
  for (const [stepId, entry] of Object.entries(raw)) {
    if (stepId.length === 0 || entry.text.trim().length === 0) continue;
    cleaned[stepId] = {
      text: entry.text,
      streaming: true,
      ...(entry.turnId === undefined ? {} : { turnId: entry.turnId }),
      ...(entry.attemptId === undefined ? {} : { attemptId: entry.attemptId }),
      stepId,
    };
  }
  return cleaned;
}

/**
 * 将 pending step 思考原子绑定到正式 utteranceId。
 * 重连时服务端可能已有相同前缀，使用前缀去重避免 `A + A` 双份思考；其余情况按时间顺序拼接。
 */
export function bindStepThought(
  maps: ThoughtMaps,
  binding: { readonly utteranceId: string; readonly turnId: string; readonly stepId?: string },
): ThoughtMaps {
  const stepId = binding.stepId;
  if (stepId === undefined || !(stepId in maps.pendingThoughtsByStep)) return maps;
  const pending = maps.pendingThoughtsByStep[stepId];
  if (pending === undefined) return maps;
  const existing = maps.thoughtsByUtterance[binding.utteranceId];
  const existingText = existing?.text ?? "";
  const pendingAttempt = attemptOrder(pending.attemptId);
  const existingAttempt = attemptOrder(existing?.attemptId);
  const combinedText =
    existing !== undefined && pendingAttempt > existingAttempt
      ? pending.text
      : existing !== undefined && pendingAttempt < existingAttempt
        ? existingText
        : existingText.length === 0
          ? pending.text
          : existingText.startsWith(pending.text)
            ? existingText
            : pending.text.startsWith(existingText)
              ? pending.text
              : pending.text + existingText;
  const { [stepId]: _removed, ...restPending } = maps.pendingThoughtsByStep;
  const effectiveAttemptId =
    pendingAttempt >= existingAttempt
      ? (pending.attemptId ?? existing?.attemptId)
      : existing?.attemptId;
  return {
    thoughtsByUtterance: {
      ...maps.thoughtsByUtterance,
      [binding.utteranceId]: {
        text: combinedText,
        streaming: existing?.streaming ?? true,
        utteranceId: binding.utteranceId,
        turnId: binding.turnId,
        stepId,
        ...(effectiveAttemptId === undefined ? {} : { attemptId: effectiveAttemptId }),
      },
    },
    pendingThoughtsByStep: restPending,
  };
}

/**
 * 合并重连思考快照：远端 streaming=false 是终态，必须覆盖本地流式态；
 * 仅当两端都仍在流式且本地文本更完整时才保留本地。已完成/discard 且远端无记录者被清除。
 */
export function mergeThoughtsByUtterance(
  local: Readonly<Record<string, ThoughtEntry>>,
  remote: Readonly<Record<string, ThoughtEntry>> | undefined,
  completedUtteranceIds: ReadonlySet<string>,
  discardedUtteranceIds: ReadonlySet<string>,
): Readonly<Record<string, ThoughtEntry>> {
  const cleanedRemote = sanitizeThoughtsByUtterance(remote);
  const merged: Record<string, ThoughtEntry> = {};
  for (const [utteranceId, localEntry] of Object.entries(local)) {
    if (discardedUtteranceIds.has(utteranceId)) continue;
    if (
      remote !== undefined &&
      completedUtteranceIds.has(utteranceId) &&
      cleanedRemote[utteranceId] === undefined
    ) {
      continue;
    }
    merged[utteranceId] = localEntry;
  }
  for (const [utteranceId, remoteEntry] of Object.entries(cleanedRemote)) {
    if (discardedUtteranceIds.has(utteranceId)) continue;
    const localEntry = merged[utteranceId];
    const localAttempt = attemptOrder(localEntry?.attemptId);
    const remoteAttempt = attemptOrder(remoteEntry.attemptId);
    if (localEntry !== undefined && localAttempt > remoteAttempt) continue;
    if (remoteAttempt > localAttempt) {
      merged[utteranceId] = remoteEntry;
      continue;
    }
    // utterance 生命周期单调：本地已 finish/abort 后，迟到 snapshot 中的 streaming=true
    // 只是旧状态，绝不能把终态思考和正文回滚成永久 Thinking。
    if (localEntry !== undefined && !localEntry.streaming && remoteEntry.streaming) {
      continue;
    }
    if (
      localEntry?.streaming === true &&
      remoteEntry.streaming &&
      localEntry.text.length >= remoteEntry.text.length
    ) {
      continue;
    }
    merged[utteranceId] = remoteEntry;
  }
  return merged;
}

/** 合并 pending 快照；tombstone 优先，其余仍流式的条目保留更完整文本。 */
export function mergePendingThoughtsByStep(
  local: Readonly<Record<string, ThoughtEntry>>,
  remote: Readonly<Record<string, ThoughtEntry>> | undefined,
  discardedStepIds: ReadonlySet<string>,
): Readonly<Record<string, ThoughtEntry>> {
  const cleanedRemote = sanitizePendingThoughtsByStep(remote);
  const merged: Record<string, ThoughtEntry> = {};
  for (const [stepId, entry] of Object.entries(local)) {
    if (!discardedStepIds.has(stepId)) merged[stepId] = entry;
  }
  for (const [stepId, remoteEntry] of Object.entries(cleanedRemote)) {
    if (discardedStepIds.has(stepId)) continue;
    const localEntry = merged[stepId];
    const localAttempt = attemptOrder(localEntry?.attemptId);
    const remoteAttempt = attemptOrder(remoteEntry.attemptId);
    merged[stepId] =
      localEntry !== undefined &&
      (localAttempt > remoteAttempt ||
        (localAttempt === remoteAttempt && localEntry.text.length >= remoteEntry.text.length))
        ? localEntry
        : remoteEntry;
  }
  return merged;
}

/** 将远端仍活跃的思考记录物化为气泡，并消费对应 pending，覆盖漏收 begin 的重连场景。 */
export function materializeStreamingThoughts(
  initialMessages: readonly ChatMessage[],
  initialMaps: ThoughtMaps,
): { readonly messages: readonly ChatMessage[]; readonly maps: ThoughtMaps } {
  let messages = initialMessages;
  let maps = initialMaps;
  for (const entry of Object.values(maps.thoughtsByUtterance)) {
    if (!entry.streaming || entry.utteranceId === undefined || entry.turnId === undefined) continue;
    maps = bindStepThought(maps, {
      utteranceId: entry.utteranceId,
      turnId: entry.turnId,
      ...(entry.stepId === undefined ? {} : { stepId: entry.stepId }),
    });
    messages = ensureStreamingBot(messages, entry.utteranceId, entry.turnId, entry.stepId);
  }
  return { messages, maps };
}

/** 恢复仍未收到 begin 的 pending 占位（硬刷新发生在 begin 前也不丢思考）。 */
export function materializePendingThoughts(
  initialMessages: readonly ChatMessage[],
  pending: Readonly<Record<string, ThoughtEntry>>,
): readonly ChatMessage[] {
  let messages = initialMessages;
  for (const [stepId, entry] of Object.entries(pending)) {
    messages = ensureStreamingBotForStep(messages, stepId, entry.turnId ?? "");
  }
  return messages;
}

/** discard tombstone 同时清理消息与两个思考索引，避免漏收事件后永久残留。 */
export function applyDiscardTombstones(
  messages: readonly ChatMessage[],
  maps: ThoughtMaps,
  discarded: readonly DiscardedUtterance[],
): { readonly messages: readonly ChatMessage[]; readonly maps: ThoughtMaps } {
  if (discarded.length === 0) return { messages, maps };
  const utteranceIds = new Set(discarded.map((item) => item.utteranceId));
  // 只有 `step:*` 临时 tombstone 才能按 step 清理“尚未绑定”的占位；
  // 真实 utterance tombstone 仅删除自身，严禁误删同 step 的后续正常 utterance。
  const temporaryStepIds = new Set(
    discarded.flatMap((item) =>
      item.stepId !== undefined && item.utteranceId === `step:${item.stepId}` ? [item.stepId] : [],
    ),
  );
  const thoughtsByUtterance = Object.fromEntries(
    Object.entries(maps.thoughtsByUtterance).filter(
      ([utteranceId]) => !utteranceIds.has(utteranceId),
    ),
  );
  const pendingThoughtsByStep = Object.fromEntries(
    Object.entries(maps.pendingThoughtsByStep).filter(([stepId]) => !temporaryStepIds.has(stepId)),
  );
  return {
    messages: messages.filter((message) => {
      if (message.utteranceId !== undefined) {
        return !utteranceIds.has(message.utteranceId);
      }
      return !(message.stepId !== undefined && temporaryStepIds.has(message.stepId));
    }),
    maps: { thoughtsByUtterance, pendingThoughtsByStep },
  };
}

/**
 * 页面激活、REST resync 与 SSE snapshot 共用的完整思考对账流水线。
 * 顺序很关键：先合并/清理，再物化 active utterance 并消费 pending，最后恢复仍 pending 的占位。
 */
export function reconcileThoughtSnapshot(input: {
  readonly messages: readonly ChatMessage[];
  readonly local: ThoughtMaps;
  readonly remoteThoughts?: Readonly<Record<string, ThoughtEntry>>;
  readonly remotePending?: Readonly<Record<string, ThoughtEntry>>;
  readonly discarded: readonly DiscardedUtterance[];
  readonly completedUtteranceIds: ReadonlySet<string>;
}): { readonly messages: readonly ChatMessage[]; readonly maps: ThoughtMaps } {
  const discardedUtteranceIds = new Set(input.discarded.map((item) => item.utteranceId));
  const discardedStepIds = new Set(
    input.discarded.flatMap((item) =>
      item.stepId !== undefined && item.utteranceId === `step:${item.stepId}` ? [item.stepId] : [],
    ),
  );
  // 任意已绑定 utterance 的 step 都不得再从旧 REST snapshot 复活 pending；
  // 否则 terminal u1 不会消费它，随后同 step 的 u2 begin 会把旧思考错拼到第二条气泡。
  const excludedPendingStepIds = new Set(discardedStepIds);
  for (const message of input.messages) {
    if (message.utteranceId !== undefined && message.stepId !== undefined) {
      excludedPendingStepIds.add(message.stepId);
    }
  }
  for (const entry of [
    ...Object.values(input.local.thoughtsByUtterance),
    ...Object.values(input.remoteThoughts ?? {}),
  ]) {
    if (entry.utteranceId !== undefined && entry.stepId !== undefined) {
      excludedPendingStepIds.add(entry.stepId);
    }
  }
  let maps: ThoughtMaps = {
    thoughtsByUtterance: mergeThoughtsByUtterance(
      input.local.thoughtsByUtterance,
      input.remoteThoughts,
      input.completedUtteranceIds,
      discardedUtteranceIds,
    ),
    pendingThoughtsByStep: mergePendingThoughtsByStep(
      input.local.pendingThoughtsByStep,
      input.remotePending,
      excludedPendingStepIds,
    ),
  };
  const tombstoned = applyDiscardTombstones(input.messages, maps, input.discarded);
  maps = tombstoned.maps;
  const materialized = materializeStreamingThoughts(tombstoned.messages, maps);
  return {
    messages: materializePendingThoughts(
      materialized.messages,
      materialized.maps.pendingThoughtsByStep,
    ),
    maps: materialized.maps,
  };
}
