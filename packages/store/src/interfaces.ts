import type { DomainEvent, MessageVisibility, MindState } from "@chorus-bot/contracts";

/** 提供给模型上下文的用户/助手消息。 */
export interface ConversationMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly visibility?: MessageVisibility;
  readonly quarantineReason?: string;
}

export interface QuarantineTurnParams {
  readonly sessionId: string;
  readonly turnId: string;
  readonly reason: string;
  /** 需要隔离的角色节点；缺省为 ["user"]。 */
  readonly roles?: readonly ("user" | "assistant")[];
}

/** 追加式领域事件日志。所有返回值均按全局 seqId 严格升序排列。 */
export interface EventLogStore {
  /** 由日志分配 seqId；调用方传入的 seqId 不会被采用。 */
  append(event: DomainEvent): Promise<number>;

  /**
   * 返回最近的完整对话轮次，并在末尾保留尚未回答的用户消息。
   * limit 限制 BOT_SPOKE 完结的轮数，而不是简单的消息条数。
   */
  listRecentTurns(sessionId: string, limit: number): Promise<readonly ConversationMessage[]>;

  /** 从断点之后续播；未传 fromSeqId 时返回该 session 的全部事件。 */
  replay(sessionId: string, fromSeqId?: number): Promise<readonly DomainEvent[]>;

  /**
   * 原子将指定 turn 的消息节点标为 `quarantined`（保留审计原文供 UI 展示，
   * 但阻止其原文继续进入后续模型上下文）。返回受影响的 eventId 列表。
   */
  quarantineTurn?(params: QuarantineTurnParams): Promise<readonly string[]>;
}

export type MindStateUpdater = (
  current: MindState,
) => Omit<MindState, "stateVersion" | "updatedAt">;

/** MindState 快照存储，update 是同步 updater 内的原子 CAS 操作。 */
export interface MindStateStore {
  get(sessionId: string): Promise<MindState>;

  update(
    sessionId: string,
    updater: MindStateUpdater,
    expectedVersion?: number,
  ): Promise<MindState>;
}

export interface SaveArtifactInput {
  readonly sessionId: string;
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly filenameHint?: string;
}

export interface StoredArtifact {
  readonly artifactId: string;
  readonly url: string;
}

export interface ArtifactStore {
  save(input: SaveArtifactInput): Promise<StoredArtifact>;

  /**
   * 按 artifactId 读回字节与真实 mimeType；查无此物时返回 null。
   *
   * 可选：只实现 save 的存储（以及既有测试替身）不必实现它，消费方必须
   * 先判断方法是否存在，不能假设任何 ArtifactStore 都能读回内容。
   */
  read?(artifactId: string): Promise<{
    readonly bytes: Uint8Array;
    readonly mimeType: string;
  } | null>;
}
