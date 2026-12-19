import type { ActiveActionRef, DomainEvent } from "../types";

export type WorkerStatus = "RUNNING" | "DONE" | "FAILED" | "CANCELLED";

export interface WorkerRow {
  readonly actionId: string;
  /** 能力名；被取消且从未回执的动作只能显示 actionId。 */
  readonly capId: string;
  readonly status: WorkerStatus;
  readonly startedAt: number;
  readonly settledAt?: number;
}

interface MutableRow {
  actionId: string;
  capId: string;
  status: WorkerStatus | null;
  startedAt?: number;
  settledAt?: number;
}

/**
 * 由领域事件流 + 当前活跃列表还原 Worker 行（含已终结的 DONE/FAILED/CANCELLED）。
 *
 * 终态来自 WORKER_UPDATE；内核会丢弃已取消动作的回执，因此取消只能由
 * STANCE_ISSUED.cancelledActionIds 识别。是否仍在运行以 WorkerPool 的活跃
 * 列表为准：不在活跃列表且没有终态事件的动作视为已过期，不展示。
 */
export function deriveWorkerRows(
  events: readonly DomainEvent[],
  active: readonly ActiveActionRef[],
  limit = 8,
): WorkerRow[] {
  const rows = new Map<string, MutableRow>();
  const ensure = (actionId: string): MutableRow => {
    let row = rows.get(actionId);
    if (row === undefined) {
      row = { actionId, capId: "", status: null };
      rows.set(actionId, row);
    }
    return row;
  };

  for (const event of events) {
    const time = Date.parse(event.timestamp);
    if (Number.isNaN(time)) continue;
    if (event.type === "STANCE_ISSUED") {
      for (const actionId of event.spawnedActionIds) {
        const row = ensure(actionId);
        row.startedAt ??= time;
      }
      for (const actionId of event.cancelledActionIds) {
        const row = ensure(actionId);
        row.status = "CANCELLED";
        row.settledAt ??= time;
        row.startedAt ??= time;
      }
    } else if (event.type === "WORKER_UPDATE") {
      const row = ensure(event.actionId);
      row.capId = event.capId;
      row.startedAt ??= time;
      if (event.status === "STEP_CLUE") {
        if (row.status === null) row.status = "RUNNING";
      } else {
        row.status = event.status;
        row.settledAt = time;
      }
    }
  }

  for (const ref of active) {
    const row = ensure(ref.actionId);
    row.capId = ref.capId;
    row.status = "RUNNING";
    delete row.settledAt;
  }

  return [...rows.values()]
    .filter(
      (row): row is MutableRow & { status: WorkerStatus; startedAt: number } =>
        row.status !== null && row.startedAt !== undefined,
    )
    .sort((a, b) => a.startedAt - b.startedAt)
    .slice(-limit);
}

/** 1.1s / 0.4s / 1m 05s */
export function formatElapsed(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 60_000) return `${(safe / 1000).toFixed(1)}s`;
  const minutes = Math.floor(safe / 60_000);
  const seconds = String(Math.floor((safe % 60_000) / 1000)).padStart(2, "0");
  return `${minutes}m ${seconds}s`;
}

/** 设计稿里的 turn_204 这类短 id；UUID 则截取前 8 位。 */
export function shortId(id: string): string {
  return id.length > 12 ? id.slice(0, 8) : id;
}
