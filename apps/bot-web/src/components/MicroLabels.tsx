import { Bridge, Hourglass, OctagonX, Zap } from "lucide-react";
import type { ComponentType } from "react";
import { useStore } from "../store";
import type { Posture } from "../types";

const POSTURE_STYLE: Record<
  Posture,
  {
    className: string;
    Icon: ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
  }
> = {
  BRIDGE: { className: "border-aegean-border bg-aegean-bg text-aegean", Icon: Bridge },
  DIRECT: { className: "border-sage-border bg-sage-bg text-sage-text", Icon: Zap },
  HOLD: { className: "border-gold-border bg-gold-bg text-gold-text", Icon: Hourglass },
};

function MetricPill({
  label,
  value,
  warn,
}: {
  label: string;
  value: number | null;
  warn?: boolean;
}) {
  if (value === null) return null;
  return (
    <span
      className={`rounded-full border px-[10px] py-[4px] leading-[1.2] ${
        warn === true
          ? "border-terra-border bg-terra-bg text-terra-text"
          : "border-line-input bg-surface text-metric-text"
      }`}
    >
      {label} · {value}ms
    </span>
  );
}

/** 每条 Bot 回复下方的一行克制胶囊微标签：姿态 / Step 0 / Prefetch（/ HOLD / PREEMPT）。 */
export function MicroLabels({ turnId }: { turnId: string | undefined }) {
  const { state } = useStore();
  if (turnId === undefined) return null;
  const stance = state.stanceByTurn[turnId];
  const telemetry = state.telemetryByTurn[turnId];
  const step0Error = state.turnErrors.find(
    (error) => error.turnId === turnId && error.stage === "step0",
  );
  if (stance === undefined && telemetry === undefined) return null;

  return (
    <div className="mt-[10px] flex flex-wrap items-center gap-2 text-[11px]">
      {stance !== undefined && (
        <span
          className={`inline-flex items-center gap-1.5 rounded-full border px-[10px] py-[4px] font-semibold leading-[1.2] tracking-[0.02em] ${POSTURE_STYLE[stance.posture].className}`}
        >
          {(() => {
            const { Icon } = POSTURE_STYLE[stance.posture];
            return <Icon size={12} strokeWidth={2.2} />;
          })()}
          {stance.posture}
        </span>
      )}
      {stance?.interruptCurrentSpeech === true && (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-terra-border bg-terra-bg px-[10px] py-[4px] font-semibold leading-[1.2] tracking-[0.02em] text-terra-text">
          <OctagonX size={12} strokeWidth={2.2} />
          PREEMPT
        </span>
      )}
      {telemetry !== undefined && (
        <>
          <MetricPill label="Step 0" value={telemetry.step0Ms} />
          <MetricPill
            label="Prefetch"
            value={telemetry.prefetchMs}
            warn={telemetry.prefetchTimedOut}
          />
          {telemetry.holdWaitMs > 0 && <MetricPill label="HOLD" value={telemetry.holdWaitMs} />}
          {telemetry.step0FallbackUsed && (
            <span
              title={
                step0Error === undefined
                  ? "Step 0 fell back to the deterministic DIRECT decision"
                  : [step0Error.message, step0Error.detail]
                      .filter((part) => part !== undefined)
                      .join("\n")
              }
              className="rounded-full border border-gold-border bg-gold-bg px-[10px] py-[4px] leading-[1.2] text-gold-text"
            >
              Step 0 fallback
            </span>
          )}
        </>
      )}
    </div>
  );
}
