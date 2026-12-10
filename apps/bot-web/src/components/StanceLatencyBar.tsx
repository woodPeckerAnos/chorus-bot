import { useStore } from "../store";
import type { Posture } from "../types";

const POSTURE_TEXT: Record<Posture, string> = {
  BRIDGE: "text-aegean",
  DIRECT: "text-olive",
  HOLD: "text-gold",
};

interface Segment {
  readonly label: string;
  readonly ms: number;
  readonly className: string;
}

/** StanceFrame 摘要 + 单 Turn 分段耗时条（Step0 / 预取 / 首字生成 / HOLD）。 */
export function StanceLatencyBar() {
  const { state } = useStore();
  const stance = state.latestStance;
  const telemetry =
    stance !== null ? state.telemetryByTurn[stance.turnId] : undefined;

  const segments: Segment[] = [];
  if (telemetry !== undefined) {
    if (telemetry.step0Ms !== null && telemetry.step0Ms > 0) {
      segments.push({ label: "Step0", ms: telemetry.step0Ms, className: "bg-aegean" });
    }
    if (telemetry.prefetchMs !== null && telemetry.prefetchMs > 0) {
      segments.push({ label: "Prefetch", ms: telemetry.prefetchMs, className: "bg-olive" });
    }
    if (telemetry.holdWaitMs > 0) {
      segments.push({ label: "HOLD", ms: telemetry.holdWaitMs, className: "bg-gold" });
    }
    if (telemetry.ttftMs !== null && telemetry.talkerDispatchMs !== null) {
      const generation = telemetry.ttftMs - telemetry.talkerDispatchMs;
      if (generation > 0) {
        segments.push({ label: "首字生成", ms: generation, className: "bg-aegean/50" });
      }
    }
  }
  const total = segments.reduce((sum, s) => sum + s.ms, 0);

  return (
    <section>
      <h3 className="mb-1.5 text-[11px] font-medium uppercase tracking-widest text-ink-faint">
        StanceFrame · 分段耗时
      </h3>
      <div className="rounded-lg border border-line bg-card p-3">
        {stance === null ? (
          <p className="text-xs text-ink-faint">尚无姿态帧，发送一条消息试试。</p>
        ) : (
          <>
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span className={`text-[15px] font-semibold ${POSTURE_TEXT[stance.posture]}`}>
                {stance.posture}
              </span>
              <span className="font-mono text-[11px] text-ink-faint">
                v{stance.stateVersion}
              </span>
              {stance.interruptCurrentSpeech && (
                <span className="rounded-full border border-terracotta/40 bg-terracotta-soft px-1.5 py-px text-[10px] font-medium text-terracotta">
                  PREEMPT
                </span>
              )}
            </div>
            {stance.suggestedAngle !== undefined && (
              <p className="mt-1.5 line-clamp-2 text-xs text-ink-soft">
                角度：{stance.suggestedAngle}
              </p>
            )}
            <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[10px] text-ink-faint">
              {stance.holdTimeoutMs > 0 && <span>hold ≤ {stance.holdTimeoutMs}ms</span>}
              {stance.inflightActions.length > 0 && (
                <span>inflight ×{stance.inflightActions.length}</span>
              )}
              {stance.missingCapabilities.length > 0 && (
                <span className="text-terracotta">
                  missing: {stance.missingCapabilities.join(", ")}
                </span>
              )}
            </div>

            {total > 0 && (
              <>
                <div className="mt-2.5 flex h-2 w-full overflow-hidden rounded-full bg-canvas">
                  {segments.map((segment) => (
                    <div
                      key={segment.label}
                      className={segment.className}
                      style={{ width: `${(segment.ms / total) * 100}%` }}
                      title={`${segment.label} ${segment.ms}ms`}
                    />
                  ))}
                </div>
                <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5">
                  {segments.map((segment) => (
                    <span
                      key={segment.label}
                      className="flex items-center gap-1 font-mono text-[10px] text-ink-soft"
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-sm ${segment.className}`}
                      />
                      {segment.label} {segment.ms}ms
                    </span>
                  ))}
                </div>
              </>
            )}
            {telemetry === undefined && (
              <p className="mt-2 text-[11px] text-ink-faint">等待本轮遥测回传…</p>
            )}
          </>
        )}
      </div>
    </section>
  );
}
