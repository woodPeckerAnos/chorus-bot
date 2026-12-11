import { Hourglass, OctagonX, Waypoints, Zap } from "lucide-react";
import type { ComponentType } from "react";
import { useStore } from "../store";
import type { Posture } from "../types";

const POSTURE_STYLE: Record<
  Posture,
  { className: string; Icon: ComponentType<{ size?: number; strokeWidth?: number }> }
> = {
  BRIDGE: {
    className: "border-aegean-border bg-aegean-bg text-aegean",
    Icon: Waypoints,
  },
  DIRECT: {
    className: "border-sage-border bg-sage-bg text-sage-text",
    Icon: Zap,
  },
  HOLD: {
    className: "border-gold-border bg-gold-bg text-gold-text",
    Icon: Hourglass,
  },
};

function Ms({ value, label, warn }: { value: number | null; label: string; warn?: boolean }) {
  if (value === null) return null;
  return (
    <span
      className={`rounded-full border px-[10px] py-[4px] ${
        warn === true
          ? "border-terra-border bg-terra-bg text-terra-text"
          : "border-line-input bg-surface text-metric-text"
      }`}
    >
      {label} {value}ms
    </span>
  );
}

/** 每条 Bot 回复下方的一行克制胶囊微标签：姿态 / Step 0 / 预取 / HOLD / TTFT。 */
export function MicroLabels({ turnId }: { turnId: string | undefined }) {
  const { state } = useStore();
  if (turnId === undefined) return null;
  const stance = state.stanceByTurn[turnId];
  const telemetry = state.telemetryByTurn[turnId];
  if (stance === undefined && telemetry === undefined) return null;

  return (
    <div className="mt-[10px] flex flex-wrap items-center gap-2 text-[11px]">
      {stance !== undefined && (
        <span
          className={`inline-flex items-center gap-1.5 rounded-full border px-[10px] py-[4px] font-semibold ${POSTURE_STYLE[stance.posture].className}`}
        >
          {(() => {
            const { Icon } = POSTURE_STYLE[stance.posture];
            return <Icon size={12} strokeWidth={2.2} />;
          })()}
          {stance.posture}
        </span>
      )}
      {stance?.interruptCurrentSpeech === true && (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-terra-border bg-terra-bg px-[10px] py-[4px] font-semibold text-terra-text">
          <OctagonX size={12} strokeWidth={2.2} />
          PREEMPT
        </span>
      )}
      {telemetry !== undefined && (
        <>
          <Ms value={telemetry.step0Ms} label="Step0" />
          <Ms value={telemetry.prefetchMs} label="预取" warn={telemetry.prefetchTimedOut} />
          {telemetry.holdWaitMs > 0 && <Ms value={telemetry.holdWaitMs} label="HOLD" />}
          <Ms value={telemetry.ttftMs} label="TTFT" />
          {telemetry.step0FallbackUsed && (
            <span className="rounded-full border border-gold-border bg-gold-bg px-[10px] py-[4px] text-gold-text">
              Step0 fallback
            </span>
          )}
        </>
      )}
    </div>
  );
}
