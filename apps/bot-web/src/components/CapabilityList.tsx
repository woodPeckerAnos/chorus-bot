import { RefreshCw, Server } from "lucide-react";
import { useState } from "react";
import { useStore } from "../store";
import type { CapabilityHealthState, CapabilityInfo } from "../types";

const STATE_STYLE: Record<CapabilityHealthState, { dot: string; badge: string }> = {
  HEALTHY: {
    dot: "bg-sage",
    badge: "border-sage-border bg-sage-bg text-sage-text",
  },
  DEGRADED: {
    dot: "bg-terra",
    badge: "border-terra-border bg-terra-bg text-terra-text",
  },
  DISABLED: {
    dot: "bg-dot-idle",
    badge: "border-line-input bg-chip-soft text-muted",
  },
};

/** 悬停可见的完整信息：路由摘要 / 传输与档位 / 探活结果与工具；只含变量名，不含密钥。 */
function capabilityTitle(cap: CapabilityInfo): string {
  const lines = [
    cap.summaryForRouter,
    `${cap.transportType} · ${cap.latencyTier} · ${cap.defaultPosture}`,
    [
      cap.state,
      cap.enabled ? "enabled" : "disabled",
      cap.latencyMs === undefined ? null : `probe ${cap.latencyMs}ms`,
      cap.lastCheckedAt.length > 0 ? `checked ${cap.lastCheckedAt}` : null,
    ]
      .filter((part): part is string => part !== null)
      .join(" · "),
    cap.exposedTools.length > 0 ? `tools: ${cap.exposedTools.join(", ")}` : null,
    cap.requiredEnvVars.length > 0 ? `env: ${cap.requiredEnvVars.join(", ")}` : null,
    cap.error === undefined ? null : `error: ${cap.error}`,
  ];
  return lines.filter((line): line is string => line !== null && line.length > 0).join("\n");
}

/** MCP Servers 小节：标题 + 重载按钮 + 挂载开关（橄榄绿）；行内为状态点 + 能力名 + 状态徽标。 */
export function CapabilityList() {
  const { state, reloadCapabilities } = useStore();
  const [mounted, setMounted] = useState(true);

  const counts = state.capabilities.reduce(
    (acc, cap) => {
      if (cap.state === "HEALTHY") acc.healthy += 1;
      else if (cap.state === "DEGRADED") acc.degraded += 1;
      else acc.disabled += 1;
      return acc;
    },
    { healthy: 0, degraded: 0, disabled: 0 },
  );
  // 本次重载的错误优先；否则沿用 /api/health 里“最近一次重载失败”的记录。
  const reloadError = state.capabilityReloadError ?? state.capabilitySummary?.reloadError ?? null;
  const lastReloadAt = state.capabilitySummary?.lastReloadAt;
  const reloadTitle = [
    "Re-probe / reload capabilities (POST /api/capabilities/reload)",
    lastReloadAt === undefined || Number.isNaN(Date.parse(lastReloadAt))
      ? "Last reload: —"
      : `Last reload: ${new Date(lastReloadAt).toLocaleTimeString("en-US", { hour12: true })}`,
  ].join("\n");

  return (
    <div>
      <div className="mb-2 flex items-center gap-2">
        <Server size={14} strokeWidth={1.8} className="shrink-0 text-metric-text" />
        <h2 className="text-[11px] font-semibold uppercase leading-[1.2] tracking-[0.06em] text-metric-text">
          MCP Servers
        </h2>
        <button
          type="button"
          onClick={() => void reloadCapabilities()}
          disabled={state.reloadingCapabilities}
          className="ml-auto inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium leading-[1.2] text-muted transition-colors hover:bg-chip-soft hover:text-aegean disabled:cursor-not-allowed disabled:opacity-40"
          title={reloadTitle}
        >
          <RefreshCw
            size={12}
            strokeWidth={2}
            className={state.reloadingCapabilities ? "animate-spin" : ""}
          />
          Reload
        </button>
        <button
          type="button"
          role="switch"
          aria-checked={mounted}
          onClick={() => setMounted((v) => !v)}
          className="relative h-3 w-[26px] shrink-0"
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
      {reloadError !== null && (
        <p
          className="mb-2 break-words rounded-chip border border-terra-border bg-terra-bg px-2 py-1 text-[11px] leading-[1.35] text-terra-text"
          title={reloadError}
        >
          {reloadError}
        </p>
      )}
      {mounted &&
        (state.capabilities.length === 0 ? (
          <p className="text-[12px] text-faint">capabilities.yaml is empty</p>
        ) : (
          <>
            <p className="mb-1 px-3 text-[11px] leading-[1.3] text-muted tabular-nums">
              {counts.healthy} healthy · {counts.degraded} degraded · {counts.disabled} disabled
            </p>
            <ul className="space-y-1">
              {state.capabilities.map((cap) => {
                const style = STATE_STYLE[cap.state];
                return (
                  <li
                    key={cap.capId}
                    title={capabilityTitle(cap)}
                    className="px-3 py-1 text-[13px] leading-[1.4] text-body"
                  >
                    <div className="flex min-h-[22px] items-center gap-2.5">
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${style.dot}`} />
                      <span className="min-w-0 flex-1 truncate">{cap.capId}</span>
                      <span
                        className={`shrink-0 rounded-chip border px-1.5 py-px text-[10px] font-semibold uppercase leading-[1.2] tracking-[0.02em] ${style.badge}`}
                      >
                        {cap.state}
                      </span>
                    </div>
                    {cap.missingEnvVars.length > 0 && (
                      <p
                        className="mt-1 break-words font-mono text-[10px] leading-[1.35] text-terra-text"
                        title={`Missing environment variables: ${cap.missingEnvVars.join(", ")}`}
                      >
                        missing env: {cap.missingEnvVars.join(", ")}
                      </p>
                    )}
                    {cap.error !== undefined && cap.error.length > 0 && (
                      <p
                        className="mt-1 break-words text-[11px] leading-[1.35] text-muted"
                        title={cap.error}
                      >
                        {cap.error}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        ))}
    </div>
  );
}
