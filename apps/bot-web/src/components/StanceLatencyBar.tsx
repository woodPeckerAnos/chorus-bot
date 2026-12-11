import { Bridge, Hourglass, Zap } from "lucide-react";
import type { ComponentType } from "react";
import { shortId } from "../lib/derive";
import { useStore } from "../store";
import type { Posture, TurnTelemetry } from "../types";

const POSTURE_BADGE: Record<
  Posture,
  {
    className: string;
    Icon: ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
  }
> = {
  BRIDGE: { className: "bg-aegean text-white", Icon: Bridge },
  DIRECT: { className: "bg-sage text-white", Icon: Zap },
  HOLD: { className: "bg-gold text-white", Icon: Hourglass },
};

interface Segment {
  readonly key: string;
  readonly label: string;
  readonly ms: number;
  readonly className: string;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * 把单 Turn 遥测折算为设计稿的分段耗时条：
 * Step 0（蓝）/ Prefetch（绿）/ Spawn（金，= Step 0 结束到 Talker 派发，含 HOLD 等待）
 * 以及到 TTFT 为止的 muted 余量轨道。Prefetch 与 Step 0 实际并行起跑，
 * 这里按设计稿的顺序堆叠呈现，仅用于快速定位瓶颈。
 */
function buildSegments(telemetry: TurnTelemetry): {
  segments: Segment[];
  named: number;
  remainder: number;
} {
  const step0 = telemetry.step0Ms ?? 0;
  const prefetch = telemetry.prefetchMs ?? 0;
  const dispatch = telemetry.talkerDispatchMs ?? telemetry.ttftMs ?? step0;
  const spawn = round1(Math.max(0, dispatch - step0));

  const segments: Segment[] = [];
  if (step0 > 0) {
    segments.push({ key: "step0", label: "Step 0", ms: step0, className: "bg-aegean" });
  }
  if (prefetch > 0) {
    segments.push({ key: "prefetch", label: "Prefetch", ms: prefetch, className: "bg-sage" });
  }
  if (spawn > 0) {
    segments.push({ key: "spawn", label: "Spawn", ms: spawn, className: "bg-gold" });
  }
  const named = round1(step0 + prefetch + spawn);
  return {
    segments,
    named,
    remainder: round1(Math.max(0, (telemetry.ttftMs ?? 0) - named)),
  };
}

/** StanceFrame 卡片：姿态徽章 + 分段耗时条 + 图例（右对齐 Total）。 */
export function StanceLatencyBar() {
  const { state } = useStore();
  const stance = state.latestStance;
  const telemetry = stance !== null ? state.telemetryByTurn[stance.turnId] : undefined;
  const bar = telemetry !== undefined ? buildSegments(telemetry) : null;

  return (
    <section
      className="rounded-card border border-line-card bg-surface px-[18px] py-4 shadow-card"
      title={stance?.suggestedAngle}
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="text-[13px] font-semibold leading-[1.35] text-ink">StanceFrame</h3>
          {stance !== null && (
            <p className="mt-1 flex flex-wrap gap-x-2 font-mono text-[11px] leading-[1.2] text-muted">
              <span>
                {shortId(stance.turnId)} · stateVersion: {stance.stateVersion}
              </span>
              {stance.interruptCurrentSpeech && (
                <span className="font-semibold text-terra-text">PREEMPT</span>
              )}
              {stance.holdTimeoutMs > 0 && <span>hold ≤ {stance.holdTimeoutMs}ms</span>}
              {stance.missingCapabilities.length > 0 && (
                <span className="text-terra-text">
                  missing: {stance.missingCapabilities.join(", ")}
                </span>
              )}
            </p>
          )}
        </div>
        {stance !== null && (
          <span
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-semibold leading-[1.2] tracking-[0.02em] ${POSTURE_BADGE[stance.posture].className}`}
          >
            {(() => {
              const { Icon } = POSTURE_BADGE[stance.posture];
              return <Icon size={12} strokeWidth={2.2} />;
            })()}
            {stance.posture}
          </span>
        )}
      </div>

      {stance === null ? (
        <p className="mt-2 text-[12px] text-muted">No stance frame yet — send a message.</p>
      ) : bar !== null && bar.segments.length > 0 ? (
        <>
          <div
            className="mt-3 flex h-[6px] w-full gap-[2px]"
            title="Segments are an approximation: Prefetch runs in parallel with Step 0"
          >
            {bar.segments.map((segment) => (
              <div
                key={segment.key}
                className={`h-full rounded-[2px] first:rounded-l-full last:rounded-r-full ${segment.className}`}
                style={{ flex: `${segment.ms} 1 0%` }}
              />
            ))}
            {bar.remainder > 0 && (
              <div
                className="h-full rounded-r-full bg-track-muted"
                style={{ flex: `${bar.remainder} 1 0%` }}
                title={`First-token latency ${bar.remainder}ms`}
              />
            )}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] leading-[1.2] text-soft">
            {bar.segments.map((segment) => (
              <span key={segment.key} className="flex items-center gap-1 whitespace-nowrap">
                <span className={`h-1.5 w-1.5 rounded-full ${segment.className}`} />
                {segment.label}: {segment.ms}ms
              </span>
            ))}
            <span className="ml-auto whitespace-nowrap text-muted">Total: {bar.named}ms</span>
          </div>
        </>
      ) : (
        <p className="mt-2 text-[11px] text-muted">Waiting for turn telemetry…</p>
      )}
    </section>
  );
}
