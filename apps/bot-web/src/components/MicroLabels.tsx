import { useStore } from "../store";
import type { Posture } from "../types";

const POSTURE_STYLE: Record<Posture, string> = {
  BRIDGE: "border-aegean/40 bg-aegean-soft text-aegean",
  DIRECT: "border-olive/40 bg-olive-soft text-olive",
  HOLD: "border-gold/40 bg-gold-soft text-gold",
};

function Ms({ value, label, warn }: { value: number | null; label: string; warn?: boolean }) {
  if (value === null) return null;
  return (
    <span
      className={`rounded-full border px-1.5 py-px ${
        warn === true
          ? "border-terracotta/40 bg-terracotta-soft text-terracotta"
          : "border-line bg-card text-ink-faint"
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
    <div className="mt-1 flex flex-wrap items-center gap-1 font-mono text-[10px]">
      {stance !== undefined && (
        <span
          className={`rounded-full border px-1.5 py-px font-medium ${POSTURE_STYLE[stance.posture]}`}
        >
          {stance.posture}
        </span>
      )}
      {stance?.interruptCurrentSpeech === true && (
        <span className="rounded-full border border-terracotta/40 bg-terracotta-soft px-1.5 py-px font-medium text-terracotta">
          PREEMPT
        </span>
      )}
      {telemetry !== undefined && (
        <>
          <Ms value={telemetry.step0Ms} label="Step0" />
          <Ms
            value={telemetry.prefetchMs}
            label="预取"
            warn={telemetry.prefetchTimedOut}
          />
          {telemetry.holdWaitMs > 0 && <Ms value={telemetry.holdWaitMs} label="HOLD" />}
          <Ms value={telemetry.ttftMs} label="TTFT" />
          {telemetry.step0FallbackUsed && (
            <span className="rounded-full border border-gold/40 bg-gold-soft px-1.5 py-px text-gold">
              Step0 fallback
            </span>
          )}
        </>
      )}
    </div>
  );
}
