/**
 * 会话级单调递增事件收件箱（`EventInbox`）与结构化增量批次格式化器。
 *
 * 职责与核心不变量：
 * 1. 每条入队事件分配会话内严格单调递增的 `seq` 与 ISO 时间戳；
 * 2. 所有外部输入与异步回执统一收口为 7 类事件：
 *    `USER_SPOKE` / `JOB_PROGRESS` / `JOB_FINISHED` / `JOB_FAILED` / `JOB_TIMEOUT` /
 *    `INTERACTION_RESOLVED` / `SCHEDULED_TICK`；
 * 3. `drain()` 原子排空当前收件箱并保持 FIFO 顺序，供 `FreehandExecutiveLoop` 在每步
 *    模型调用前合并追加到 `transcript.json` 末尾，实现零阻塞并发接入。
 */
import { formatMediaTicket } from "./output-spill.js";
import type { InboxEvent, InboxEventInput } from "./types.js";

export interface EventInboxOptions {
  readonly sessionId: string;
  readonly now?: () => Date;
  /** 新事件入队后的即时唤醒回调（用于把 SLEEP 态主循环唤醒为 ACTIVE）。 */
  readonly onEnqueue?: (event: InboxEvent) => void;
}

/** 单会话单调递增 FIFO 事件收件箱。 */
export class EventInbox {
  public readonly sessionId: string;
  readonly #now: () => Date;
  readonly #onEnqueue: ((event: InboxEvent) => void) | undefined;
  readonly #queue: InboxEvent[] = [];
  #seq = 0;

  public constructor(options: EventInboxOptions) {
    this.sessionId = options.sessionId;
    this.#now = options.now ?? (() => new Date());
    this.#onEnqueue = options.onEnqueue;
  }

  /** 将一条事件压入收件箱并立即通知唤醒钩子；返回分配了 `seq` 的不可变事件对象。 */
  public enqueue(input: InboxEventInput): InboxEvent {
    const event: InboxEvent = Object.freeze({
      ...input,
      seq: ++this.#seq,
      timestamp: this.#now().toISOString(),
    });
    this.#queue.push(event);
    try {
      this.#onEnqueue?.(event);
    } catch {
      // 唤醒回调异常不得丢弃已入队事件。
    }
    return event;
  }

  /** 原子排空当前队列中的所有事件（保持严格入队顺序）。 */
  public drain(): readonly InboxEvent[] {
    if (this.#queue.length === 0) {
      return [];
    }
    return Object.freeze(this.#queue.splice(0, this.#queue.length));
  }

  public isEmpty(): boolean {
    return this.#queue.length === 0;
  }

  public size(): number {
    return this.#queue.length;
  }

  public lastSeq(): number {
    return this.#seq;
  }

  /** 清空待处理队列（仅用于会话重置/停机清理）。 */
  public clear(): void {
    this.#queue.length = 0;
  }
}

/**
 * 将单条 `InboxEvent` 渲染为结构化、无歧义的增量消息段。
 * 保留 `USER_SPOKE` 的原始文本、媒体票根、`<readonly_thread_log>` 只读块与低权重环境注脚，
 * 同时让后台任务结果与强交互回执以清晰标签进入大脑上下文。
 */
export function formatInboxEvent(event: InboxEvent): string {
  const header = `[EVENT #${event.seq} ${event.type} @ ${event.timestamp}]`;
  switch (event.type) {
    case "USER_SPOKE": {
      const lines: string[] = [`${header} turnId=${event.turnId}`];
      const body =
        event.compiledText !== undefined && event.compiledText.trim().length > 0
          ? event.compiledText
          : event.text;
      if (body.trim().length > 0) {
        lines.push(body);
      }
      if (event.mediaTickets !== undefined && event.mediaTickets.length > 0) {
        for (const ticket of event.mediaTickets) {
          lines.push(formatMediaTicket(ticket));
        }
      }
      if (event.ambientNotes !== undefined && event.ambientNotes.length > 0) {
        for (const note of event.ambientNotes) {
          lines.push(note);
        }
      }
      return lines.join("\n");
    }
    case "JOB_PROGRESS":
      return [
        `${header} jobId=${event.jobId} capability=${event.capability} elapsed=${event.elapsedMs}ms`,
        event.summary,
      ].join("\n");
    case "JOB_FINISHED": {
      const meta = [
        `jobId=${event.jobId}`,
        `capability=${event.capability}`,
        `exit=${event.exitCode}`,
        `duration=${event.durationMs}ms`,
        ...(event.fullOutputPath === undefined ? [] : [`fullOutput=${event.fullOutputPath}`]),
        ...(event.artifactUrls !== undefined && event.artifactUrls.length > 0
          ? [`artifacts=${JSON.stringify(event.artifactUrls)}`]
          : []),
      ].join(" ");
      return [`${header} ${meta}`, event.output].join("\n");
    }
    case "JOB_FAILED": {
      const meta = [
        `jobId=${event.jobId}`,
        `capability=${event.capability}`,
        ...(event.exitCode === undefined ? [] : [`exit=${event.exitCode}`]),
        `duration=${event.durationMs}ms`,
      ].join(" ");
      return [`${header} ${meta}`, `error: ${event.error}`].join("\n");
    }
    case "JOB_TIMEOUT": {
      const meta = [
        `jobId=${event.jobId}`,
        `capability=${event.capability}`,
        `timeout=${event.timeoutMs}ms`,
        ...(event.fullOutputPath === undefined ? [] : [`fullOutput=${event.fullOutputPath}`]),
      ].join(" ");
      const lines = [
        `${header} ${meta}`,
        `Background job ${event.jobId} (${event.capability}) exceeded its ${event.timeoutMs}ms budget and was terminated. Inform the user clearly without fabricating results.`,
      ];
      if (event.partialOutput !== undefined && event.partialOutput.trim().length > 0) {
        lines.push(`partial_output:\n${event.partialOutput}`);
      }
      return lines.join("\n");
    }
    case "INTERACTION_RESOLVED":
      return [
        `${header} interactionId=${event.interactionId} turnId=${event.turnId} status=${event.status}`,
        `response=${JSON.stringify(event.response ?? null)}`,
      ].join("\n");
    case "SCHEDULED_TICK":
      return [
        `${header} triggerId=${event.triggerId} source=${event.source}`,
        `payload=${JSON.stringify(event.payload)}`,
      ].join("\n");
  }
}

/**
 * 将一次排空的 `InboxEvent` 批次合并为单条结构化 `user` 消息正文。
 */
export function formatEventBatchForTranscript(events: readonly InboxEvent[]): string {
  return events.map(formatInboxEvent).join("\n\n---\n\n");
}
