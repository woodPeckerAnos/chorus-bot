import { useEffect, useMemo, useState } from "react";
import { deriveWorkerRows, formatElapsed, type WorkerStatus } from "../lib/derive";
import { useStore } from "../store";
import type { BackgroundJobStatus } from "../types";

const BADGE: Record<WorkerStatus, string> = {
  RUNNING: "bg-terra-bg text-terra-text",
  DONE: "bg-sage-bg text-sage-text",
  FAILED: "bg-terra-bg text-terra-text",
  CANCELLED: "bg-chip-soft text-muted",
};

const JOB_BADGE: Record<BackgroundJobStatus, { label: string; className: string }> = {
  running: { label: "RUNNING", className: "bg-terra-bg text-terra-text" },
  finished: { label: "FINISHED", className: "bg-sage-bg text-sage-text" },
  failed: { label: "FAILED", className: "bg-terra-bg text-terra-text" },
  timeout: { label: "TIMEOUT", className: "bg-gold-bg text-gold-text" },
  cancelled: { label: "CANCELLED", className: "bg-chip-soft text-muted" },
};

/** 实时 Background Jobs 控制台：展示后台任务状态、超时预算、实时耗时并支持一键 Abort。 */
export function WorkerList() {
  const { state, abortWorker } = useStore();
  const [aborting, setAborting] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const legacyRows = useMemo(
    () => deriveWorkerRows(state.events, state.workers),
    [state.events, state.workers],
  );
  const hasRealJobs = state.jobs.length > 0;
  const hasRunning = hasRealJobs
    ? state.jobs.some((job) => job.status === "running")
    : legacyRows.some((row) => row.status === "RUNNING");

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
    <section
      data-testid="background-jobs-panel"
      className="rounded-card border border-line-card bg-surface px-[18px] py-4 shadow-card"
    >
      <h3 className="text-[13px] font-semibold leading-[1.35] text-ink">Background Jobs</h3>
      {hasRealJobs ? (
        <ul className="mt-2">
          {state.jobs.map((job, index) => {
            const startedMs = Date.parse(job.startedAt);
            const elapsed =
              job.status === "running" && Number.isFinite(startedMs)
                ? Math.max(0, now - startedMs)
                : job.elapsedMs;
            const badge = JOB_BADGE[job.status];
            return (
              <li
                key={job.jobId}
                className={`flex items-center gap-2 py-1.5 ${
                  index > 0 ? "border-t border-line" : ""
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div
                    className="truncate font-mono text-[12px] leading-[1.45] text-ink"
                    title={`${job.jobId}: ${job.commandSummary}`}
                  >
                    #{job.jobId} · {job.capability}
                  </div>
                  {job.error !== undefined && (
                    <div className="truncate text-[11px] text-terra-text" title={job.error}>
                      {job.error}
                    </div>
                  )}
                </div>
                <span className="flex shrink-0 items-center gap-2">
                  <span
                    className={`rounded-chip px-2 py-[2px] text-[11px] font-semibold leading-[1.2] ${badge.className}`}
                  >
                    {badge.label}
                  </span>
                  {job.status === "running" && (
                    <span className="relative flex h-[7px] w-[18px] items-center">
                      <span className="absolute right-0 h-[7px] w-[14px] rounded-full bg-terra/25" />
                      <span className="relative h-[7px] w-[7px] animate-pulse rounded-full bg-terra" />
                    </span>
                  )}
                </span>
                {job.status === "running" ? (
                  <button
                    type="button"
                    disabled={aborting === job.jobId}
                    onClick={() => abort(job.jobId)}
                    className="ml-auto shrink-0 rounded-chip bg-terra px-3 py-1 text-[12px] font-medium leading-[1.2] text-white transition-colors hover:bg-terra-hover disabled:opacity-40"
                    title="Cancel running background job"
                  >
                    {aborting === job.jobId ? "…" : "Abort"}
                  </button>
                ) : (
                  <span className="ml-auto shrink-0 text-[12px] leading-[1.2] text-muted tabular-nums">
                    {formatElapsed(elapsed)}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      ) : legacyRows.length === 0 ? (
        <p className="mt-2 text-[12px] text-muted">No background jobs in this session yet</p>
      ) : (
        <ul className="mt-2">
          {legacyRows.map((row, index) => {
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
                    title="Cancel running background job"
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
