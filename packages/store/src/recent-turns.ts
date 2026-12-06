import type { DomainEvent } from "@chorus-bot/contracts";

import type { ConversationMessage } from "./interfaces.js";

/** 将严格升序的事件流投影成最近完整轮次和末尾未回答的用户消息。 */
export function projectRecentTurns(
  events: readonly DomainEvent[],
  limit: number,
): readonly ConversationMessage[] {
  const normalizedLimit = Number.isFinite(limit)
    ? Math.max(0, Math.floor(limit))
    : 0;
  if (normalizedLimit === 0) {
    return [];
  }

  const completedTurns: ConversationMessage[][] = [];
  let pendingUser: ConversationMessage | undefined;

  for (const event of events) {
    if (event.type === "USER_SPOKE") {
      // 同一个未回答段若出现多次用户输入，最新输入替代旧输入，避免把
      // 已过期的追问又拼回模型上下文。
      pendingUser = { role: "user", text: event.text };
      continue;
    }
    if (event.type !== "BOT_SPOKE") {
      continue;
    }

    if (event.actualSpokenText.trim().length > 0) {
      const turn: ConversationMessage[] = [];
      if (pendingUser !== undefined) {
        turn.push(pendingUser);
      }
      turn.push({ role: "assistant", text: event.actualSpokenText });
      completedTurns.push(turn);
    }

    // 无论机器人这次是否产生可展示文本，BOT_SPOKE 都结束当前轮次；
    // 不应让之后的回答错误地消费这一轮之前的 user 消息。
    pendingUser = undefined;
  }

  const messages = completedTurns.slice(-normalizedLimit).flat();
  if (pendingUser !== undefined) {
    messages.push(pendingUser);
  }
  return messages;
}
