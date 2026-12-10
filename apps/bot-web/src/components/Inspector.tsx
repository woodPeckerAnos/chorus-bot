import { EventLogPanel } from "./EventLogPanel";
import { MindStatePanel } from "./MindStatePanel";
import { StanceLatencyBar } from "./StanceLatencyBar";
import { WorkerList } from "./WorkerList";

/** 右栏：Kernel Inspector 内核透视面板。 */
export function Inspector() {
  return (
    <aside className="flex h-full min-h-0 flex-col border-l border-line bg-canvas">
      <header className="border-b border-line px-4 py-3 text-[13px] font-medium">
        Kernel Inspector
      </header>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-3 py-3">
        <StanceLatencyBar />
        <WorkerList />
        <MindStatePanel />
        <EventLogPanel />
      </div>
    </aside>
  );
}
