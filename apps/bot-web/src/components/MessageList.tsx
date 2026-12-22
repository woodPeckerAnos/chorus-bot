import { FileText, Image as ImageIcon, MapPin, ShieldAlert } from "lucide-react";
import { useEffect, useRef } from "react";
import { extractEnvelopeBadges } from "../lib/context-feed";
import { useStore } from "../store";
import { ArtifactPreview } from "./ArtifactPreview";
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

  useEffect(() => {
    if (state.messages.length === 0) return;
    bottomRef.current?.scrollIntoView({ behavior: "instant", block: "end" });
  }, [state.messages]);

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
            Send a message to watch the dual-speed kernel respond.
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
                    <p className="whitespace-pre-wrap text-[14px] leading-[1.6] text-ink">
                      {message.text}
                    </p>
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
          const paragraphs = message.text.split(/\n{2,}/);
          const empty = message.text.length === 0 && !message.streaming;
          const quarantined = message.visibility === "quarantined";
          const thought =
            message.turnId === undefined ? undefined : state.thoughtsByTurn[message.turnId];
          // 空气泡的成因优先显示后端推来的真实失败原因，而不是误导性的 truncated。
          const failure =
            message.turnId === undefined
              ? undefined
              : state.turnErrors.find(
                  (error) => error.turnId === message.turnId && error.stage === "speech",
                );
          const taxonomyNotice =
            message.turnId === undefined
              ? undefined
              : state.failureNotices.find((notice) => notice.turnId === message.turnId);
          return (
            <div key={message.id} className="flex items-start gap-3">
              <img
                src="/assets/bot-avatar.png"
                alt=""
                className="mt-1 h-8 w-8 shrink-0 object-contain"
              />
              <div className="flex min-w-0 max-w-[74%] flex-col items-start">
                {thought !== undefined && (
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
                    ) : (
                      <p className="italic text-muted">No speech delivered</p>
                    )
                  ) : message.streaming && message.text.length === 0 ? (
                    <p className="flex items-center gap-2 text-[13px] text-muted">
                      <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-aegean" />
                      <span>正在整理回复…</span>
                      <span className="inline-block animate-pulse text-aegean">▍</span>
                    </p>
                  ) : (
                    paragraphs.map((paragraph, index) => (
                      <p
                        // biome-ignore lint/suspicious/noArrayIndexKey: 段落是单条消息内可切片的只读文本，没有独立状态或稳定 ID。
                        key={`${message.id}:${index}`}
                        className={`whitespace-pre-wrap ${index > 0 ? "mt-3" : ""}`}
                      >
                        {paragraph}
                        {message.streaming && index === paragraphs.length - 1 && (
                          <span className="ml-0.5 inline-block animate-pulse text-aegean">▍</span>
                        )}
                      </p>
                    ))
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
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
