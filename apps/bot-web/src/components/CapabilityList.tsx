import { useState } from "react";
import { useStore } from "../store";

/** 已挂载能力清单：头部带挂载开关（橄榄绿），行内为挂载指示灯 + capId。 */
export function CapabilityList() {
  const { state } = useStore();
  const [mounted, setMounted] = useState(true);

  return (
    <div>
      <button
        type="button"
        onClick={() => setMounted((v) => !v)}
        className="mb-1.5 flex w-full items-center justify-between rounded px-0.5"
        title="切换能力清单显示"
      >
        <span className="text-[11px] text-faint">
          {state.capabilities.length} 个已挂载
        </span>
        <span
          className={`relative h-[14px] w-[26px] rounded-full transition-colors ${
            mounted ? "bg-sage" : "bg-dot-idle"
          }`}
        >
          <span
            className={`absolute top-[2px] h-[10px] w-[10px] rounded-full bg-white transition-all ${
              mounted ? "left-[14px]" : "left-[2px]"
            }`}
          />
        </span>
      </button>
      {mounted &&
        (state.capabilities.length === 0 ? (
          <p className="text-[12px] text-faint">capabilities.yaml 为空</p>
        ) : (
          <ul className="space-y-0.5">
            {state.capabilities.map((cap) => (
              <li
                key={cap.capId}
                title={`${cap.summaryForRouter}\n${cap.transportType} · ${cap.latencyTier}`}
                className="flex items-center gap-2 rounded px-0.5 py-1 text-[13px] text-soft"
              >
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-faint" />
                <span className="min-w-0 flex-1 truncate">{cap.capId}</span>
                <span className="shrink-0 font-mono text-[10px] text-faint">
                  {cap.latencyTier}
                </span>
              </li>
            ))}
          </ul>
        ))}
    </div>
  );
}
