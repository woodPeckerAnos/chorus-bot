import { useState } from "react";
import { useStore } from "../store";

/** 底部输入区：Enter 发送，Shift+Enter 换行；流式期间可一键打断当前发声。 */
export function Composer() {
  const { state, send, bargeIn } = useStore();
  const [draft, setDraft] = useState("");
  const anyStreaming = state.messages.some((m) => m.streaming);
  const disabled = state.activeSessionId === null || state.sending;

  const submit = () => {
    const text = draft.trim();
    if (text.length === 0 || disabled) return;
    setDraft("");
    void send(text);
  };

  return (
    <div className="border-t border-line bg-canvas px-6 py-3">
      {state.sendError !== null && (
        <div className="mx-auto mb-2 max-w-2xl rounded-lg border border-terracotta/40 bg-terracotta-soft px-3 py-2 text-xs text-terracotta">
          {state.sendError}
        </div>
      )}
      <div className="mx-auto flex max-w-2xl items-end gap-2">
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          rows={Math.min(6, Math.max(1, draft.split("\n").length))}
          placeholder={
            state.activeSessionId === null ? "正在连接…" : `对 ${state.activeSessionId} 说…`
          }
          className="min-w-0 flex-1 resize-none rounded-xl border border-line bg-card px-3.5 py-2.5 text-[13.5px] leading-relaxed outline-none placeholder:text-ink-faint focus:border-aegean"
        />
        {anyStreaming && (
          <button
            type="button"
            onClick={() => void bargeIn()}
            className="rounded-xl border border-terracotta/50 px-3 py-2.5 text-[13px] font-medium text-terracotta transition-colors hover:bg-terracotta-soft"
            title="打断当前发声（barge-in）"
          >
            打断
          </button>
        )}
        <button
          type="button"
          onClick={submit}
          disabled={disabled || draft.trim().length === 0}
          className="rounded-xl bg-aegean px-4 py-2.5 text-[13px] font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {state.sending ? "…" : "发送"}
        </button>
      </div>
    </div>
  );
}
