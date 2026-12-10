import { useState } from "react";
import { useStore } from "../store";
import { CapabilityList } from "./CapabilityList";
import { SseStatus } from "./SseStatus";

/** 左栏：工作区与接入态。会话切换、MCP 挂载指示、SSE 长连接状态。 */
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
    <aside className="flex h-full flex-col border-r border-line bg-canvas">
      <header className="flex items-center gap-2 border-b border-line px-4 py-3">
        <span className="text-[15px] font-semibold tracking-tight">chorus·bot</span>
        <span className="rounded-full border border-gold/40 bg-gold-soft px-1.5 py-px text-[10px] font-medium tracking-wide text-gold">
          ❦ DEV
        </span>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        <div className="mb-1.5 flex items-center justify-between px-1">
          <h2 className="text-[11px] font-medium uppercase tracking-widest text-ink-faint">
            调试会话
          </h2>
          <button
            type="button"
            onClick={() => setCreating((v) => !v)}
            className="rounded px-1 text-[13px] leading-none text-ink-soft hover:text-aegean"
            title="新建调试会话"
          >
            ＋
          </button>
        </div>

        {creating && (
          <div className="mb-2 flex gap-1 px-1">
            <input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") submitNew();
                if (e.key === "Escape") setCreating(false);
              }}
              placeholder="会话名（留空自动生成）"
              className="min-w-0 flex-1 rounded-md border border-line bg-card px-2 py-1 text-xs outline-none placeholder:text-ink-faint focus:border-aegean"
            />
            <button
              type="button"
              onClick={submitNew}
              className="rounded-md bg-aegean px-2 py-1 text-xs text-white hover:opacity-90"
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
                  className={`w-full rounded-md border-l-2 px-2.5 py-1.5 text-left text-[13px] transition-colors ${
                    active
                      ? "border-aegean bg-aegean-soft font-medium text-aegean"
                      : "border-transparent text-ink-soft hover:bg-card hover:text-ink"
                  }`}
                >
                  {session.sessionId}
                </button>
              </li>
            );
          })}
        </ul>

        <h2 className="mb-1.5 mt-5 px-1 text-[11px] font-medium uppercase tracking-widest text-ink-faint">
          MCP Servers
        </h2>
        <CapabilityList />
      </div>

      <SseStatus />
    </aside>
  );
}
