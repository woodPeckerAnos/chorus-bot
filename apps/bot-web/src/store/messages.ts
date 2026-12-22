import { artifactUrlsForEvent } from "../lib/artifacts";
import type { ChatMessage, DomainEvent, FailureNotice, MindState, TurnError } from "../types";

/**
 * 累积观察到的 Spark 产物地址：Spark 被消费后会从 pendingSparks 消失，这里留底，
 * 让消息气泡仍能按 consumedSparkIds 回查到产物。
 */
export function collectSparkArtifacts(
  mindState: MindState,
  into: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  let next: Record<string, string> | null = null;
  for (const spark of mindState.pendingSparks) {
    if (spark.artifactUrl === undefined) continue;
    if ((next ?? into)[spark.sparkId] === spark.artifactUrl) continue;
    next ??= { ...into };
    next[spark.sparkId] = spark.artifactUrl;
  }
  return next ?? into;
}

/** 把 BOT_SPOKE 消费掉的 Spark 产物挂到该 Turn 最后一条 Bot 气泡上。 */
export function attachArtifacts(
  messages: readonly ChatMessage[],
  turnId: string,
  artifactUrls: readonly string[],
): readonly ChatMessage[] {
  const index = messages.findLastIndex(
    (message) => message.role === "bot" && message.turnId === turnId,
  );
  const current = index === -1 ? undefined : messages[index];
  if (current === undefined || current.artifactUrls?.join("\n") === artifactUrls.join("\n")) {
    return messages;
  }
  const next = [...messages];
  next[index] = {
    ...current,
    artifactUrls,
    ...(artifactUrls[0] === undefined ? {} : { artifactUrl: artifactUrls[0] }),
  };
  return next;
}

/** 将后端落盘的 USER_SPOKE 回填到最新乐观用户气泡上（对齐 eventId、turnId 与预处理后的 inputEnvelope）。 */
export function reconcileAppendedUserSpoke(
  messages: readonly ChatMessage[],
  event: Extract<DomainEvent, { type: "USER_SPOKE" }>,
): readonly ChatMessage[] {
  const existingIdx = messages.findLastIndex(
    (msg) =>
      msg.role === "user" &&
      (msg.eventId === event.eventId ||
        (msg.turnId !== undefined && msg.turnId === event.turnId) ||
        msg.id.startsWith("pending:")),
  );
  if (existingIdx === -1) {
    return [
      ...messages,
      {
        id: `u:${event.turnId}:${event.seqId ?? messages.length}`,
        eventId: event.eventId,
        role: "user",
        text: event.text,
        streaming: false,
        at: Date.parse(event.timestamp),
        turnId: event.turnId,
        ...(event.visibility === undefined ? {} : { visibility: event.visibility }),
        ...(event.quarantineReason === undefined
          ? {}
          : { quarantineReason: event.quarantineReason }),
        ...(event.inputEnvelope === undefined ? {} : { inputEnvelope: event.inputEnvelope }),
      },
    ];
  }
  const current = messages[existingIdx];
  if (current === undefined) return messages;
  const next = [...messages];
  next[existingIdx] = {
    ...current,
    eventId: event.eventId,
    turnId: event.turnId,
    ...(event.visibility === undefined ? {} : { visibility: event.visibility }),
    ...(event.quarantineReason === undefined ? {} : { quarantineReason: event.quarantineReason }),
    ...(event.inputEnvelope === undefined ? {} : { inputEnvelope: event.inputEnvelope }),
  };
  return next;
}

/** 从 EventLog 历史重建已完成的消息列表（切换会话 / 刷新页面时用）。 */
export function messagesFromEvents(
  events: readonly DomainEvent[],
  sparkArtifactUrls: Readonly<Record<string, string>>,
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (const event of events) {
    if (event.type === "USER_SPOKE") {
      messages.push({
        id: `u:${event.turnId}:${event.seqId ?? messages.length}`,
        eventId: event.eventId,
        role: "user",
        text: event.text,
        streaming: false,
        at: Date.parse(event.timestamp),
        turnId: event.turnId,
        ...(event.visibility === undefined ? {} : { visibility: event.visibility }),
        ...(event.quarantineReason === undefined
          ? {}
          : { quarantineReason: event.quarantineReason }),
        ...(event.inputEnvelope === undefined ? {} : { inputEnvelope: event.inputEnvelope }),
      });
    } else if (event.type === "BOT_SPOKE") {
      const artifactUrls = artifactUrlsForEvent(event, sparkArtifactUrls);
      messages.push({
        id: `b:${event.turnId}:${event.seqId ?? messages.length}`,
        eventId: event.eventId,
        role: "bot",
        text: event.actualSpokenText,
        streaming: false,
        at: Date.parse(event.timestamp),
        turnId: event.turnId,
        wasInterrupted: event.wasInterrupted,
        ...(event.visibility === undefined ? {} : { visibility: event.visibility }),
        ...(event.quarantineReason === undefined
          ? {}
          : { quarantineReason: event.quarantineReason }),
        ...(artifactUrls.length === 0
          ? {}
          : {
              artifactUrls,
              ...(artifactUrls[0] === undefined ? {} : { artifactUrl: artifactUrls[0] }),
            }),
      });
    }
  }
  return messages;
}

