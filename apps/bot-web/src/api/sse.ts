import type { ServerEvent } from "../types";

export interface StreamHandlers {
  readonly onEvent: (event: ServerEvent) => void;
  readonly onConnectionChange: (connected: boolean) => void;
}

const EVENT_TYPES = [
  "speech.chunk",
  "thought.delta",
  "executive.progress",
  "executive.state",
  "jobs",
  "interaction.requested",
  "interaction.resolved",
  "failure.notice",
  "utterance.begin",
  "utterance.discard",
  "utterance.finish",
  "utterance.abort",
  "utterance.end",
  "turn.telemetry",
  "turn.error",
  "mindstate",
  "workers",
  "event.appended",
  "snapshot",
] as const;

/** 服务端每 3s 一帧心跳；超过该间隔仍无心跳即判定为僵尸连接并主动重连。 */
const HEARTBEAT_TIMEOUT_MS = 8_000;
const WATCHDOG_INTERVAL_MS = 2_000;

/**
 * 订阅某会话的 SSE 流。
 *
 * EventSource 自带断线重连，但开发代理（Vite）在后端进程重启时不会关闭
 * 浏览器侧连接：此时流会一直停在“已连接”却再也收不到帧。因此以心跳为
 * 活性信号，超时即关闭并重新建立连接。返回关闭函数。
 */
export function connectSessionStream(sessionId: string, handlers: StreamHandlers): () => void {
  const url = `/api/stream?sessionId=${encodeURIComponent(sessionId)}`;
  let source: EventSource | null = null;
  let lastHeartbeat = Date.now();
  let disposed = false;

  const open = (): void => {
    if (disposed) return;
    const current = new EventSource(url);
    source = current;
    lastHeartbeat = Date.now();
    current.onopen = () => {
      lastHeartbeat = Date.now();
      handlers.onConnectionChange(true);
    };
    current.onerror = () => handlers.onConnectionChange(false);
    current.addEventListener("heartbeat", () => {
      lastHeartbeat = Date.now();
    });
    for (const type of EVENT_TYPES) {
      current.addEventListener(type, (raw) => {
        try {
          const parsed: unknown = JSON.parse((raw as MessageEvent<string>).data);
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return;
          const record = parsed as Record<string, unknown>;
          // 兼容省略 type 字段的具名 SSE 帧：回退使用 SSE event 名称。
          const event = (
            typeof record.type === "string" ? record : { ...record, type }
          ) as ServerEvent;
          handlers.onEvent(event);
        } catch {
          // 单条坏事件不中断流。
        }
      });
    }
  };

  open();
  const watchdog = setInterval(() => {
    if (Date.now() - lastHeartbeat <= HEARTBEAT_TIMEOUT_MS) return;
    handlers.onConnectionChange(false);
    source?.close();
    open();
  }, WATCHDOG_INTERVAL_MS);

  return () => {
    disposed = true;
    clearInterval(watchdog);
    source?.close();
  };
}
