import { useState } from "react";
import { EventLogPanel } from "./EventLogPanel";
import { MindStatePanel } from "./MindStatePanel";
import { StanceLatencyBar } from "./StanceLatencyBar";
import { WorkerList } from "./WorkerList";

type Tab = "kernel" | "memory" | "events";

const TABS: readonly { id: Tab; label: string }[] = [
  { id: "kernel", label: "内核" },
  { id: "memory", label: "记忆" },
  { id: "events", label: "事件" },
];

/** 右栏（420px）：Kernel Inspector 内核透视面板，三组标签页。 */
export function Inspector() {
  const [tab, setTab] = useState<Tab>("kernel");
  return (
    <aside className="flex h-full w-[420px] min-w-[360px] shrink-0 flex-col border-l border-line bg-inspector">
      <header className="flex h-[68px] shrink-0 items-center border-b border-line px-[18px]">
        <span className="text-[15px] font-semibold leading-[1.3]">Kernel Inspector</span>
      </header>
      <nav className="grid h-[44px] shrink-0 grid-cols-3 border-b border-line">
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
              [ {item.label} ]
              {active && (
                <span className="absolute inset-x-0 bottom-0 h-[2px] bg-muted" />
              )}
            </button>
          );
        })}
      </nav>
      <div className="min-h-0 flex-1 space-y-[14px] overflow-y-auto p-[18px]">
        {tab === "kernel" && (
          <>
            <StanceLatencyBar />
            <WorkerList />
          </>
        )}
        {tab === "memory" && <MindStatePanel />}
        {tab === "events" && <EventLogPanel />}
      </div>
    </aside>
  );
}
