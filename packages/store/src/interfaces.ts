import type { DomainEvent, MindState } from "@chorus-bot/contracts";

/** 提供给模型上下文的用户/助手消息。 */
export interface ConversationMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
}

/** 追加式领域事件日志。所有返回值均按全局 seqId 严格升序排列。 */
export interface EventLogStore {
  /** 由日志分配 seqId；调用方传入的 seqId 不会被采用。 */
  append(event: DomainEvent): Promise<number>;

  /**
   * 返回最近的完整对话轮次，并在末尾保留尚未回答的用户消息。
   * limit 限制 BOT_SPOKE 完结的轮数，而不是简单的消息条数。
   */
  listRecentTurns(
    sessionId: string,
    limit: number,
  ): Promise<readonly ConversationMessage[]>;

  /** 从断点之后续播；未传 fromSeqId 时返回该 session 的全部事件。 */
  replay(
    sessionId: string,
    fromSeqId?: number,
  ): Promise<readonly DomainEvent[]>;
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
}

export interface LocalArtifactStoreOptions {
  /** 本地存储根目录；artifact 会按 sessionId 分目录保存。 */
  readonly directory: string;
  /** 公开 URL 前缀，默认 /artifacts。 */
  readonly publicBaseUrl?: string;
}
