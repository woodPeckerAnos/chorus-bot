/**
 * 每条 Bot 回复下方的一行克制胶囊微标签：TTFT / 生效角色卡 / 命中世界书。
 * 已彻底移除旧版 Step 0 / HOLD / BRIDGE 假耗时标签。
 */
import { useStore } from "../store";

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

export function MicroLabels({ turnId }: { turnId: string | undefined }) {
  const { state } = useStore();
  if (turnId === undefined) return null;
  const telemetry = state.telemetryByTurn[turnId];
  if (telemetry === undefined) return null;

  const hasAny =
    telemetry.ttftMs !== null ||
    telemetry.activeCardName !== undefined ||
    (telemetry.matchedLorebookEntries?.length ?? 0) > 0;
  if (!hasAny) return null;

  return (
    <div className="mt-[10px] flex flex-wrap items-center gap-2 text-[11px]">
      <MetricPill label="TTFT" value={telemetry.ttftMs} />
      {telemetry.activeCardName !== undefined && (
        <span className="rounded-full border border-line-input bg-surface px-[10px] py-[4px] leading-[1.2] text-metric-text">
          Card · {telemetry.activeCardName}
        </span>
      )}
      {telemetry.matchedLorebookEntries !== undefined &&
        telemetry.matchedLorebookEntries.length > 0 && (
          <span className="rounded-full border border-sage-border bg-sage-bg px-[10px] py-[4px] leading-[1.2] text-sage-text">
            Lore · {telemetry.matchedLorebookEntries.length}
          </span>
        )}
    </div>
  );
}
