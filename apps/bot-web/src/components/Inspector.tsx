import { ExternalLink, Maximize2, Minimize2, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useStore } from "../store";
import { EventLogPanel } from "./EventLogPanel";
import { ExecutiveLoopPanel } from "./ExecutiveLoopPanel";
import { ExtensionsPanel } from "./ExtensionsPanel";
import { MindStatePanel } from "./MindStatePanel";
import { WorkerList } from "./WorkerList";

type Tab = "mindstate" | "workers" | "eventlog" | "extensions";

const TABS: readonly { id: Tab; label: string }[] = [
  { id: "mindstate", label: "MindState" },
  { id: "workers", label: "Jobs" },
  { id: "eventlog", label: "EventLog" },
  { id: "extensions", label: "Extensions" },
];

interface InspectorProps {
  /** 独立窗口模式（?view=inspector）：只渲染面板本身，宽度占满窗口。 */
  readonly standalone: boolean;
  readonly expanded: boolean;
  readonly onToggleExpand: () => void;
  readonly onClose: () => void;
}

function IconButton({
  title,
  onClick,
  children,
}: {
  title: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className="rounded p-1.5 text-metric-text transition-colors hover:bg-chip-soft hover:text-ink"
    >
      {children}
    </button>
  );
}

/** 右栏（420px）：Kernel Inspector 内核透视面板，三组标签页。 */
export function Inspector({ standalone, expanded, onToggleExpand, onClose }: InspectorProps) {
  const { state } = useStore();
  const [tab, setTab] = useState<Tab>("mindstate");

  const popOut = () => {
    const url = new URL(window.location.href);
    url.searchParams.set("view", "inspector");
    window.open(url.toString(), "chorus-bot-inspector", "width=480,height=920");
  };

  const widthClass = standalone ? "w-full" : expanded ? "w-[600px]" : "w-[420px]";

  return (
    <aside
      className={`flex h-full ${widthClass} shrink-0 flex-col border-l border-line bg-inspector`}
    >
      <header className="flex h-[68px] shrink-0 items-center gap-2 border-b border-line px-[18px]">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[15px] font-semibold leading-[1.3] text-ink">
            Kernel Inspector
          </div>
          <div className="truncate font-mono text-[11px] leading-[1.3] text-muted">
            {state.activeSessionId ?? "—"}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!standalone && (
            <IconButton
              title={expanded ? "Restore inspector width" : "Expand inspector"}
              onClick={onToggleExpand}
            >
              {expanded ? (
                <Minimize2 size={16} strokeWidth={1.8} />
              ) : (
                <Maximize2 size={16} strokeWidth={1.8} />
              )}
            </IconButton>
          )}
          {!standalone && (
            <IconButton title="Open inspector in a new window" onClick={popOut}>
              <ExternalLink size={16} strokeWidth={1.8} />
            </IconButton>
          )}
          <IconButton title={standalone ? "Close window" : "Close inspector"} onClick={onClose}>
            <X size={16} strokeWidth={1.8} />
          </IconButton>
        </div>
      </header>

      <nav className="grid h-[44px] shrink-0 grid-cols-4 border-b border-line">
        {TABS.map((item) => {
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`relative text-[12px] transition-colors ${
                active ? "font-semibold text-ink" : "font-medium text-tab-inactive hover:text-soft"
              }`}
            >
              [{item.label}]
              {active && <span className="absolute inset-x-0 bottom-0 h-[2px] bg-muted" />}
            </button>
          );
        })}
      </nav>

      <div className="min-h-0 flex-1 space-y-[14px] overflow-y-auto p-[18px]">
        {tab === "mindstate" && (
          <>
            <ExecutiveLoopPanel />
            <WorkerList />
            <MindStatePanel />
            <EventLogPanel />
          </>
        )}
        {tab === "workers" && <WorkerList />}
        {tab === "eventlog" && <EventLogPanel />}
        {tab === "extensions" && <ExtensionsPanel />}
      </div>
    </aside>
  );
}
