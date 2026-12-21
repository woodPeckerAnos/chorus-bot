import type {
  DomainEvent,
  FailureNotice,
  MindState,
  PendingInteractionRecord,
  SpeechDeliveryResult,
  StanceFrame,
} from "@chorus-bot/contracts";
import type { ActiveActionRef } from "@chorus-bot/capabilities";
import type { TurnTelemetryPayload } from "./telemetry.js";

/** 经 SSE 下发给前端的事件全集；全部携带 sessionId 便于多会话复用一条连接。 */
export type ServerEvent =
  | {
      readonly type: "speech.chunk";
      readonly sessionId: string;
      readonly turnId: string;
      readonly utteranceId: string;
      readonly deltaText: string;
      readonly isFinal: boolean;
    }
  | {
      readonly type: "thought.delta";
      readonly sessionId: string;
      readonly turnId: string;
      readonly utteranceId: string;
      readonly deltaText: string;
      readonly chunkIndex: number;
    }
  | {
      readonly type: "interaction.requested";
      readonly sessionId: string;
      readonly turnId: string;
      readonly interaction: PendingInteractionRecord;
    }
  | {
      readonly type: "interaction.resolved";
      readonly sessionId: string;
      readonly turnId: string;
      readonly interactionId: string;
      readonly status: "resolved" | "expired" | "cancelled";
      readonly response?: unknown;
    }
  | {
      readonly type: "failure.notice";
      readonly sessionId: string;
      readonly failure: FailureNotice;
    }
  | {
      readonly type: "utterance.begin";
      readonly sessionId: string;
      readonly turnId: string;
      readonly utteranceId: string;
    }
  | {
      readonly type: "utterance.finish" | "utterance.abort";
      readonly sessionId: string;
      readonly reason?: string;
      readonly result: SpeechDeliveryResult;
    }
  | { readonly type: "turn.telemetry"; readonly telemetry: TurnTelemetryPayload }
  | {
      readonly type: "turn.error";
      readonly sessionId: string;
      readonly turnId: string;
      /**
       * ingress：聚合窗到期后派发失败（本轮不会有真实回复）；
       * step0：快核调用失败，已降级为确定性 DIRECT（本轮仍会回复）；
       * speech：Talker 生成或渠道交付失败（本轮不会有真实回复）。
       */
      readonly stage: "ingress" | "step0" | "speech";
      readonly message: string;
      /** 上游响应体 / 模型原始输出 / cause 链，已截断；可能缺省。 */
      readonly detail?: string;
      readonly utteranceId?: string;
    }
  | { readonly type: "stance"; readonly sessionId: string; readonly stance: StanceFrame }
  | {
      readonly type: "mindstate";
      readonly sessionId: string;
      readonly mindState: MindState;
      readonly triggerReason?: string;
    }
  | {
      readonly type: "workers";
      readonly sessionId: string;
      readonly workers: readonly ActiveActionRef[];
    }
  | { readonly type: "event.appended"; readonly sessionId: string; readonly event: DomainEvent };

export type ServerEventListener = (event: ServerEvent) => void;

/** 按 sessionId 扇出的进程内事件总线；只服务调试台，不参与领域一致性。 */
export class EventBus {
  readonly #subscribers = new Map<string, Set<ServerEventListener>>();

  public subscribe(sessionId: string, listener: ServerEventListener): () => void {
    let listeners = this.#subscribers.get(sessionId);
    if (listeners === undefined) {
      listeners = new Set();
      this.#subscribers.set(sessionId, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.#subscribers.delete(sessionId);
    };
  }

  /** 当前订阅者数量；组合根据此判断会话是否仍有活跃的 SSE 连接。 */
  public subscriberCount(sessionId: string): number {
    return this.#subscribers.get(sessionId)?.size ?? 0;
  }

  public publish(sessionId: string, event: ServerEvent): void {
    const listeners = this.#subscribers.get(sessionId);
    if (listeners === undefined) return;
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // 单个 SSE 写入失败不能影响其他订阅者，更不能反向影响内核链路。
      }
    }
  }
}
