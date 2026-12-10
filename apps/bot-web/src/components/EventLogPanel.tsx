import { useStore } from "../store";
import type { DomainEvent } from "../types";

function eventTone(event: DomainEvent): string {
  switch (event.type) {
    case "USER_SPOKE":
      return "border-aegean";
    case "BOT_SPOKE":
      return event.wasInterrupted ? "border-terracotta" : "border-olive";
    case "STANCE_ISSUED":
      return event.interruptCurrentSpeech ? "border-terracotta" : "border-gold";
    case "WORKER_UPDATE":
      if (event.status === "DONE") return "border-olive";
      if (event.status === "FAILED" || event.status === "CANCELLED") return "border-terracotta";
      return "border-aegean";
    case "PROACTIVE_TRIGGER":
      return "border-gold";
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

const MAX_VISIBLE = 80;

/** 追加式领域事件流的卡片化呈现，替代原始 JSON 日志。 */
export function EventLogPanel() {
  const { state } = useStore();
  const visible = state.events.slice(-MAX_VISIBLE).reverse();

  return (
    <section>
      <h3 className="mb-1.5 text-[11px] font-medium uppercase tracking-widest text-ink-faint">
        EventLog
      </h3>
      {visible.length === 0 ? (
        <div className="rounded-lg border border-line bg-card px-3 py-2.5 text-xs text-ink-faint">
          暂无领域事件
        </div>
      ) : (
        <ul className="space-y-1">
          {visible.map((event, index) => (
            <li
              key={`${event.seqId ?? "x"}:${index}`}
              className={`rounded-md border border-line border-l-2 bg-card px-2.5 py-1.5 ${eventTone(event)}`}
            >
              <div className="flex items-baseline gap-2">
                <span className="font-mono text-[10px] font-medium text-ink">
                  {event.type}
                </span>
                <span className="ml-auto shrink-0 font-mono text-[10px] text-ink-faint">
                  {event.seqId !== undefined && `#${event.seqId} · `}
                  {new Date(event.timestamp).toLocaleTimeString("zh-CN", { hour12: false })}
                </span>
              </div>
              <p className="mt-0.5 line-clamp-2 break-all text-[11px] leading-relaxed text-ink-soft">
                {eventSummary(event)}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
