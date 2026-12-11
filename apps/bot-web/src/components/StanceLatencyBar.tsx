import { useStore } from "../store";
import type { Posture, TurnTelemetry } from "../types";

const POSTURE_BADGE: Record<Posture, string> = {
  BRIDGE: "bg-aegean text-white",
  DIRECT: "bg-sage text-white",
  HOLD: "bg-gold text-white",
};

interface Segment {
  readonly key: string;
  readonly label: string;
  readonly ms: number;
  readonly className: string;
}

/**
 * 将 TurnLatencyTrace 折算为设计稿的四段耗时条：
 * step0（蓝）/ prefetch（绿）/ spawn+HOLD（金）/ remainder（muted 轨道）。
 * 预取与 Step0 实际并行，分段仅作瓶颈定位的近似视图。
 */
function buildSegments(telemetry: TurnTelemetry): {
  segments: Segment[];
  total: number;
} {
  const dispatchMs = telemetry.talkerDispatchMs ?? telemetry.ttftMs ?? 0;
  const step0Ms = telemetry.step0Ms ?? 0;
  const prefetchMs = telemetry.prefetchMs ?? 0;
  const spawnMs = Math.max(0, dispatchMs - step0Ms) + telemetry.holdWaitMs;
  const total = Math.max(telemetry.ttftMs ?? 0, step0Ms, dispatchMs);

  const segments: Segment[] = [];
  if (step0Ms > 0) segments.push({ key: "step0", label: "Step 0", ms: step0Ms, className: "bg-aegean" });
  if (prefetchMs > 0) segments.push({ key: "prefetch", label: "Prefetch", ms: prefetchMs, className: "bg-sage" });
  if (spawnMs > 0) segments.push({ key: "spawn", label: "Spawn", ms: Math.round(spawnMs * 10) / 10, className: "bg-gold" });
  const used = segments.reduce((sum, s) => sum + s.ms, 0);
  const remainder = Math.max(0, Math.round((total - used) * 10) / 10);
  return { segments: remainder > 0 ? [...segments, { key: "rest", label: "其余", ms: remainder, className: "bg-track-muted" }] : segments, total: Math.round(total * 10) / 10 };
}

/** StanceFrame 卡片：姿态徽章 + 分段耗时条 + 图例（右对齐 Total）。 */
export function StanceLatencyBar() {
  const { state } = useStore();
  const stance = state.latestStance;
  const telemetry = stance !== null ? state.telemetryByTurn[stance.turnId] : undefined;
  const bar = telemetry !== undefined ? buildSegments(telemetry) : null;

  return (
    <section className="rounded-card border border-line-card bg-surface p-[16px_18px] shadow-card">
      <div className="flex items-center gap-2">
        <h3 className="text-[13px] font-semibold leading-[1.35]">StanceFrame</h3>
        {stance !== null && (
          <span
            className={`ml-auto rounded-full px-3 py-1 text-[11px] font-semibold ${POSTURE_BADGE[stance.posture]}`}
          >
            {stance.posture}
          </span>
        )}
      </div>

      {stance === null ? (
        <p className="mt-2 text-[12px] text-muted">尚无姿态帧，发送一条消息试试。</p>
      ) : (
        <>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[10px] text-muted">
            <span>turn {stance.turnId.slice(0, 8)}</span>
            <span>v{stance.stateVersion}</span>
            {stance.interruptCurrentSpeech && (
              <span className="font-semibold text-terra-text">PREEMPT</span>
            )}
            {stance.holdTimeoutMs > 0 && <span>hold ≤ {stance.holdTimeoutMs}ms</span>}
            {stance.inflightActions.length > 0 && (
              <span>inflight ×{stance.inflightActions.length}</span>
            )}
            {stance.missingCapabilities.length > 0 && (
              <span className="text-terra-text">
                missing: {stance.missingCapabilities.join(", ")}
              </span>
            )}
          </div>
          {stance.suggestedAngle !== undefined && (
            <p className="mt-1.5 line-clamp-2 text-[12px] leading-relaxed text-soft">
              角度：{stance.suggestedAngle}
            </p>
          )}

          {bar !== null && bar.segments.length > 0 && (
            <>
              <div
                className="mt-3 flex h-[6px] w-full gap-[2px] overflow-hidden rounded-full bg-track-muted"
                title="分段为近似视图：Prefetch 与 Step 0 并行起跑"
              >
                {bar.segments.map((segment) => (
                  <div
                    key={segment.key}
                    className={`h-full rounded-full ${segment.className}`}
                    style={{
                      width: `${(segment.ms / bar.total) * 100}%`,
                      minWidth: segment.ms > 0 ? 3 : 0,
                    }}
                  />
                ))}
              </div>
              <div className="mt-2 flex items-center gap-x-3 gap-y-1 text-[11px] text-soft">
                {bar.segments.map((segment) => (
                  <span key={segment.key} className="flex items-center gap-1">
                    <span className={`h-[6px] w-[6px] rounded-full ${segment.className}`} />
                    {segment.label} {segment.ms}ms
                  </span>
                ))}
                <span className="ml-auto font-medium">Total: {bar.total}ms</span>
              </div>
            </>
          )}
          {telemetry === undefined && (
            <p className="mt-2 text-[11px] text-muted">等待本轮遥测回传…</p>
          )}
        </>
      )}
    </section>
  );
}
