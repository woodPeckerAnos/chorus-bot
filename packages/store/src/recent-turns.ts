import type { DomainEvent } from "@chorus-bot/contracts";

import type { ConversationMessage } from "./interfaces.js";

interface MutableTurn {
  readonly turnId: string;
  readonly order: number;
  readonly messages: ConversationMessage[];
}

/** 按 turnId 配对并聚合 UTTER；迟到回执不得消费另一 turn 的 pending user。 */
export function projectRecentTurns(
  events: readonly DomainEvent[],
  limit: number,
): readonly ConversationMessage[] {
  const normalizedLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  if (normalizedLimit === 0) return [];

  const byTurnId = new Map<string, MutableTurn>();
  const usersByTurn = new Map<string, ConversationMessage>();
  const orderByTurn = new Map<string, number>();
  let nextOrder = 0;
  let pendingUser: { readonly turnId: string; readonly message: ConversationMessage } | undefined;

  for (const event of events) {
    if (event.type === "USER_SPOKE") {
      const message = { role: "user" as const, text: event.text };
      usersByTurn.set(event.turnId, message);
      if (!orderByTurn.has(event.turnId)) orderByTurn.set(event.turnId, nextOrder++);
      pendingUser = { turnId: event.turnId, message };
      continue;
    }
    if (event.type !== "BOT_SPOKE" || event.speechKind === "ack") continue;

    const turnId = event.turnId;
    if (!orderByTurn.has(turnId)) orderByTurn.set(turnId, nextOrder++);
    let turn = byTurnId.get(turnId);
    if (turn === undefined) {
      const order = orderByTurn.get(turnId);
      if (order === undefined) throw new Error(`Missing order for turn ${turnId}`);
      turn = {
        turnId,
        order,
        messages: [],
      };
      const user = usersByTurn.get(turnId);
      if (user !== undefined) turn.messages.push(user);
      byTurnId.set(turnId, turn);
    }
    const previousAssistant = turn.messages.findLast((message) => message.role === "assistant");
    if (event.actualSpokenText.trim().length > 0) {
      if (previousAssistant === undefined) {
        turn.messages.push({ role: "assistant", text: event.actualSpokenText });
      } else {
        turn.messages[turn.messages.lastIndexOf(previousAssistant)] = {
          ...previousAssistant,
          text: `${previousAssistant.text}\n${event.actualSpokenText}`,
        };
      }
    }
    if (pendingUser?.turnId === turnId) pendingUser = undefined;
  }

  const nonEmpty = [...byTurnId.values()]
    .filter((turn) => turn.messages.some((message) => message.role === "assistant"))
    .sort((left, right) => left.order - right.order);
  const messages = nonEmpty.slice(-normalizedLimit).flatMap((turn) => turn.messages);
  if (pendingUser !== undefined) messages.push(pendingUser.message);
  return messages;
}
