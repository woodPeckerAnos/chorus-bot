import { Plus, SquareTerminal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useStore } from "../store";
import type { SessionInfo } from "../types";
import { CapabilityList } from "./CapabilityList";
import { SseStatus } from "./SseStatus";

/** 会话项的悬停说明：最近活跃时间。updatedAt 缺失（旧后端）时退回 lastActivity。 */
function lastActiveLabel(session: SessionInfo): string {
  const updated = Date.parse(session.updatedAt);
  const at = Number.isNaN(updated) ? session.lastActivity : updated;
  return Number.isNaN(at)
    ? session.sessionId
    : `Last active ${new Date(at).toLocaleString("en-US", { hour12: true })}`;
}

/** 左栏（264px）：品牌头 / 调试会话 / MCP Servers / SSE 页脚。 */
export function SessionRail() {
  const { state, activate, createAndActivate } = useStore();
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState("");
  const draftInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (creating) draftInputRef.current?.focus();
  }, [creating]);

  const submitNew = () => {
    const id = draft.trim();
    setCreating(false);
    setDraft("");
    void createAndActivate(id.length > 0 ? id : undefined);
  };

  return (
    <aside className="flex h-full w-[264px] shrink-0 flex-col border-r border-line bg-sidebar">
      {/* 品牌头 68px：月桂徽标 + 标题 + DEV 徽标（贴右）+ 工作区副标题 */}
      <header className="flex h-[68px] shrink-0 items-center gap-2.5 border-b border-line px-4">
        <img src="/assets/laurel-emblem.png" alt="" className="h-6 w-6 shrink-0 object-contain" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[16px] font-semibold leading-[1.25] tracking-[-0.015em] text-ink">
            chorus-bot
          </div>
          <div className="truncate font-mono text-[11px] leading-[1.3] text-muted">
            workspace / dev-studio
          </div>
        </div>
        <span className="shrink-0 rounded-full border border-gold-border bg-gold-bg px-2 py-[2px] text-[10px] font-semibold leading-[1.2] text-gold-text">
          DEV
        </span>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-6">
        <div className="mb-3 flex items-center gap-2">
          <SquareTerminal size={14} strokeWidth={1.8} className="shrink-0 text-metric-text" />
          <h2 className="text-[11px] font-semibold uppercase leading-[1.2] tracking-[0.06em] text-metric-text">
            Sessions
          </h2>
          <button
            type="button"
            onClick={() => setCreating((v) => !v)}
            className="ml-auto rounded p-0.5 text-muted transition-colors hover:text-aegean"
            title="New debug session"
          >
            <Plus size={14} strokeWidth={2} />
          </button>
        </div>

        {creating && (
          <div className="mb-2 flex gap-1.5">
            <input
              ref={draftInputRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") submitNew();
                if (e.key === "Escape") setCreating(false);
              }}
              placeholder="Session name (blank = auto)"
              className="min-w-0 flex-1 rounded-chip border border-line-input bg-surface px-2 py-1 text-[12px] outline-none placeholder:text-placeholder focus:border-aegean"
            />
            <button
              type="button"
              onClick={submitNew}
              className="rounded-chip bg-aegean px-2 py-1 text-[12px] text-white transition-colors hover:bg-aegean-hover"
            >
              Create
            </button>
          </div>
        )}

        <ul className="space-y-2">
          {state.sessions.map((session) => {
            const active = session.sessionId === state.activeSessionId;
            return (
              <li key={session.sessionId}>
                <button
                  type="button"
                  onClick={() => activate(session.sessionId)}
                  title={lastActiveLabel(session)}
                  className={`flex h-[34px] w-full items-center gap-2.5 rounded-session px-3 text-[13px] leading-[1.4] transition-colors ${
                    active
                      ? "bg-session-active font-semibold text-ink"
                      : "font-medium text-soft hover:bg-chip-soft hover:text-ink"
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      active ? "bg-muted" : "bg-dot-idle"
                    }`}
                  />
                  <span className="min-w-0 truncate">{session.sessionId}</span>
                </button>
              </li>
            );
          })}
        </ul>

        <div className="mt-6">
          <CapabilityList />
        </div>
      </div>

      <SseStatus />
    </aside>
  );
}
