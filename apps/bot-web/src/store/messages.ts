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

/** 把 BOT_SPOKE 消费掉的 Spark 产物挂到对应气泡上（优先精确匹配 utteranceId，缺省再回退 turnId）。 */
export function attachArtifacts(
  messages: readonly ChatMessage[],
  turnId: string,
  artifactUrls: readonly string[],
  utteranceId?: string,
): readonly ChatMessage[] {
  const index =
    utteranceId !== undefined
      ? messages.findIndex(
          (message) => message.role === "bot" && message.utteranceId === utteranceId,
        )
      : messages.findLastIndex((message) => message.role === "bot" && message.turnId === turnId);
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
        // 若持久化事件携带 utteranceId，复用与流式态一致的稳定前缀 key，避免重连对齐时气泡重挂载闪烁。
        id:
          event.utteranceId !== undefined
            ? `live:${event.utteranceId}`
            : `b:${event.turnId}:${event.seqId ?? messages.length}`,
        eventId: event.eventId,
        role: "bot",
        text: event.actualSpokenText,
        streaming: false,
        at: Date.parse(event.timestamp),
        turnId: event.turnId,
        ...(event.utteranceId === undefined ? {} : { utteranceId: event.utteranceId }),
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

/** 重连对齐：EventLog 重建的消息为准，尚未落库的乐观用户消息与在途流式 Bot 气泡保留。 */
export function mergeMessages(
  fromEvents: readonly ChatMessage[],
  current: readonly ChatMessage[],
): ChatMessage[] {
  // 按 utteranceId 复用当前 React key 与 stepId：step:* 占位即使已落盘为 BOT_SPOKE，
  // 重连也不能改成 live:*，否则 ThoughtDisclosure 会重挂载并丢失展开态。
  const currentBotsByUtterance = new Map(
    current
      .filter((message) => message.role === "bot" && message.utteranceId !== undefined)
      .map((message) => [message.utteranceId, message] as const),
  );
  const committed = fromEvents.map((message) => {
    if (message.role !== "bot" || message.utteranceId === undefined) return message;
    const existing = currentBotsByUtterance.get(message.utteranceId);
    if (existing === undefined) return message;
    return {
      ...message,
      id: existing.id,
      ...(existing.stepId === undefined ? {} : { stepId: existing.stepId }),
    };
  });
  const optimistic = current.filter(
    (message) =>
      message.id.startsWith("pending:") &&
      !committed.some((event) => event.role === "user" && event.text === message.text),
  );
  // REST 响应可能早于本地 finish 到达：append-only 历史里尚未出现该 BOT_SPOKE 时，
  // 仍须保留本地已完成的非空正文，严禁被旧 streaming 快照回滚为空占位。
  const inFlightOrRecentlyFinishedBots = current.filter(
    (message) =>
      message.role === "bot" &&
      (message.streaming || message.text.trim().length > 0) &&
      (message.utteranceId === undefined ||
        !committed.some((event) => event.utteranceId === message.utteranceId)),
  );
  return [...committed, ...optimistic, ...inFlightOrRecentlyFinishedBots];
}

/**
 * 当思考流早于 `utterance.begin` 启动时，先按临时关联键 `stepId` 挂载流式 Bot 占位气泡。
 * 随后收到携带同一 `stepId` 的 `utterance.begin` 时由 `ensureStreamingBot` 原地绑定 `utteranceId`
 * 且保持 `message.id` 不变，确保切换过程零界面闪烁、不丢失折叠条展开状态。
 */
export function ensureStreamingBotForStep(
  messages: readonly ChatMessage[],
  stepId: string,
  turnId: string,
): ChatMessage[] {
  if (messages.some((m) => m.stepId === stepId)) {
    return [...messages];
  }
  return [
    ...messages,
    {
      id: `step:${stepId}`,
      role: "bot",
      text: "",
      streaming: true,
      at: Date.now(),
      turnId,
      stepId,
    },
  ];
}

/**
 * 收到 `utterance.begin` 或携带 `utteranceId` 的 `thought.delta` 时立即挂载或平滑绑定 Bot 占位气泡：
 * - 若该 `utteranceId` 已存在，原地补齐缺失的 `stepId`；
 * - 若存在匹配同一 `stepId` 且尚未绑定 `utteranceId` 的前置占位气泡，原地写入 `utteranceId`
 *   并严格保持原 `message.id` 不变，实现临时键 -> `utteranceId` 的无闪烁交接；
 * - 否则新建 `live:${utteranceId}` 流式气泡。
 */
export function ensureStreamingBot(
  messages: readonly ChatMessage[],
  utteranceId: string,
  turnId: string,
  stepId?: string,
): ChatMessage[] {
  const existingByUtterance = messages.findIndex((m) => m.utteranceId === utteranceId);
  if (existingByUtterance !== -1) {
    const existing = messages[existingByUtterance];
    if (existing !== undefined && stepId !== undefined && existing.stepId === undefined) {
      const next = [...messages];
      next[existingByUtterance] = { ...existing, stepId };
      return next;
    }
    return [...messages];
  }
  if (stepId !== undefined && stepId.length > 0) {
    const pendingStepIndex = messages.findIndex(
      (m) => m.role === "bot" && m.stepId === stepId && m.utteranceId === undefined,
    );
    if (pendingStepIndex !== -1) {
      const existing = messages[pendingStepIndex];
      if (existing === undefined) return [...messages];
      const next = [...messages];
      // 关键：原地保留 `id`（`step:${stepId}`），React 不会卸载重建节点，折叠条零闪烁。
      next[pendingStepIndex] = {
        ...existing,
        turnId: existing.turnId ?? turnId,
        utteranceId,
      };
      return next;
    }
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
      ...(stepId === undefined ? {} : { stepId }),
    },
  ];
}

