import type { ExtensionCallLatency, TurnLatencyTrace } from "@chorus-bot/contracts";

/** 最近一轮生效的角色卡与世界书命中遥测，供 turn.telemetry 与 /api/debug/extensions 共用。 */
export interface StyleTelemetrySnapshot {
  readonly sessionId: string;
  readonly turnId: string;
  readonly activeCardId: string | null;
  readonly activeCardName?: string;
  readonly activeCardFilename?: string;
  readonly matchedLorebookEntries: readonly string[];
  readonly updatedAt: string;
}

/** 推送给前端的单 Turn 遥测快照；null 表示该阶段未发生或未打点。 */
export interface TurnTelemetryPayload {
  readonly sessionId: string;
  readonly turnId: string;
  /** Step 0 快核耗时（tStep0End - tStep0Start）。 */
  readonly step0Ms: number | null;
  /** 热记忆预取侧车的实际耗时（多个侧车取最大）；内核最多等待 prefetchBudgetMs。 */
  readonly prefetchMs: number | null;
  readonly prefetchBudgetMs: number;
  /** 任一预取侧车超出预算（其返回值已被内核忽略）。 */
  readonly prefetchTimedOut: boolean;
  /** HOLD 姿态实际等待时长。 */
  readonly holdWaitMs: number;
  /** 首字耗时（网关首个 chunk - tIngress）。 */
  readonly ttftMs: number | null;
  /** Talker 派发耗时（tTalkerDispatch - tIngress）。 */
  readonly talkerDispatchMs: number | null;
  readonly step0Attempts: number;
  readonly step0FallbackUsed: boolean;
  readonly decisionAttempts: number;
  readonly decisionFallbackUsed: boolean;
  readonly decisionFallbackCount: number;
  readonly reentries: TurnLatencyTrace["reentries"];
  readonly recallHops: TurnLatencyTrace["recallHops"];
  /** 本轮外层扩展同步钩子耗时明细（ingress-ux / style-pipeline / platform-render）。 */
  readonly extensionCalls: readonly ExtensionCallLatency[];
  /** 本轮生效的角色卡 ID、名称与文件名（由 style-pipeline 装饰返回）。 */
  readonly activeCardId?: string;
  readonly activeCardName?: string;
  readonly activeCardFilename?: string;
  /** 本轮命中的世界书条目名称列表。 */
  readonly matchedLorebookEntries: readonly string[];
  readonly settledReason?: string;
}

/**
 * 组合根侧的就地遥测聚合器。
 *
 * contracts 的 TurnLatencyTrace 只在内核/Speech/Gateway 链路打点；侧车
 * prefetch 的耗时由 app 层的包装器记录在这里（以 trace 对象为键，绝不修改
 * 核心包）。trace 对象本身随 ALS 在 turn 内传递， utterance 完结时网关
 * 调用 snapshot 产出推送 payload。
 */
export class TelemetryRecorder {
  readonly #prefetchDurations = new WeakMap<TurnLatencyTrace, Map<string, number>>();
  readonly #styleByTurn = new Map<string, StyleTelemetrySnapshot>();
  readonly #extraExtensionCallsByTurn = new Map<string, ExtensionCallLatency[]>();
  #latestStyle: StyleTelemetrySnapshot | null = null;

