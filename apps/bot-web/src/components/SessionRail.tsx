import { Plus } from "lucide-react";
import { useState } from "react";
import { useStore } from "../store";
import { CapabilityList } from "./CapabilityList";
import { SseStatus } from "./SseStatus";

/** 左栏（264px）：品牌头 / 调试会话 / MCP Servers / SSE 页脚。 */
export function SessionRail() {
  const { state, activate, createAndActivate } = useStore();
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState("");

  const submitNew = () => {
    const id = draft.trim();
    setCreating(false);
    setDraft("");
    void createAndActivate(id.length > 0 ? id : undefined);
  };

  return (
    <aside className="flex h-full w-[264px] min-w-[240px] shrink-0 flex-col border-r border-line bg-sidebar">
      {/* 品牌头 68px：月桂徽标 + 标题 + DEV 徽标 + 工作区副标题 */}
      <header className="flex h-[68px] shrink-0 items-center gap-2.5 border-b border-line px-4">
        <img
          src="/assets/laurel-emblem.png"
          alt="chorus-bot 月桂徽标"
          className="h-6 w-6 object-contain"
        />
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="text-[16px] font-semibold leading-tight tracking-[-0.015em]">
              chorus-bot
            </span>
            <span className="rounded-full border border-gold-border bg-gold-bg px-2 py-px text-[10px] font-semibold leading-[1.4] text-gold-text">
              DEV
            </span>
          </div>
          <div className="truncate font-mono text-[11px] leading-tight text-muted">
            workspace / dev-studio
          </div>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-[11px] font-semibold uppercase leading-[1.2] tracking-[0.06em] text-muted">
            调试会话
          </h2>
          <button
            type="button"
            onClick={() => setCreating((v) => !v)}
            className="rounded p-0.5 text-muted transition-colors hover:text-aegean"
            title="新建调试会话"
          >
            <Plus size={14} strokeWidth={2} />
          </button>
        </div>

        {creating && (
          <div className="mb-2 flex gap-1.5">
            <input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") submitNew();
                if (e.key === "Escape") setCreating(false);
              }}
              placeholder="会话名（留空自动生成）"
              className="min-w-0 flex-1 rounded-chip border border-line-input bg-surface px-2 py-1 text-[12px] outline-none placeholder:text-placeholder focus:border-aegean"
            />
            <button
              type="button"
              onClick={submitNew}
              className="rounded-chip bg-aegean px-2 py-1 text-[12px] text-white transition-colors hover:bg-aegean-hover"
            >
              创建
            </button>
          </div>
        )}

        <ul className="space-y-0.5">
          {state.sessions.map((session) => {
            const active = session.sessionId === state.activeSessionId;
            return (
              <li key={session.sessionId}>
                <button
                  type="button"
                  onClick={() => activate(session.sessionId)}
                  className={`flex h-[34px] w-full items-center gap-2 rounded-session px-3 text-[13px] transition-colors ${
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

        <h2 className="mb-2 mt-6 text-[11px] font-semibold uppercase leading-[1.2] tracking-[0.06em] text-muted">
          MCP Servers
        </h2>
        <CapabilityList />
      </div>

      <SseStatus />
    </aside>
  );
}
