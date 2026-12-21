import { useEffect, useRef } from "react";
import { shortId } from "../lib/derive";
import { useStore } from "../store";
import type { DomainEvent } from "../types";

function eventDot(event: DomainEvent): string {
  switch (event.type) {
    case "USER_SPOKE":
      return event.visibility === "quarantined" ? "bg-gold" : "bg-sage";
    case "BOT_SPOKE":
      return event.visibility === "quarantined"
        ? "bg-gold"
        : event.wasInterrupted
          ? "bg-terra"
          : "bg-sage";
    case "STANCE_ISSUED":
      return "bg-aegean";
    case "WORKER_UPDATE":
      // DONE 橄榄绿；STEP_CLUE（运行中）/ FAILED / CANCELLED 均为陶土红。
      return event.status === "DONE" ? "bg-sage" : "bg-terra";
    case "PROACTIVE_TRIGGER":
      return "bg-gold";
    case "PRESENCE_UPDATED":
      return event.state === "idle" ? "bg-track-muted" : "bg-gold";
    case "TURN_SETTLED":
      return event.reason === "COMPLETED" ? "bg-sage" : "bg-terra";
    case "FAILURE_NOTICE":
      return event.code === "INPUT_BLOCKED" || event.code === "OUTPUT_BLOCKED"
        ? "bg-gold"
        : "bg-terra";
  }
}

/** 行内摘要（对齐设计稿的短字段）与悬停可见的完整信息。 */
function eventDetail(event: DomainEvent): { detail: string; full: string } {
  switch (event.type) {
    case "USER_SPOKE":
      return { detail: shortId(event.turnId), full: event.text };
    case "BOT_SPOKE": {
      const parts = [shortId(event.turnId)];
      if (event.wasInterrupted) parts.push("[INTERRUPTED]");
      if (event.consumedSparkIds.length > 0) {
        parts.push(`sparks ×${event.consumedSparkIds.length}`);
      }
      return { detail: parts.join(" "), full: event.actualSpokenText };
    }
    case "STANCE_ISSUED": {
      const extras: string[] = [];
      if (event.spawnedActionIds.length > 0) extras.push(`spawn ×${event.spawnedActionIds.length}`);
      if (event.cancelledActionIds.length > 0) {
        extras.push(`cancel ×${event.cancelledActionIds.length}`);
      }
      const detail = `posture: ${event.posture}`;
      return { detail, full: extras.length > 0 ? `${detail} · ${extras.join(" · ")}` : detail };
    }
    case "WORKER_UPDATE": {
      const detail = `${event.capId} [${event.status}]`;
      const code = event.errorCode !== undefined ? ` (${event.errorCode})` : "";
      return { detail, full: `${detail} ${event.summary}${code}` };
    }
    case "PROACTIVE_TRIGGER":
      return { detail: event.source, full: JSON.stringify(event.payload) };
    case "PRESENCE_UPDATED":
      return { detail: `${shortId(event.turnId)} · ${event.state}`, full: event.state };
    case "TURN_SETTLED":
      return {
        detail: `${shortId(event.turnId)} · ${event.reason}`,
        full: `reentries=${event.reentryCount}; recallHops=${event.recallHopCount}; utterances=${event.utterCount}; mind=${event.mindVersion}/${event.lastSpokenMindVersion}`,
      };
    case "FAILURE_NOTICE":
      return {
        detail: `${shortId(event.turnId)} · ${event.code}`,
        full: event.userHint,
      };
  }
}

const MAX_VISIBLE = 200;

/** 追加式领域事件流：mono 行、固定宽度类型列（116px）、语义指示点，按时间正序。 */
export function EventLogPanel() {
  const { state } = useStore();
  const listRef = useRef<HTMLUListElement>(null);
  const visible = state.events.slice(-MAX_VISIBLE);

  // 追加式日志：保持滚动在最新一条。
  useEffect(() => {
    const eventCount = state.events.length;
    if (eventCount === 0) return;
    const list = listRef.current;
    if (list !== null) list.scrollTop = list.scrollHeight;
  }, [state.events.length]);

  return (
    <section className="rounded-card border border-line-card bg-surface px-[18px] py-4 shadow-card">
      <h3 className="text-[13px] font-semibold leading-[1.35] text-ink">EventLog</h3>
      {visible.length === 0 ? (
        <p className="mt-2 text-[12px] text-muted">No domain events yet</p>
      ) : (
        <ul
          ref={listRef}
          className="mt-1.5 max-h-[320px] overflow-y-auto font-mono text-[11px] leading-[1.45]"
        >
          {visible.map((event, index) => {
            const { detail, full } = eventDetail(event);
            return (
              <li
                key={event.eventId}
                className={`flex items-start gap-2 py-[5px] ${
                  index > 0 ? "border-t border-line" : ""
                }`}
              >
                <span className={`mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full ${eventDot(event)}`} />
                <span className="w-[116px] shrink-0 truncate font-semibold text-ink">
                  {event.type}
                </span>
                {/* 详情列允许折行而不是截断：capId + [STATUS] 是排障最关键的信息。 */}
                <span className="min-w-0 flex-1 break-words text-body" title={full}>
                  {detail}
                </span>
                <span className="shrink-0 text-muted">
                  {new Date(event.timestamp).toLocaleTimeString("en-US", {
                    hourCycle: "h23",
                    hour: "2-digit",
                    minute: "2-digit",
                    second: "2-digit",
                  })}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
