import { FileText, Image as ImageIcon, Info, MapPin, ShieldAlert } from "lucide-react";
import { useEffect, useRef } from "react";
import { extractEnvelopeBadges, resolveUserBubbleDisplayText } from "../lib/context-feed";
import { findSilentSettledNotice } from "../store/messages";
import { useStore } from "../store";
import { ArtifactPreview } from "./ArtifactPreview";
import { MarkdownContent } from "./MarkdownContent";
import { MicroLabels } from "./MicroLabels";
import { ThoughtDisclosure } from "./ThoughtDisclosure";

/** 气泡时间戳：10:24:15 AM */
function formatClock(at: number | undefined): string | null {
  if (at === undefined || Number.isNaN(at)) return null;
  return new Date(at).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });
}

/** 主对话消息流：用户右置暖白气泡、Bot 左置头像 + 白卡气泡。 */
export function MessageList() {
  const { state } = useStore();
  const bottomRef = useRef<HTMLDivElement>(null);
  const silentSettledNotice = findSilentSettledNotice(
    state.events,
    state.messages,
    state.turnErrors,
    state.failureNotices,
  );
  const activeProgress = state.executiveProgress;
  const hasStreamingBotBubble = state.messages.some(
    (message) => message.role === "bot" && message.streaming,
  );
  // 发送后 500ms 内主循环一旦唤醒且尚未开启独立 Talker 流，立即渲染实时进度占位气泡。
  const showStandaloneProgressBubble =
    activeProgress !== null && activeProgress.status === "ACTIVE" && !hasStreamingBotBubble;

  useEffect(() => {
    if (state.messages.length === 0 && !showStandaloneProgressBubble) return;
    bottomRef.current?.scrollIntoView({ behavior: "instant", block: "end" });
  }, [
    state.messages,
    showStandaloneProgressBubble,
    activeProgress?.label,
    silentSettledNotice?.turnId,
  ]);

  if (state.messages.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <div className="text-center">
          <img
            src="/assets/bot-avatar.png"
            alt=""
            className="mx-auto h-14 w-14 object-contain opacity-90"
          />
          <p className="mt-3 text-[13px] text-muted">
            Send a message to watch the event-driven executive loop respond.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-[760px] flex-col gap-6 px-12 pb-6 pt-8">
        {state.messages.map((message) => {
          if (message.role === "user") {
            const clock = formatClock(message.at);
            const quarantined = message.visibility === "quarantined";
            const contextBadges = extractEnvelopeBadges(message.inputEnvelope);
            const bubbleDisplay = resolveUserBubbleDisplayText(message);
            return (
              <div key={message.id} className="flex justify-end">
                <div className="flex max-w-[66%] flex-col items-end gap-1.5">
                  {contextBadges.length > 0 && (
                    <div className="flex flex-wrap justify-end gap-1">
                      {contextBadges.map((badge, idx) => (
                        <span
                          // biome-ignore lint/suspicious/noArrayIndexKey: 徽章由只读 InputEnvelope 派生。
                          key={`${message.id}:ctx:${idx}`}
                          title={badge.detail}
                          className={`inline-flex items-center gap-1 rounded-chip border px-2 py-0.5 text-[11px] font-medium ${
                            badge.kind === "thread_log"
                              ? "border-gold-border bg-gold-bg text-gold-text"
                              : badge.kind === "media"
                                ? "border-aegean-border bg-aegean-bg text-aegean"
                                : "border-sage-border bg-sage-bg text-sage-text"
                          }`}
                        >
                          {badge.kind === "thread_log" ? (
                            <FileText size={11} strokeWidth={2} />
                          ) : badge.kind === "media" ? (
                            <ImageIcon size={11} strokeWidth={2} />
                          ) : (
                            <MapPin size={11} strokeWidth={2} />
                          )}
                          <span className="max-w-[180px] truncate">{badge.label}</span>
                        </span>
                      ))}
                    </div>
                  )}
                  <div
                    className={`w-full rounded-bubble border px-5 pb-3 pt-4 ${
                      quarantined
                        ? "border-gold-border bg-gold-bg/50 opacity-85"
                        : "border-line bg-user-bubble"
                    }`}
                  >
                    {quarantined && (
                      <div
                        className="mb-1.5 inline-flex items-center gap-1 rounded-chip border border-gold-border bg-gold-bg px-2 py-0.5 text-[11px] font-medium text-gold-text"
                        title={`隔离原因：${message.quarantineReason ?? "SAFETY_POLICY"}`}
                      >
                        <ShieldAlert size={12} strokeWidth={2} />
                        已隔离（不再进入模型上下文）
                      </div>
                    )}
                    {bubbleDisplay.text.length > 0 ? (
                      <p className="whitespace-pre-wrap text-[14px] leading-[1.6] text-ink">
                        {bubbleDisplay.text}
                      </p>
                    ) : (
                      <p className="text-[13px] italic text-muted">
                        {bubbleDisplay.mutedFallback ?? "已附带情景上下文"}
                      </p>
                    )}
                    {clock !== null && (
                      <p className="mt-2 text-right text-[11px] leading-[1.2] text-muted">
                        {clock}
                      </p>
                    )}
                  </div>
                </div>
              </div>
            );
          }
          const empty = message.text.length === 0 && !message.streaming;
          const quarantined = message.visibility === "quarantined";
          // 严格按单条气泡的 utteranceId（或 utterance.begin 前的临时 stepId）读取独立思考流，
          // 严禁按 turnId 回查，彻底避免同 turnId 多气泡合并复显同一 Thought process。
          const thought =
            message.utteranceId !== undefined
              ? state.thoughtsByUtterance[message.utteranceId]
              : message.stepId !== undefined
                ? state.pendingThoughtsByStep[message.stepId]
                : undefined;
          const hasThought = thought !== undefined && thought.text.trim().length > 0;
          // 空气泡的成因优先显示后端推来的真实失败原因，而不是误导性的 truncated。
          const failure =
            message.turnId === undefined
              ? undefined
              : state.turnErrors.find(
                  (error) =>
                    error.turnId === message.turnId &&
                    (error.stage === "speech" || error.stage === "executive"),
                );
          const taxonomyNotice =
            message.turnId === undefined
              ? undefined
              : state.failureNotices.find((notice) => notice.turnId === message.turnId);
          // 彻底消除 No speech delivered 空壳：既无正文也无错误/隔离说明的空结束气泡静默跳过。
          if (empty && !quarantined && taxonomyNotice === undefined && failure === undefined) {
            return null;
          }
          const progressLabel =
            message.streaming && activeProgress !== null && activeProgress.status === "ACTIVE"
              ? activeProgress.label
              : "正在整理回复…";
          return (
            <div key={message.id} className="flex items-start gap-3">
              <img
                src="/assets/bot-avatar.png"
                alt=""
                className="mt-1 h-8 w-8 shrink-0 object-contain"
              />
              <div className="flex min-w-0 max-w-[74%] flex-col items-start">
                {hasThought && (
                  <ThoughtDisclosure
                    text={thought.text}
                    streaming={thought.streaming}
                    hasSpeech={message.text.length > 0}
                  />
                )}
                <div
                  className={`rounded-bubble border px-[22px] py-[18px] text-[14px] leading-[1.6] text-ink shadow-bubble ${
                    quarantined ? "border-gold-border bg-gold-bg/40" : "border-line-card bg-surface"
                  }`}
                >
                  {quarantined && (
                    <div
                      className="mb-2 inline-flex items-center gap-1 rounded-chip border border-gold-border bg-gold-bg px-2 py-0.5 text-[11px] font-medium text-gold-text"
                      title={`隔离原因：${message.quarantineReason ?? "OUTPUT_BLOCKED"}`}
                    >
                      <ShieldAlert size={12} strokeWidth={2} />
                      已触发安全策略隔离（半截内容未写入对话上下文）
                    </div>
                  )}
                  {empty ? (
                    taxonomyNotice !== undefined ? (
                      <p className="text-[13px] text-soft">{taxonomyNotice.userHint}</p>
                    ) : failure !== undefined ? (
                      <div className="text-terra-text">
                        <p className="font-medium">Reply failed: {failure.message}</p>
                        {failure.detail !== undefined && (
                          <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.5] text-muted">
                            {failure.detail}
                          </pre>
                        )}
                      </div>
                    ) : null
                  ) : message.streaming && message.text.length === 0 ? (
                    <p
                      data-testid="live-loop-progress"
                      className="flex items-center gap-2 text-[13px] text-muted"
                    >
                      <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-aegean" />
                      <span>{progressLabel}</span>
                      <span className="inline-block animate-pulse text-aegean">▍</span>
                    </p>
                  ) : (
                    <MarkdownContent content={message.text} streaming={message.streaming} />
                  )}
                  {/* 一个字都没送达时不是“被截断”而是生成失败；truncated 只标注真实截断。 */}
                  {message.wasInterrupted === true && !empty && (
                    <span className="mt-2 inline-block rounded-chip border border-terra-border bg-terra-bg px-2 py-px align-middle text-[11px] text-terra-text">
                      truncated
                    </span>
                  )}
                  {/* 本条回复消费的 Spark 产物：图片直出，其余退化为链接。 */}
                  {(
                    message.artifactUrls ??
                    (message.artifactUrl === undefined ? [] : [message.artifactUrl])
                  ).map((url) => (
                    <ArtifactPreview key={url} url={url} fallback="link" />
                  ))}
                </div>
                <MicroLabels turnId={message.turnId} />
              </div>
            </div>
          );
        })}
        {showStandaloneProgressBubble && (
          <div className="flex items-start gap-3" data-testid="live-loop-progress-bubble">
            <img
              src="/assets/bot-avatar.png"
              alt=""
              className="mt-1 h-8 w-8 shrink-0 object-contain"
            />
            <div className="rounded-bubble border border-line-card bg-surface px-[22px] py-[14px] text-[13px] text-muted shadow-bubble">
              <div className="flex items-center gap-2" data-testid="live-loop-progress">
                <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-aegean" />
                <span className="font-medium text-soft">{activeProgress.label}</span>
                {activeProgress.step > 0 && (
                  <span className="font-mono text-[11px] text-muted">
                    step {activeProgress.step}/{activeProgress.maxStepsPerWake}
                  </span>
                )}
              </div>
            </div>
          </div>
        )}
        {silentSettledNotice !== null && (
          <div
            data-testid="silent-settled-notice"
            className="mx-auto flex items-center gap-2 rounded-full border border-line bg-chip-soft px-3.5 py-1.5 text-[12px] text-soft"
          >
            <Info size={13} strokeWidth={1.8} className="shrink-0 text-muted" />
            <span>本回合已静默结束（未触发发言 · {silentSettledNotice.reason}）</span>
          </div>
        )}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
