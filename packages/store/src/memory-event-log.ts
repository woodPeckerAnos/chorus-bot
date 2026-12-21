import type { DomainEvent } from "@chorus-bot/contracts";

import { parseDomainEvent } from "./domain-event-codec.js";
import type { ConversationMessage, EventLogStore, QuarantineTurnParams } from "./interfaces.js";
import { projectRecentTurns } from "./recent-turns.js";

/** 进程内追加式事件日志；seqId 在所有 session 之间全局递增。 */
export class MemoryEventLog implements EventLogStore {
  readonly #events: DomainEvent[] = [];
  #nextSeqId = 1;

  public async append(event: DomainEvent): Promise<number> {
    if (!Number.isSafeInteger(this.#nextSeqId)) {
      throw new RangeError("Event sequence exhausted the safe integer range");
    }

    const seqId = this.#nextSeqId;
    const validated = parseDomainEvent(event);
    // 展开时最后写 seqId，确保调用方即使带来旧 seqId，也不能伪造日志顺序。
    const sequenced = { ...validated, seqId } as DomainEvent;
    this.#events.push(sequenced);
    this.#nextSeqId += 1;
    return seqId;
  }

  public async listRecentTurns(
    sessionId: string,
    limit: number,
  ): Promise<readonly ConversationMessage[]> {
    return projectRecentTurns(await this.replay(sessionId), limit);
  }

  public async replay(sessionId: string, fromSeqId = 0): Promise<readonly DomainEvent[]> {
    // replay 的核心不是沿用 Map/数组的“当前碰巧有序”，而是显式按日志分配
    // 的全局 seqId 排序。这样未来更换底层容器或加入恢复数据时，消费者看到
    // 的因果顺序仍然稳定；fromSeqId 是已经处理过的断点，因此必须严格排除。
    const events = this.#events
      .filter((event) => event.sessionId === sessionId && (event.seqId ?? 0) > fromSeqId)
      .sort((left, right) => (left.seqId ?? 0) - (right.seqId ?? 0))
      .map((event) => parseDomainEvent(event));

    return events;
  }

  public async quarantineTurn(params: QuarantineTurnParams): Promise<readonly string[]> {
    const targetTypes = new Set<string>();
    const roles = params.roles ?? ["user"];
    if (roles.includes("user")) targetTypes.add("USER_SPOKE");
    if (roles.includes("assistant")) targetTypes.add("BOT_SPOKE");
    if (targetTypes.size === 0) return [];

    const quarantinedIds: string[] = [];
    for (let index = 0; index < this.#events.length; index += 1) {
      const event = this.#events[index];
      if (event === undefined || event.sessionId !== params.sessionId) continue;
      if (!targetTypes.has(event.type)) continue;
      if (event.type !== "USER_SPOKE" && event.type !== "BOT_SPOKE") continue;
      if (event.turnId !== params.turnId) continue;

      this.#events[index] = {
        ...event,
        visibility: "quarantined",
        quarantineReason: params.reason,
      };
      quarantinedIds.push(event.eventId);
    }
    return quarantinedIds;
  }
}

/** 与接口命名一致的别名，便于依赖方按实现语义命名。 */
export { MemoryEventLog as MemoryEventLogStore };