/** 按 FailureNotice 的 quarantinedNodeIds / turnId 实时标记气泡隔离状态。 */
export function applyQuarantineToMessages(
  messages: readonly ChatMessage[],
  failure: FailureNotice,
): readonly ChatMessage[] {
  const nodeIds = new Set(failure.quarantinedNodeIds ?? []);
  if (nodeIds.size === 0 && failure.code !== "INPUT_BLOCKED" && failure.code !== "OUTPUT_BLOCKED") {
    return messages;
  }
  return messages.map((msg) => {
    const matchedById = msg.eventId !== undefined && nodeIds.has(msg.eventId);
    const matchedByTurn =
      msg.turnId === failure.turnId &&
      ((failure.code === "INPUT_BLOCKED" && msg.role === "user") ||
        (failure.code === "OUTPUT_BLOCKED" && msg.role === "bot"));
    if (!matchedById && !matchedByTurn) return msg;
    return { ...msg, visibility: "quarantined", quarantineReason: failure.code };
  });
}

/** 重连对齐：EventLog 重建的消息为准，尚未落库的乐观用户消息保留。 */
export function mergeMessages(
  fromEvents: readonly ChatMessage[],
  current: readonly ChatMessage[],
): ChatMessage[] {
  const optimistic = current.filter(
    (message) =>
      message.id.startsWith("pending:") &&
      !fromEvents.some((event) => event.role === "user" && event.text === message.text),
  );
  return [...fromEvents, ...optimistic];
}

/**
 * 收到 `utterance.begin` 或首帧 `thought.delta` 时立即挂载进行中的 Bot 占位气泡，
 * 消除推理阶段聊天区长时间空白；后续 `speech.chunk` 按相同 `utteranceId` 平滑复用该气泡。
 */
export function ensureStreamingBot(
  messages: readonly ChatMessage[],
  utteranceId: string,
  turnId: string,
): ChatMessage[] {
  if (messages.some((m) => m.utteranceId === utteranceId)) {
    return [...messages];
  }
  return [
    ...messages,
    {
      id: `live:${utteranceId}`,
      role: "bot",
      text: "",
      streaming: true,
      at: Date.now(),
      turnId,
      utteranceId,
    },
  ];
}

export function upsertStreamingBot(
  messages: readonly ChatMessage[],
  utteranceId: string,
  turnId: string,
  deltaText: string,
): ChatMessage[] {
  const index = messages.findIndex((m) => m.utteranceId === utteranceId);
  if (index === -1) {
    return [
      ...messages,
      {
        id: `live:${utteranceId}`,
        role: "bot",
        text: deltaText,
        streaming: true,
        at: Date.now(),
        turnId,
        utteranceId,
      },
    ];
  }
  const next = [...messages];
  const current = next[index];
  if (current === undefined) return next;
  next[index] = { ...current, text: current.text + deltaText };
  return next;
}

export function settleBot(
  messages: readonly ChatMessage[],
  utteranceId: string,
  turnId: string,
  actualSpokenText: string,
  wasInterrupted: boolean,
): ChatMessage[] {
  const index = messages.findIndex((m) => m.utteranceId === utteranceId);
  // 首字未出即被中断/静默取消的占位气泡直接移除，彻底消除 No speech delivered 墓碑。
  if (actualSpokenText.trim().length === 0 && wasInterrupted) {
    return index === -1 ? [...messages] : messages.filter((m) => m.utteranceId !== utteranceId);
  }
  if (index === -1) {
    if (actualSpokenText.trim().length === 0) return [...messages];
    return [
      ...messages,
      {
        id: `live:${utteranceId}`,
        role: "bot",
        text: actualSpokenText,
        streaming: false,
        at: Date.now(),
        turnId,
        utteranceId,
        wasInterrupted,
      },
    ];
  }
  const next = [...messages];
  const existing = next[index];
  if (existing === undefined) return next;
  next[index] = {
    ...existing,
    text: actualSpokenText,
    streaming: false,
    wasInterrupted,
  };
  return next;
}

/** 静默回收尚未出字的 Bot 占位气泡（`utterance.discard` 事件触发）。 */
export function discardBotPlaceholder(
  messages: readonly ChatMessage[],
  utteranceId: string,
): ChatMessage[] {
  return messages.filter((m) => !(m.utteranceId === utteranceId && m.text.trim().length === 0));
}
export interface SilentSettledNotice {
  readonly turnId: string;
  readonly reason: string;
  readonly at: number;
}

/**
 * 极端情况下若最新一轮对话以 `TURN_SETTLED (utterCount === 0)` 静默结算且无 Bot 气泡或错误提示，
 * 返回轻量系统状态条信息，避免聊天区没有任何反馈、让用户误以为卡死。
 * 注：被更新用户输入抢占（SUPERSEDED）属于正常打断，不提示静默结束。
 */
export function findSilentSettledNotice(
  events: readonly DomainEvent[],
  messages: readonly ChatMessage[],
  turnErrors: readonly TurnError[],
  failureNotices: readonly FailureNotice[],
): SilentSettledNotice | null {
  const lastMessage = messages.at(-1);
  if (
    lastMessage === undefined ||
    lastMessage.role !== "user" ||
    lastMessage.turnId === undefined
  ) {
    return null;
  }
  const turnId = lastMessage.turnId;
  const settled = events.findLast(
    (event): event is Extract<DomainEvent, { type: "TURN_SETTLED" }> =>
      event.type === "TURN_SETTLED" && event.turnId === turnId,
  );
  if (settled === undefined || settled.utterCount > 0 || settled.reason === "SUPERSEDED") {
    return null;
  }
  const hasBotForTurn = messages.some((msg) => msg.role === "bot" && msg.turnId === turnId);
  if (hasBotForTurn) return null;
  const hasErrorOrFailure =
    turnErrors.some((err) => err.turnId === turnId && err.stage !== "step0") ||
    failureNotices.some((notice) => notice.turnId === turnId);
  if (hasErrorOrFailure) return null;
  return {
    turnId,
    reason: settled.reason,
    at: Date.parse(settled.timestamp),
  };
}
