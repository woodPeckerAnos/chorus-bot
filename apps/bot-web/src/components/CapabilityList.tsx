import { Server } from "lucide-react";
import { useState } from "react";
import { useStore } from "../store";

/** MCP Servers 小节：标题 + 挂载开关（橄榄绿），行内为指示点 + 能力名。 */
export function CapabilityList() {
  const { state } = useStore();
  const [mounted, setMounted] = useState(true);

  return (
    <div>
      <div className="mb-2 flex items-center gap-2">
        <Server size={14} strokeWidth={1.8} className="shrink-0 text-metric-text" />
        <h2 className="text-[11px] font-semibold uppercase leading-[1.2] tracking-[0.06em] text-metric-text">
          MCP Servers
        </h2>
        <button
          type="button"
          role="switch"
          aria-checked={mounted}
          onClick={() => setMounted((v) => !v)}
          className="relative ml-auto h-3 w-[26px] shrink-0"
          title="Toggle capability list"
        >
          <span
            className={`absolute inset-x-0 top-1/2 h-[2px] -translate-y-1/2 rounded-full ${
              mounted ? "bg-sage" : "bg-dot-idle"
            }`}
          />
          <span
            className={`absolute top-1/2 h-2.5 w-2.5 -translate-y-1/2 rounded-full transition-all ${
              mounted ? "left-[16px] bg-sage" : "left-0 bg-faint"
            }`}
          />
        </button>
      </div>
      {mounted &&
        (state.capabilities.length === 0 ? (
          <p className="text-[12px] text-faint">capabilities.yaml is empty</p>
        ) : (
          <ul className="space-y-1">
            {state.capabilities.map((cap) => (
              <li
                key={cap.capId}
                title={`${cap.summaryForRouter}\n${cap.transportType} · ${cap.latencyTier} · ${cap.defaultPosture}`}
                className="flex h-[30px] items-center gap-2.5 px-3 text-[13px] leading-[1.4] text-body"
              >
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-faint" />
                <span className="min-w-0 truncate">{cap.capId}</span>
              </li>
            ))}
          </ul>
        ))}
    </div>
  );
}
