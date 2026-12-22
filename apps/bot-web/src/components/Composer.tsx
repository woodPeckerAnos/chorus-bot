import { MapPin, Paperclip, RotateCcw, Send, ShieldAlert, Square, Timer, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  buildOutboundMessageFromDraft,
  countFeedAttachments,
  EMPTY_CONTEXT_FEED_DRAFT,
  isLocationOnlyDraft,
  type ContextFeedDraft,
} from "../lib/context-feed";
import { useStore } from "../store";
import type { FailureTaxonomy } from "../types";
import { ContextFeedTray } from "./ContextFeedTray";

/** 聚合窗快捷档位：0ms = 每条消息独立成 Turn；900ms = 相邻消息合并（服务端默认）。 */
const COALESCE_OPTIONS = [
  { ms: 0, label: "0ms" },
  { ms: 900, label: "900ms" },
] as const;

const TURN_ERROR_TITLE = {
  step0: "Step 0 fell back to DIRECT",
  executive: "Executive loop failed",
  speech: "Reply failed",
  ingress: "Turn dispatch failed",
} as const;

const FAILURE_TAXONOMY_LABEL: Record<FailureTaxonomy, string> = {
  INPUT_BLOCKED: "输入触发内容安全策略",
  OUTPUT_BLOCKED: "回复触发内容安全策略",
  UPSTREAM_TRANSIENT: "上游服务暂不可用",
  TOOL_OR_SCHEMA_FAIL: "工具或数据格式校验失败",
};

