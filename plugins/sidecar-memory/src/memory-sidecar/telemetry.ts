import type { CanvasEditOutcome, CanvasSessionTelemetry } from "../types.js";

export interface MutableCanvasSessionTelemetry {
  totalTurns: number;
  applied: number;
  compactApplied: number;
  intentionalNoOp: number;
  hardLimitRollback: number;
  replaceMiss: number;
  schemaFallback: number;
  inPlaceShrinkRetryTriggered: number;
  inPlaceShrinkRetryRescued: number;
  safetyValveForkTriggered: number;
  safetyValveForkRescued: number;
  voluntaryForkCount: number;
}

export interface SessionTelemetryUpdate {
  readonly outcome: CanvasEditOutcome;
  readonly isCompact: boolean;
  readonly inPlaceShrinkRetryTriggered: number;
  readonly inPlaceShrinkRetryRescued: number;
  readonly safetyValveForkTriggered: number;
  readonly safetyValveForkRescued: number;
  readonly voluntaryForked: boolean;
}

/** 构造尚未有遥测记录的会话的只读全零快照。 */
export function emptyCanvasTelemetry(chapterCount: number): CanvasSessionTelemetry {
  return Object.freeze({
    totalTurns: 0,
    applied: 0,
    compactApplied: 0,
    intentionalNoOp: 0,
    hardLimitRollback: 0,
    replaceMiss: 0,
    schemaFallback: 0,
    inPlaceShrinkRetryTriggered: 0,
    inPlaceShrinkRetryRescued: 0,
    safetyValveForkTriggered: 0,
    safetyValveForkRescued: 0,
    safetyValveRetryCount: 0,
    safetyValveRescuedCount: 0,
    chapterCount,
    voluntaryForkCount: 0,
    safetyValveForkCount: 0,
  });
}

/** 将累计运行态包装为对外只读快照（含旧字段兼容映射）。 */
export function snapshotCanvasTelemetry(
  stats: MutableCanvasSessionTelemetry | undefined,
  chapterCount: number,
): CanvasSessionTelemetry {
  if (stats === undefined) {
    return emptyCanvasTelemetry(chapterCount);
  }
  return Object.freeze({
    totalTurns: stats.totalTurns,
    applied: stats.applied,
    compactApplied: stats.compactApplied,
    intentionalNoOp: stats.intentionalNoOp,
    hardLimitRollback: stats.hardLimitRollback,
    replaceMiss: stats.replaceMiss,
    schemaFallback: stats.schemaFallback,
    inPlaceShrinkRetryTriggered: stats.inPlaceShrinkRetryTriggered,
    inPlaceShrinkRetryRescued: stats.inPlaceShrinkRetryRescued,
    safetyValveForkTriggered: stats.safetyValveForkTriggered,
    safetyValveForkRescued: stats.safetyValveForkRescued,
    safetyValveRetryCount: stats.inPlaceShrinkRetryTriggered,
    safetyValveRescuedCount: stats.inPlaceShrinkRetryRescued,
    chapterCount,
    voluntaryForkCount: stats.voluntaryForkCount,
    safetyValveForkCount: stats.safetyValveForkRescued,
  });
}

/** 累计单轮画布整理结果与安全阀计数。 */
export function recordSessionTelemetry(
  sessions: Map<string, MutableCanvasSessionTelemetry>,
  sessionId: string,
  update: SessionTelemetryUpdate,
): void {
  let stats = sessions.get(sessionId);
  if (stats === undefined) {
    stats = {
      totalTurns: 0,
      applied: 0,
      compactApplied: 0,
      intentionalNoOp: 0,
      hardLimitRollback: 0,
      replaceMiss: 0,
      schemaFallback: 0,
      inPlaceShrinkRetryTriggered: 0,
      inPlaceShrinkRetryRescued: 0,
      safetyValveForkTriggered: 0,
      safetyValveForkRescued: 0,
      voluntaryForkCount: 0,
    };
    sessions.set(sessionId, stats);
  }
  stats.totalTurns += 1;
  stats[update.outcome] += 1;
  if (update.outcome === "applied" && update.isCompact) {
    stats.compactApplied += 1;
  }
  stats.inPlaceShrinkRetryTriggered += update.inPlaceShrinkRetryTriggered;
  stats.inPlaceShrinkRetryRescued += update.inPlaceShrinkRetryRescued;
  stats.safetyValveForkTriggered += update.safetyValveForkTriggered;
  stats.safetyValveForkRescued += update.safetyValveForkRescued;
  if (update.voluntaryForked) {
    stats.voluntaryForkCount += 1;
  }
}
