import { Mic, Paperclip, Send, Square, Timer } from "lucide-react";
import { useState } from "react";
import { useStore } from "../store";

/** 聚合窗快捷档位：0ms = 每条消息独立成 Turn；900ms = 相邻消息合并（服务端默认）。 */
const COALESCE_OPTIONS = [
  { ms: 0, label: "0ms" },
  { ms: 900, label: "900ms" },
] as const;

const TURN_ERROR_TITLE = {
  step0: "Step 0 fell back to DIRECT",
  speech: "Reply failed",
  ingress: "Turn dispatch failed",
} as const;

/** 底部悬浮胶囊输入区：Mic / 聚合窗开关 / 附件 / 发送（圆角方块），流式期间可一键打断。 */
export function Composer() {
  const { state, send, setCoalesceMs, bargeIn } = useStore();
  const [draft, setDraft] = useState("");
  const anyStreaming = state.messages.some((m) => m.streaming);
  const disabled = state.activeSessionId === null || state.sending;
  const turnError = state.turnError;
  // step0 只是降级、本轮仍会回复（暖金提示）；speech / ingress 都是本轮没有真实回复（陶土红）。
  const turnFailed = turnError !== null && turnError.stage !== "step0";

  const submit = () => {
    const text = draft.trim();
    if (text.length === 0 || disabled) return;
    setDraft("");
    void send(text);
  };

  return (
    <div className="shrink-0 px-6 pb-6">
      {state.sendError !== null && (
        <div className="mx-auto mb-2 max-w-[660px] rounded-card border border-terra-border bg-terra-bg px-3 py-2 text-[12px] text-terra-text">
          {state.sendError}
        </div>
      )}
      {turnError !== null && (
        <div
          className={`mx-auto mb-2 max-w-[660px] rounded-card border px-3 py-2 text-[12px] ${
            turnFailed
              ? "border-terra-border bg-terra-bg text-terra-text"
              : "border-gold-border bg-gold-bg text-gold-text"
          }`}
        >
          <p className="font-medium">
            {TURN_ERROR_TITLE[turnError.stage]}: {turnError.message}
          </p>
          {turnError.detail !== undefined && (
            <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.5] opacity-80">
              {turnError.detail}
            </pre>
          )}
        </div>
      )}
      <div className="mx-auto flex h-[52px] max-w-[660px] items-center gap-2.5 rounded-full border border-line-input bg-surface py-[6px] pl-4 pr-[10px] shadow-composer">
        <Mic size={18} strokeWidth={1.8} className="shrink-0 text-metric-text" />
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder={
            state.activeSessionId === null ? "Connecting…" : "Message chorus-bot..."
          }
          className="min-w-0 flex-1 bg-transparent text-[14px] outline-none placeholder:text-placeholder"
        />
        <div
          role="group"
          aria-label="Input coalescing window"
          title="Coalescing window — messages sent within the window merge into one turn (0ms = every message is its own turn)"
          className="flex shrink-0 items-center gap-1 rounded-full border border-line-input bg-chip-soft p-[2px] text-[11px] leading-[1.2]"
        >
          <Timer size={13} strokeWidth={1.8} className="ml-1.5 shrink-0 text-muted" />
          {COALESCE_OPTIONS.map((option) => {
            const active = state.coalesceMs === option.ms;
            return (
              <button
                key={option.ms}
                type="button"
                aria-pressed={active}
                onClick={() => setCoalesceMs(option.ms)}
                className={`rounded-full px-2 py-[3px] font-medium tabular-nums transition-colors ${
                  active ? "bg-aegean text-white" : "text-metric-text hover:text-ink"
                }`}
              >
                {option.label}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          className="shrink-0 rounded p-1 text-metric-text transition-colors hover:text-soft"
          title="Attach (reserved)"
        >
          <Paperclip size={18} strokeWidth={1.8} />
        </button>
        {anyStreaming && (
          <button
            type="button"
            onClick={() => void bargeIn()}
            className="flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-send border border-terra-border bg-terra-bg text-terra-text transition-colors hover:bg-terra-border"
            title="Interrupt current speech (barge-in)"
          >
            <Square size={14} strokeWidth={2.2} fill="currentColor" />
          </button>
        )}
        <button
          type="button"
          onClick={submit}
          disabled={disabled}
          className="flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-send bg-aegean text-white transition-colors hover:bg-aegean-hover disabled:cursor-not-allowed disabled:opacity-40"
          title="Send"
        >
          <Send size={16} strokeWidth={2} fill="currentColor" />
        </button>
      </div>
    </div>
  );
}
