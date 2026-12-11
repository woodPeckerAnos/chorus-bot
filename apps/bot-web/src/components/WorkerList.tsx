import { useState } from "react";
import { useStore } from "../store";

/** Active Workers 控制台：RUNNING 徽章 + 陶土脉冲点，一键 Abort。 */
export function WorkerList() {
  const { state, abortWorker } = useStore();
  const [aborting, setAborting] = useState<string | null>(null);

  const abort = (actionId: string) => {
    setAborting(actionId);
    void abortWorker(actionId).finally(() => setAborting(null));
  };

  return (
    <section className="rounded-card border border-line-card bg-surface p-[16px_18px] shadow-card">
      <div className="flex items-center gap-2">
        <h3 className="text-[13px] font-semibold leading-[1.35]">Active Workers</h3>
        <span className="ml-auto font-mono text-[11px] text-muted">
          {state.workers.length} running
        </span>
      </div>
      {state.workers.length === 0 ? (
        <p className="mt-2 text-[12px] text-muted">无运行中的 Worker</p>
      ) : (
        <ul className="mt-3 space-y-3">
          {state.workers.map((worker) => (
            <li key={worker.actionId}>
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink">
                  {worker.capId}
                </span>
                <span className="inline-flex items-center gap-1.5 rounded-chip bg-terra-bg px-2 py-[2px] text-[11px] font-semibold text-terra-text">
                  RUNNING
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-terra" />
                </span>
                <button
                  type="button"
                  disabled={aborting === worker.actionId}
                  onClick={() => abort(worker.actionId)}
                  className="rounded-chip bg-terra px-3 py-1 text-[12px] font-medium text-white transition-colors hover:bg-terra-hover disabled:opacity-40"
                  title="AbortSignal 抢占；过期回执将被内核丢弃"
                >
                  {aborting === worker.actionId ? "…" : "Abort"}
                </button>
              </div>
              <div className="mt-1 truncate font-mono text-[10px] text-muted">
                {worker.actionId}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
