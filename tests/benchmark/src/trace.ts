import { performance } from "node:perf_hooks";
import type { DomainEvent, MindState } from "@chorus-bot/contracts";
import type { BenchmarkScenario } from "./schema.js";

export type TraceEventType =
  | "INPUT_SCHEDULED"
  /** 聚合窗口内单个分片真实到达的时刻；未聚合时到达即 INPUT_STARTED。 */
  | "INPUT_FRAGMENT_RECEIVED"
  | "INPUT_STARTED"
  | "INPUT_IGNORED"
  | "INPUT_COALESCED"
  | "INPUT_FINISHED"
  /** 历史切片中 Bot 自己的旧回复，作为 BOT_SPOKE 注入 EventLog。 */
  | "CONTEXT_INJECTED"
  /** 历史切片中未 @ Bot 的群聊旁听消息；入口不送入 kernel，仅保留轨迹。 */
  | "CONTEXT_OBSERVED"
  /** 本次运行登记的能力列表；受控与全真清单不同，live 评分据此跳过无法满足的标签行。 */
  | "CAPABILITIES"
  | "STEP0_STARTED"
  | "STEP0_FINISHED"
  /** 新 TurnDecisionGate 的真实观测；STANCE_READY 仅是旧指标的兼容投影。 */
  | "DECISION_OBSERVED"
  | "SPEECH_DIRECTIVE"
  | "STANCE_READY"
  | "DOMAIN_EVENT"
  | "PREFETCH_STARTED"
  | "PREFETCH_FINISHED"
  | "MEMORY_COMMIT_STARTED"
  | "MEMORY_COMMIT_FINISHED"
  /** 已被侧车安全拒绝的提取异常；单列观测，不伪装成未捕获运行错误。 */
  | "MEMORY_EXTRACTION_FALLBACK"
  | "TALKER_STARTED"
  | "TALKER_FINISHED"
  | "GATEWAY_BEGIN"
  | "GATEWAY_CHUNK"
  | "GATEWAY_ABORT"
  | "GATEWAY_FINISH"
  | "WORKER_STARTED"
  | "WORKER_FINISHED"
  | "WORKER_ABORTED"
  | "IDLE_TICK"
  | "MIND_STATE"
  | "ERROR";

export interface TraceEvent {
  readonly tMs: number;
  readonly wallTime: string;
  readonly type: TraceEventType;
  readonly turnId?: string;
  readonly messageId?: string;
  readonly actionId?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface RunConfiguration {
  readonly llmMode: "annotated" | "live";
  readonly workerMode: "controlled" | "e2e";
  readonly coalesceMs: number;
  readonly longGapThresholdMs: number;
  readonly compressedGapMs: number;
  readonly idlePushThresholdMs: number;
  /** 周期 idle ticker 间隔；生产 bot-cli 为 1000ms。 */
  readonly idleTickIntervalMs: number;
  /** live 模型的非敏感配置，用于报告可复现性；绝不包含 API key。 */
  readonly llmModel?: string;
  readonly llmBaseUrl?: string;
}

export interface ScenarioRun {
  readonly scenario: BenchmarkScenario;
  readonly configuration: RunConfiguration;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly timeline: readonly TraceEvent[];
  readonly domainEvents: readonly DomainEvent[];
  readonly finalMindState: MindState;
  readonly errors: readonly string[];
}

export class TraceRecorder {
  public readonly events: TraceEvent[] = [];
  readonly #startedAt = performance.now();
  #lastActivityAtMs = 0;

  public record(
    type: TraceEventType,
    details: {
      readonly turnId?: string;
      readonly messageId?: string;
      readonly actionId?: string;
      readonly payload?: Readonly<Record<string, unknown>>;
    } = {},
  ): TraceEvent {
    const tMs = round(performance.now() - this.#startedAt);
    const event: TraceEvent = {
      tMs,
      wallTime: new Date().toISOString(),
      type,
      ...details,
    };
    this.events.push(event);
    // 与生产 bot-cli 一致：用户输入和 Bot 写出都会刷新 lastActivity。
    if (type === "INPUT_STARTED" || type === "GATEWAY_CHUNK" || type === "CONTEXT_INJECTED") {
      this.#lastActivityAtMs = tMs;
    }
    return event;
  }

  public elapsedMs(): number {
    return round(performance.now() - this.#startedAt);
  }

  /** 自上次用户输入/Bot 写出以来的静默时长，供周期 idle ticker 使用。 */
  public idleMs(): number {
    return round(performance.now() - this.#startedAt - this.#lastActivityAtMs);
  }
}

export function errorText(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
