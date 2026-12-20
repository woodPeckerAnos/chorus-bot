import type { DomainEvent } from "@chorus-bot/contracts";

import type { ConversationMessage } from "./interfaces.js";

/** 将事件流投影为逻辑轮次；同 turn 的多次 UTTER 聚合，纯 ACK 永远不进入历史前缀。 */
export function projectRecentTurns(
  events: readonly DomainEvent[],
  limit: number,
): readonly ConversationMessage[] {
  const normalizedLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  if (normalizedLimit === 0) return [];

  const completedTurns: { turnId: string; messages: ConversationMessage[] }[] = [];
  const byTurnId = new Map<string, { turnId: string; messages: ConversationMessage[] }>();
  const usersByTurn = new Map<string, ConversationMessage>();
  let pendingUser: ConversationMessage | undefined;

  for (const event of events) {
    if (event.type === "USER_SPOKE") {
      pendingUser = { role: "user", text: event.text };
      usersByTurn.set(event.turnId, pendingUser);
      continue;
    }
    if (event.type !== "BOT_SPOKE" || event.speechKind === "ack") continue;

    const turnId = event.turnId;
    const user = pendingUser ?? usersByTurn.get(turnId);
    let turn = byTurnId.get(turnId);
    if (turn === undefined) {
      turn = { turnId, messages: [] };
      if (user !== undefined) turn.messages.push(user);
      byTurnId.set(turnId, turn);
      completedTurns.push(turn);
    }
    const previousAssistant = turn.messages.findLast((message) => message.role === "assistant");
    if (event.actualSpokenText.trim().length > 0) {
      if (previousAssistant === undefined) {
        turn.messages.push({ role: "assistant", text: event.actualSpokenText });
      } else {
        // 保留实际增量边界，但不把同一逻辑 turn 拆成多个 assistant-only 历史项。
        turn.messages[turn.messages.lastIndexOf(previousAssistant)] = {
          ...previousAssistant,
          text: `${previousAssistant.text}\n${event.actualSpokenText}`,
        };
      }
    }
    // 与旧语义一致：UTTER（即使空文本）消费当前 pending user；ACK 在上面已被跳过。
    pendingUser = undefined;
  }

  // 空 UTTER 的旧轮次不进入文本历史；若同 turn 后续有实际增量，仍保留原始 user。
  const nonEmpty = completedTurns.filter((turn) =>
    turn.messages.some((message) => message.role === "assistant"),
  );
  const messages = nonEmpty.slice(-normalizedLimit).flatMap((turn) => turn.messages);
  if (pendingUser !== undefined) messages.push(pendingUser);
  return messages;
}
