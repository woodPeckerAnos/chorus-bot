import type { ServerEvent } from "../types";

export interface StreamHandlers {
  readonly onEvent: (event: ServerEvent) => void;
  readonly onConnectionChange: (connected: boolean) => void;
}

const EVENT_TYPES = [
  "speech.chunk",
  "utterance.begin",
  "utterance.finish",
  "utterance.abort",
  "turn.telemetry",
  "stance",
  "mindstate",
  "workers",
  "event.appended",
] as const;

/**
 * 订阅某会话的 SSE 流。EventSource 自带断线重连；open/error 只反映
 * 连接指示灯状态，不做自定义重试。返回关闭函数。
 */
export function connectSessionStream(
  sessionId: string,
  handlers: StreamHandlers,
): () => void {
  const source = new EventSource(`/api/stream?sessionId=${encodeURIComponent(sessionId)}`);
  source.onopen = () => handlers.onConnectionChange(true);
  source.onerror = () => handlers.onConnectionChange(false);
  for (const type of EVENT_TYPES) {
    source.addEventListener(type, (raw) => {
      try {
        const event = JSON.parse((raw as MessageEvent<string>).data) as ServerEvent;
        handlers.onEvent(event);
      } catch {
        // 单条坏事件不中断流。
      }
    });
  }
  return () => source.close();
}
