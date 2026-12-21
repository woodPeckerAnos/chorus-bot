import { AlertTriangle, Cpu, Database, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useStore } from "../store";
import type { CircuitBreakerState } from "../types";

const STATE_BADGE: Record<CircuitBreakerState, string> = {
  CLOSED: "border-sage-border bg-sage-bg text-sage-text",
  OPEN: "border-terra-border bg-terra-bg text-terra-text",
  HALF_OPEN: "border-gold-border bg-gold-bg text-gold-text",
  ROLLBACK: "border-aegean-border bg-aegean-bg text-aegean",
};

function formatMb(bytes: number): string {
  if (bytes <= 0) return "—";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 外层扩展与游标可观测调试面板（读取 `/api/debug/extensions`）：
 * 实时展示各外层子进程的 buildRef、四态熔断机状态、失败率、RSS、金丝雀状态，
 * 以及所有 consumer_cursors 消费游标进度与背压 lagging 告警。
 */
export function ExtensionsPanel() {
  const { state, refreshExtensionsDebug } = useStore();
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setRefreshing(true);
    setLoadError(null);
    try {
      await refreshExtensionsDebug();
    } catch (error: unknown) {
      setLoadError(error instanceof Error ? error.message : String(error));
    } finally {
      setRefreshing(false);
    }
  }, [refreshExtensionsDebug]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      void refreshExtensionsDebug().catch(() => undefined);
    }, 4_000);
    return () => clearInterval(timer);
  }, [load, refreshExtensionsDebug]);

  const debug = state.extensionsDebug;

  return (
    <div className="space-y-3.5">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 text-[12px] font-semibold text-ink">
          <Cpu size={14} strokeWidth={1.8} className="text-aegean" />
          Ring 2/3 Extensions
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={refreshing}
          className="inline-flex items-center gap-1 rounded-chip border border-line bg-surface px-2 py-1 text-[11px] font-medium text-soft transition-colors hover:text-ink disabled:opacity-50"
        >
          <RefreshCw size={11} className={refreshing ? "animate-spin" : ""} />
          Refresh
        </button>
      </div>

      {loadError !== null && (
        <div className="rounded-chip border border-terra-border bg-terra-bg px-2.5 py-1.5 text-[11px] text-terra-text">
          {loadError}
        </div>
      )}

      {debug === null || debug.extensions.length === 0 ? (
        <div className="rounded-card border border-line bg-surface p-3 text-[12px] text-muted">
          当前没有挂载的子进程外层扩展（核心以 Ring 0 Bare Fallback 模式运行）。
        </div>
      ) : (
        <div className="space-y-2.5">
          {debug.extensions.map((ext) => (
            <div
              key={ext.extensionId}
              className="rounded-card border border-line-card bg-surface p-3 shadow-card"
            >
              <div className="flex items-center gap-2">
                <span className="truncate text-[13px] font-semibold text-ink">
                  {ext.extensionId}
                </span>
                <span
                  className={`rounded-chip border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${STATE_BADGE[ext.state]}`}
                >
                  {ext.state}
                </span>
                {ext.inCanary && (
                  <span className="rounded-chip border border-gold-border bg-gold-bg px-1.5 py-0.5 font-mono text-[10px] text-gold-text">
                    CANARY
                  </span>
                )}
              </div>

              <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px] text-soft">
                <span>build: {ext.buildRef}</span>
                <span>pid: {ext.pid ?? "—"}</span>
                <span>RSS: {formatMb(ext.rssBytes)}</span>
                <span>pending: {ext.pendingCount}</span>
                <span>
                  fail: {(ext.failureRate * 100).toFixed(0)}% ({ext.failureCount}/{ext.totalCalls})
                </span>
              </div>

              {ext.bannedBuildRefs.length > 0 && (
                <div className="mt-1.5 text-[11px] text-terra-text">
                  已封禁版本: <span className="font-mono">{ext.bannedBuildRefs.join(", ")}</span>
                </div>
              )}

              {ext.lastError !== undefined && (
                <div className="mt-1.5 rounded-chip border border-terra-border/70 bg-terra-bg/60 px-2 py-1 font-mono text-[10px] text-terra-text">
                  {ext.lastError}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="pt-1">
        <div className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold text-ink">
          <Database size={14} strokeWidth={1.8} className="text-sage" />
          Consumer Cursors
        </div>
        {debug === null || debug.cursors.length === 0 ? (
          <div className="rounded-card border border-line bg-surface p-3 text-[12px] text-muted">
            暂无已登记的游标消费者进度。
          </div>
        ) : (
          <div className="divide-y divide-line rounded-card border border-line-card bg-surface shadow-card">
            {debug.cursors.map((cursor) => (
              <div
                key={cursor.consumerId}
                className="flex items-center gap-2 px-3 py-2 text-[12px]"
              >
                <span className="min-w-0 flex-1 truncate font-mono text-ink">
                  {cursor.consumerId}
                </span>
                <span className="font-mono text-[11px] tabular-nums text-soft">
                  seq {cursor.lastAckedSeq}/{cursor.latestSeq}
                </span>
                <span
                  className={`rounded-chip border px-1.5 py-0.5 font-mono text-[10px] ${
                    cursor.lagging
                      ? "border-terra-border bg-terra-bg text-terra-text"
                      : "border-sage-border bg-sage-bg text-sage-text"
                  }`}
                >
                  {cursor.lagging ? `lag +${cursor.unackedCount}` : "synced"}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {debug !== null && debug.faultSnapshots.length > 0 && (
        <div className="pt-1">
          <div className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold text-terra-text">
            <AlertTriangle size={14} strokeWidth={1.8} />
            Recent Fault Snapshots ({debug.faultSnapshots.length})
          </div>
          <div className="space-y-2">
            {debug.faultSnapshots.map((snap) => (
              <details
                key={snap.snapshotId}
                className="rounded-card border border-terra-border bg-surface p-2.5 text-[11px]"
              >
                <summary className="cursor-pointer font-mono font-medium text-terra-text">
                  {snap.extensionId} · {snap.buildRef} → {snap.rollbackToRef ?? "fallback"}
                </summary>
                <p className="mt-1 text-soft">{snap.reason}</p>
                {snap.stderrTail.length > 0 && (
                  <pre className="mt-1.5 max-h-32 overflow-auto rounded bg-canvas p-2 font-mono text-[10px] text-soft">
                    {snap.stderrTail.slice(-15).join("\n")}
                  </pre>
                )}
              </details>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
