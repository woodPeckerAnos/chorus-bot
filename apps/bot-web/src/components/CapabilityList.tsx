import { useStore } from "../store";

const TIER_STYLE: Record<string, string> = {
  FAST: "text-olive border-olive/30 bg-olive-soft",
  MEDIUM: "text-aegean border-aegean/30 bg-aegean-soft",
  LONG: "text-gold border-gold/40 bg-gold-soft",
};

/** 已挂载能力清单：橄榄绿指示灯 + transport 类型（如实展示挂载态而非连接探活）。 */
export function CapabilityList() {
  const { state } = useStore();
  if (state.capabilities.length === 0) {
    return <p className="px-1 text-xs text-ink-faint">capabilities.yaml 为空</p>;
  }
  return (
    <ul className="space-y-1.5">
      {state.capabilities.map((cap) => (
        <li
          key={cap.capId}
          className="rounded-lg border border-line bg-card px-2.5 py-2"
          title={cap.summaryForRouter}
        >
          <div className="flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-olive" />
            <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink">
              {cap.capId}
            </span>
            <span
              className={`rounded-full border px-1.5 py-px text-[10px] font-medium ${TIER_STYLE[cap.latencyTier] ?? ""}`}
            >
              {cap.latencyTier}
            </span>
          </div>
          <div className="mt-1 truncate pl-3 font-mono text-[10px] text-ink-faint">
            {cap.transportType}
          </div>
        </li>
      ))}
    </ul>
  );
}