  #turnKey(sessionId: string, turnId: string): string {
    return `${sessionId}\u0000${turnId}`;
  }

  /** 由侧车包装器调用；同一侧车同一 turn 只保留最后一次测量。 */
  public recordPrefetch(trace: TurnLatencyTrace, sidecarId: string, durationMs: number): void {
    let durations = this.#prefetchDurations.get(trace);
    if (durations === undefined) {
      durations = new Map();
      this.#prefetchDurations.set(trace, durations);
    }
    durations.set(sidecarId, durationMs);
  }

  /** 记录本轮风格装饰命中的角色卡与世界书条目，不再静默丢弃。 */
  public recordStyleApplied(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly activeCardId: string | null;
    readonly activeCardName?: string;
    readonly activeCardFilename?: string;
    readonly matchedLorebookEntries: readonly string[];
  }): void {
    const record: StyleTelemetrySnapshot = {
      sessionId: input.sessionId,
      turnId: input.turnId,
      activeCardId: input.activeCardId,
      ...(input.activeCardName === undefined ? {} : { activeCardName: input.activeCardName }),
      ...(input.activeCardFilename === undefined
        ? {}
        : { activeCardFilename: input.activeCardFilename }),
      matchedLorebookEntries: [...input.matchedLorebookEntries],
      updatedAt: new Date().toISOString(),
    };
    if (this.#styleByTurn.size >= 128) {
      const oldest = this.#styleByTurn.keys().next().value;
      if (oldest !== undefined) this.#styleByTurn.delete(oldest);
    }
    this.#styleByTurn.set(this.#turnKey(input.sessionId, input.turnId), record);
    this.#latestStyle = record;
  }

  /** 记录在 TurnLatencyTrace 尚未创建前（如 ingress-ux 预处理）产生的外层扩展耗时。 */
  public recordExtensionCall(sessionId: string, turnId: string, call: ExtensionCallLatency): void {
    const key = this.#turnKey(sessionId, turnId);
    if (!this.#extraExtensionCallsByTurn.has(key) && this.#extraExtensionCallsByTurn.size >= 128) {
      const oldest = this.#extraExtensionCallsByTurn.keys().next().value;
      if (oldest !== undefined) this.#extraExtensionCallsByTurn.delete(oldest);
    }
    const list = this.#extraExtensionCallsByTurn.get(key) ?? [];
    list.push({ ...call, durationMs: round(call.durationMs) });
    this.#extraExtensionCallsByTurn.set(key, list);
  }

  public latestStyleTelemetry(): StyleTelemetrySnapshot | null {
    return this.#latestStyle;
  }

  public snapshot(trace: TurnLatencyTrace, prefetchBudgetMs: number): TurnTelemetryPayload {
    const durations = this.#prefetchDurations.get(trace);
    const prefetchMs =
      durations !== undefined && durations.size > 0 ? Math.max(...durations.values()) : null;
    const key = this.#turnKey(trace.sessionId, trace.turnId);
    const extraCalls = this.#extraExtensionCallsByTurn.get(key) ?? [];
    const traceCalls = trace.extensionCalls ?? [];
    const extensionCalls: ExtensionCallLatency[] = [
      ...extraCalls.map((call) => ({ ...call })),
      ...traceCalls.map((call) => ({ ...call, durationMs: round(call.durationMs) })),
    ];
    const style = this.#styleByTurn.get(key);
    return {
      sessionId: trace.sessionId,
      turnId: trace.turnId,
      step0Ms:
        trace.tStep0Start !== undefined && trace.tStep0End !== undefined
          ? round(trace.tStep0End - trace.tStep0Start)
          : null,
      prefetchMs: prefetchMs === null ? null : round(prefetchMs),
      prefetchBudgetMs,
      prefetchTimedOut: prefetchMs !== null && prefetchMs > prefetchBudgetMs,
      holdWaitMs: round(trace.holdWaitMs),
      ttftMs:
        trace.tGatewayFirstChunk !== undefined
          ? round(trace.tGatewayFirstChunk - trace.tIngress)
          : null,
      talkerDispatchMs:
        trace.tTalkerDispatch !== undefined ? round(trace.tTalkerDispatch - trace.tIngress) : null,
      step0Attempts: trace.step0Attempts,
      step0FallbackUsed: trace.step0FallbackUsed,
      decisionAttempts: trace.decisionAttempts,
      decisionFallbackUsed: trace.decisionFallbackUsed,
      decisionFallbackCount: trace.decisionFallbackCount,
      reentries: structuredClone(trace.reentries),
      recallHops: structuredClone(trace.recallHops),
      extensionCalls,
      ...(style?.activeCardId != null ? { activeCardId: style.activeCardId } : {}),
      ...(style?.activeCardName === undefined ? {} : { activeCardName: style.activeCardName }),
      ...(style?.activeCardFilename === undefined
        ? {}
        : { activeCardFilename: style.activeCardFilename }),
      matchedLorebookEntries: style ? [...style.matchedLorebookEntries] : [],
      ...(trace.settledReason === undefined ? {} : { settledReason: trace.settledReason }),
    };
  }
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}
