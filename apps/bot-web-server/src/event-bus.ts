/**
 * Web 调试台进程内 SSE 事件总线定义（`EventBus` + `ServerEvent`）。
 *
 * 已全面替换为 Freehand 常驻控制面事件集：
 * - `executive.progress`：全阶段实时步进状态（`思考中…` -> `检索记忆中…` -> `已派发后台任务` -> `组织回复中…`）；
 * - `executive.state`：Inspector `Executive Loop` 面板实时状态快照（ACTIVE/SLEEP、Epoch、步数、缓存命中率）；
 * - `jobs`：实时后台任务列表（`BackgroundJobSnapshot[]`，支持手动 Abort）；
 * - `utterance.discard`：首字前静默回收未出字占位气泡，彻底消除 `No speech delivered` 残骸。
 */
import type { ActiveActionRef } from "@chorus-bot/capabilities";
import type {
  DomainEvent,
  FailureNotice,
  MindState,
  PendingInteractionRecord,
  SpeechDeliveryResult,
} from "@chorus-bot/contracts";
import type {
  BackgroundJobSnapshot,
  ExecutiveLoopProgressEvent,
  ExecutiveLoopStateSnapshot,
} from "@chorus-bot/kernel";
import type { TurnTelemetryPayload } from "./telemetry.js";

/** 经 SSE 下发给前端的事件全集；全部携带 sessionId 便于多会话复用一条连接。 */
export type ServerEvent =
  | {
      readonly type: "speech.chunk";
      readonly sessionId: string;
      readonly turnId: string;
      readonly utteranceId: string;
      readonly stepId?: string;
      readonly deltaText: string;
      readonly isFinal: boolean;
    }
  | {
      readonly type: "thought.delta";
      readonly sessionId: string;
      readonly turnId: string;
      /** 归属单条气泡的唯一发声 ID；若思考流早于 utterance.begin 启动，可先省略并由 stepId 暂存承载。 */
      readonly utteranceId?: string;
      /** 可选临时关联键（如 stepId）：与随后到达的 utterance.begin(stepId) 配对完成平滑交接。 */
      readonly stepId?: string;
      /** 同一 step 内模型重试的 attempt ID。 */
      readonly attemptId?: string;
      /** true 表示先清空该 step/utterance 的旧 attempt，再应用后续增量。 */
      readonly reset?: boolean;
      readonly deltaText: string;
      readonly chunkIndex: number;
    }
  | {
      readonly type: "executive.progress";
      readonly sessionId: string;
      readonly progress: ExecutiveLoopProgressEvent;
    }
  | {
      readonly type: "executive.state";
      readonly sessionId: string;
      readonly state: ExecutiveLoopStateSnapshot;
    }
  | {
      readonly type: "jobs";
      readonly sessionId: string;
      readonly jobs: readonly BackgroundJobSnapshot[];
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
      /** 若前置思考流使用临时 stepId 暂存，携带同一 stepId 供前端原子绑定至该 utteranceId。 */
      readonly stepId?: string;
    }
  | {
      readonly type: "utterance.discard";
      readonly sessionId: string;
      readonly turnId: string;
      readonly utteranceId: string;
      /** 若被静默回收的占位气泡关联了临时 stepId，一并携带以便前后端同步清理临时思考缓存。 */
      readonly stepId?: string;
      readonly reason: string;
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
      readonly stage: "ingress" | "executive" | "speech";
      readonly message: string;
      readonly detail?: string;
      readonly utteranceId?: string;
    }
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
