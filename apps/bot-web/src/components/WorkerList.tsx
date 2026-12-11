import { useEffect, useMemo, useState } from "react";
import { deriveWorkerRows, formatElapsed, type WorkerStatus } from "../lib/derive";
import { useStore } from "../store";

const BADGE: Record<WorkerStatus, string> = {
  RUNNING: "bg-terra-bg text-terra-text",
  DONE: "bg-sage-bg text-sage-text",
  FAILED: "bg-terra-bg text-terra-text",
  CANCELLED: "bg-chip-soft text-muted",
};

/** Active Workers 控制台：运行态徽章 + 陶土脉冲点 + 一键 Abort；已终结的显示耗时。 */
export function WorkerList() {
  const { state, abortWorker } = useStore();
  const [aborting, setAborting] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const rows = useMemo(
    () => deriveWorkerRows(state.events, state.workers),
    [state.events, state.workers],
  );
  const hasRunning = rows.some((row) => row.status === "RUNNING");

  // 只有存在运行中的 Worker 时才需要秒表刷新。
  useEffect(() => {
    if (!hasRunning) return;
    const timer = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(timer);
  }, [hasRunning]);

  const abort = (actionId: string) => {
    setAborting(actionId);
    void abortWorker(actionId).finally(() => setAborting(null));
  };

  return (
    <section className="rounded-card border border-line-card bg-surface px-[18px] py-4 shadow-card">
      <h3 className="text-[13px] font-semibold leading-[1.35] text-ink">Active Workers</h3>
      {rows.length === 0 ? (
        <p className="mt-2 text-[12px] text-muted">No workers in this session yet</p>
      ) : (
        <ul className="mt-2">
          {rows.map((row, index) => {
            const elapsed =
              row.settledAt !== undefined ? row.settledAt - row.startedAt : now - row.startedAt;
            return (
              <li
                key={row.actionId}
                className={`flex items-center gap-2 py-1.5 ${
                  index > 0 ? "border-t border-line" : ""
                }`}
              >
                <span
                  className="min-w-0 truncate font-mono text-[12px] leading-[1.45] text-ink"
                  title={row.actionId}
                >
                  {row.capId.length > 0 ? row.capId : row.actionId}
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  <span
                    className={`rounded-chip px-2 py-[2px] text-[11px] font-semibold leading-[1.2] ${BADGE[row.status]}`}
                  >
                    {row.status}
                  </span>
                  {row.status === "RUNNING" && (
                    <span className="relative flex h-[7px] w-[18px] items-center">
                      <span className="absolute right-0 h-[7px] w-[14px] rounded-full bg-terra/25" />
                      <span className="relative h-[7px] w-[7px] animate-pulse rounded-full bg-terra" />
                    </span>
                  )}
                </span>
                {row.status === "RUNNING" ? (
                  <button
                    type="button"
                    disabled={aborting === row.actionId}
                    onClick={() => abort(row.actionId)}
                    className="ml-auto shrink-0 rounded-chip bg-terra px-3 py-1 text-[12px] font-medium leading-[1.2] text-white transition-colors hover:bg-terra-hover disabled:opacity-40"
                    title="AbortSignal preemption — stale receipts are dropped by the kernel"
                  >
                    {aborting === row.actionId ? "…" : "Abort"}
                  </button>
                ) : (
                  <span className="ml-auto shrink-0 text-[13px] leading-[1.2] text-muted tabular-nums">
                    {formatElapsed(elapsed)}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