export function upsertStreamingBot(
  messages: readonly ChatMessage[],
  utteranceId: string,
  turnId: string,
  deltaText: string,
  stepId?: string,
): ChatMessage[] {
  // speech.chunk 同样执行 step→utterance 幂等交接，覆盖断线漏收 utterance.begin 的时序。
  const boundMessages = ensureStreamingBot(messages, utteranceId, turnId, stepId);
  const index = boundMessages.findIndex((m) => m.utteranceId === utteranceId);
  if (index === -1) {
    return boundMessages;
  }
  const next = [...boundMessages];
  const current = next[index];
  if (current === undefined) return next;
  next[index] = { ...current, text: current.text + deltaText, streaming: true };
  return next;
}

export function settleBot(
  messages: readonly ChatMessage[],
  utteranceId: string,
  turnId: string,
  actualSpokenText: string,
  wasInterrupted: boolean,
  stepId?: string,
): ChatMessage[] {
  // finish/abort 也可能是 begin 后首个被前端观察到的事件，先按 stepId 绑定再结算，避免双气泡。
  const boundMessages =
    stepId === undefined ? messages : ensureStreamingBot(messages, utteranceId, turnId, stepId);
  const index = boundMessages.findIndex((m) => m.utteranceId === utteranceId);
  // 首字未出即被中断/静默取消的占位气泡直接移除，彻底消除 No speech delivered 墓碑。
  if (actualSpokenText.trim().length === 0 && wasInterrupted) {
    return index === -1
      ? [...boundMessages]
      : boundMessages.filter((m) => m.utteranceId !== utteranceId);
  }
  if (index === -1) {
    if (actualSpokenText.trim().length === 0) return [...boundMessages];
    return [
      ...boundMessages,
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
  const next = [...boundMessages];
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
  stepId?: string,
): ChatMessage[] {
  return messages.filter((m) => {
    const matchedUtterance = utteranceId.length > 0 && m.utteranceId === utteranceId;
    const matchedPendingStep =
      stepId !== undefined &&
      stepId.length > 0 &&
      m.stepId === stepId &&
      m.utteranceId === undefined;
    return !((matchedUtterance || matchedPendingStep) && m.text.trim().length === 0);
  });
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