/** 底部悬浮胶囊输入区：输入框 / 聚合窗开关 / 情景投喂入口 / 发送（圆角方块），流式期间可一键打断。 */
export function Composer() {
  const {
    state,
    send,
    setCoalesceMs,
    bargeIn,
    dismissFailure,
    clearDraftPrefill,
    rephraseLastMessage,
    retryLastMessage,
  } = useStore();
  const [draft, setDraft] = useState("");
  const [trayOpen, setTrayOpen] = useState(false);
  const [feedDraft, setFeedDraft] = useState<ContextFeedDraft>(EMPTY_CONTEXT_FEED_DRAFT);
  const inputRef = useRef<HTMLInputElement>(null);
  const anyStreaming = state.messages.some((m) => m.streaming);
  const disabled = state.activeSessionId === null || state.sending;
  const stagedCount = countFeedAttachments(feedDraft);
  const locationOnly = isLocationOnlyDraft(draft, feedDraft);
  const outboundPreview =
    state.activeSessionId === null
      ? null
      : buildOutboundMessageFromDraft({
          sessionId: state.activeSessionId,
          text: draft,
          draft: feedDraft,
        });
  const canSend = !disabled && outboundPreview?.hasPayload === true;
  const turnError = state.turnError;
  const failureNotice = state.latestFailure;
  // step0 只是降级、本轮仍会回复（暖金提示）；speech / ingress 都是本轮没有真实回复（陶土红）。
  const turnFailed = turnError !== null && turnError.stage !== "step0";
  const activeInteractionId = state.pendingInteractions[0]?.interactionId;

  // 强交互焦点卡片弹出时自动收起已展开的情景投喂栏，防止小视口挤压主聊天区。
  useEffect(() => {
    if (activeInteractionId !== undefined) {
      setTrayOpen(false);
    }
  }, [activeInteractionId]);

  useEffect(() => {
    if (state.draftPrefill === null) return;
    setDraft(state.draftPrefill);
    clearDraftPrefill();
    inputRef.current?.focus();
  }, [state.draftPrefill, clearDraftPrefill]);

  const submit = () => {
    if (disabled || state.activeSessionId === null) return;
    const built = buildOutboundMessageFromDraft({
      sessionId: state.activeSessionId,
      text: draft,
      draft: feedDraft,
    });
    if (!built.hasPayload) return;
    const textToSend = draft.trim();
    setDraft("");
    setFeedDraft(EMPTY_CONTEXT_FEED_DRAFT);
    if (built.parts !== undefined || built.ambient !== undefined) {
      void send(textToSend, {
        ...(built.parts === undefined ? {} : { parts: built.parts }),
        ...(built.ambient === undefined ? {} : { ambient: built.ambient }),
        ...(built.envelopePreview === undefined ? {} : { envelopePreview: built.envelopePreview }),
      });
    } else {
      void send(textToSend);
    }
  };

  return (
    <div className="shrink-0 px-6 pb-6">
      {state.sendError !== null && (
        <div className="mx-auto mb-2 max-w-[660px] rounded-card border border-terra-border bg-terra-bg px-3 py-2 text-[12px] text-terra-text">
          {state.sendError}
        </div>
      )}
      {failureNotice !== null && (
        <div
          className={`mx-auto mb-2 flex max-w-[660px] items-start gap-2.5 rounded-card border px-3.5 py-2.5 text-[12px] ${
            failureNotice.code === "INPUT_BLOCKED" || failureNotice.code === "OUTPUT_BLOCKED"
              ? "border-gold-border bg-gold-bg text-gold-text"
              : "border-terra-border bg-terra-bg text-terra-text"
          }`}
        >
          <ShieldAlert size={15} strokeWidth={2} className="mt-0.5 shrink-0" />
          <div className="min-w-0 flex-1">
            <p className="font-semibold">
              {FAILURE_TAXONOMY_LABEL[failureNotice.code]}（{failureNotice.code}）
            </p>
            <p className="mt-0.5 leading-[1.45] opacity-90">{failureNotice.userHint}</p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {failureNotice.retryable ? (
              <button
                type="button"
                onClick={() => void retryLastMessage()}
                className="inline-flex items-center gap-1 rounded-chip border border-current/25 bg-surface/80 px-2.5 py-1 text-[11px] font-medium transition-colors hover:bg-surface"
              >
                <RotateCcw size={11} strokeWidth={2} />
                一键重试
              </button>
            ) : (
              <button
                type="button"
                onClick={rephraseLastMessage}
                className="rounded-chip border border-current/25 bg-surface/80 px-2.5 py-1 text-[11px] font-medium transition-colors hover:bg-surface"
              >
                换个说法重试
              </button>
            )}
            <button
              type="button"
              onClick={dismissFailure}
              aria-label="关闭失败提示"
              className="rounded p-1 opacity-70 transition-opacity hover:opacity-100"
            >
              <X size={13} strokeWidth={2} />
            </button>
          </div>
        </div>
      )}
      {failureNotice === null && turnError !== null && (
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
      {trayOpen && (
        <ContextFeedTray
          draft={feedDraft}
          onChange={setFeedDraft}
          onFillPrompt={(text) => {
            setDraft(text);
            inputRef.current?.focus();
          }}
          onClose={() => setTrayOpen(false)}
        />
      )}
      {locationOnly && (
        <div
          data-testid="location-only-hint"
          className="mx-auto mb-2 flex max-w-[660px] items-center gap-1.5 rounded-chip border border-sage-border bg-sage-bg/70 px-3 py-1.5 text-[11px] text-sage-text"
        >
          <MapPin size={12} strokeWidth={2} className="shrink-0" />
          <span>
            已勾选位置参考（{feedDraft.locationLabel.trim()}
            ），请再输入文字、添加媒体或聊天记录后发送。
          </span>
        </div>
      )}
      <div className="mx-auto flex h-[52px] max-w-[660px] items-center gap-2.5 rounded-full border border-line-input bg-surface py-[6px] pl-4 pr-[10px] shadow-composer">
        <input
          ref={inputRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder={state.activeSessionId === null ? "Connecting…" : "Message chorus-bot..."}
          className="min-w-0 flex-1 bg-transparent text-[14px] outline-none placeholder:text-placeholder"
        />
        <fieldset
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
        </fieldset>
        <button
          type="button"
          aria-expanded={trayOpen}
          onClick={() => setTrayOpen((prev) => !prev)}
          className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
            trayOpen || stagedCount > 0
              ? "border-aegean-border bg-aegean-bg text-aegean"
              : "border-line-input bg-chip-soft text-metric-text hover:border-aegean-border/70 hover:text-ink"
          }`}
          title="展开/收起情景与多模态投喂栏（thread_log / media / location / 角色卡）"
        >
          <Paperclip size={13} strokeWidth={1.8} />
          <span>情景投喂</span>
          {stagedCount > 0 && (
            <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-aegean px-1 font-mono text-[10px] font-semibold leading-none text-white">
              {stagedCount}
            </span>
          )}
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
          disabled={!canSend}
          className="flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-send bg-aegean text-white transition-colors hover:bg-aegean-hover disabled:cursor-not-allowed disabled:opacity-40"
          title={locationOnly ? "仅勾选环境位置无法发送，请先输入文字或添加媒体/聊天记录" : "Send"}
        >
          <Send size={16} strokeWidth={2} fill="currentColor" />
        </button>
      </div>
    </div>
  );
}
