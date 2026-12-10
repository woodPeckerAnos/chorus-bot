import { useState } from "react";
import { useStore } from "../store";

/** Active Workers 控制台：运行态观测 + 一键 Abort（走 AbortSignal 抢占路径）。 */
export function WorkerList() {
  const { state, abortWorker } = useStore();
  const [aborting, setAborting] = useState<string | null>(null);

  const abort = (actionId: string) => {
    setAborting(actionId);
    void abortWorker(actionId).finally(() => setAborting(null));
  };

  return (
    <section>
      <h3 className="mb-1.5 text-[11px] font-medium uppercase tracking-widest text-ink-faint">
        Active Workers
      </h3>
      {state.workers.length === 0 ? (
        <div className="rounded-lg border border-line bg-card px-3 py-2.5 text-xs text-ink-faint">
          无运行中的 Worker
        </div>
      ) : (
        <ul className="space-y-1.5">
          {state.workers.map((worker) => (
            <li
              key={worker.actionId}
              className="rounded-lg border border-line bg-card px-3 py-2"
            >
              <div className="flex items-center gap-2">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-aegean" />
                <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink">
                  {worker.capId}
                </span>
                <button
                  type="button"
                  disabled={aborting === worker.actionId}
                  onClick={() => abort(worker.actionId)}
                  className="rounded-md border border-terracotta/50 px-2 py-0.5 text-[11px] font-medium text-terracotta transition-colors hover:bg-terracotta-soft disabled:opacity-40"
                  title="AbortSignal 抢占；过期回执将被内核丢弃"
                >
                  {aborting === worker.actionId ? "…" : "Abort"}
                </button>
              </div>
              <div className="mt-1 truncate pl-3.5 font-mono text-[10px] text-ink-faint">
                {worker.actionId}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
