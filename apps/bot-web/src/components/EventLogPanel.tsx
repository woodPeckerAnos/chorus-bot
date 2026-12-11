import { useStore } from "../store";
import type { DomainEvent } from "../types";

function eventDot(event: DomainEvent): string {
  switch (event.type) {
    case "USER_SPOKE":
      return "bg-aegean";
    case "BOT_SPOKE":
      return event.wasInterrupted ? "bg-terra" : "bg-sage";
    case "STANCE_ISSUED":
      return event.interruptCurrentSpeech ? "bg-terra" : "bg-gold";
    case "WORKER_UPDATE":
      if (event.status === "DONE") return "bg-sage";
      if (event.status === "FAILED" || event.status === "CANCELLED") return "bg-terra";
      return "bg-aegean";
    case "PROACTIVE_TRIGGER":
      return "bg-gold";
  }
}

function eventSummary(event: DomainEvent): string {
  switch (event.type) {
    case "USER_SPOKE":
      return event.text;
    case "BOT_SPOKE":
      return event.actualSpokenText;
    case "STANCE_ISSUED": {
      const parts: string[] = [event.posture];
      if (event.spawnedActionIds.length > 0) parts.push(`spawn ×${event.spawnedActionIds.length}`);
      if (event.cancelledActionIds.length > 0) parts.push(`cancel ×${event.cancelledActionIds.length}`);
      return parts.join(" · ");
    }
    case "WORKER_UPDATE":
      return `${event.capId} ${event.status}：${event.summary}`;
    case "PROACTIVE_TRIGGER":
      return `${event.source} ${JSON.stringify(event.payload)}`;
  }
}

const MAX_VISIBLE = 120;

/** 追加式领域事件流：mono 行、固定宽度类型列（116px）、语义指示点。 */
export function EventLogPanel() {
  const { state } = useStore();
  const visible = state.events.slice(-MAX_VISIBLE).reverse();

  return (
    <section className="rounded-card border border-line-card bg-surface p-[16px_18px] shadow-card">
      <div className="flex items-baseline gap-2">
        <h3 className="text-[13px] font-semibold leading-[1.35]">EventLog</h3>
        <span className="ml-auto font-mono text-[10px] text-muted">
          {state.events.length} events
        </span>
      </div>
      {visible.length === 0 ? (
        <p className="mt-2 text-[12px] text-muted">暂无领域事件</p>
      ) : (
        <ul className="mt-3 space-y-[10px] font-mono text-[11px] leading-[1.45]">
          {visible.map((event, index) => (
            <li key={`${event.seqId ?? "x"}:${index}`} className="flex items-start gap-2">
              <span
                className={`mt-[5px] h-[6px] w-[6px] shrink-0 rounded-full ${eventDot(event)}`}
              />
              <span className="w-[116px] shrink-0 truncate font-semibold text-ink">
                {event.type}
              </span>
              <span className="min-w-0 flex-1 truncate text-soft" title={eventSummary(event)}>
                {eventSummary(event)}
              </span>
              <span className="shrink-0 text-muted">
                {new Date(event.timestamp).toLocaleTimeString("zh-CN", { hour12: false })}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
