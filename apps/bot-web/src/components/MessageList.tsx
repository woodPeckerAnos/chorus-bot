import { useEffect, useRef } from "react";
import { useStore } from "../store";
import { MicroLabels } from "./MicroLabels";

function formatTime(at: number | undefined): string | null {
  if (at === undefined) return null;
  return new Date(at).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/** 主对话消息流：用户右置暖白气泡、Bot 左置头像 + 白卡气泡。 */
export function MessageList() {
  const { state } = useStore();
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "instant", block: "end" });
  }, [state.messages]);

  if (state.messages.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <div className="text-center">
          <img
            src="/assets/bot-avatar.png"
            alt=""
            className="mx-auto h-14 w-14 rounded-full object-cover opacity-90"
          />
          <p className="mt-3 text-[13px] text-muted">
            向 chorus-bot 说点什么，观察双速内核如何接话。
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-[760px] flex-col gap-6 px-12 pb-6 pt-8">
        {state.messages.map((message) =>
          message.role === "user" ? (
            <div key={message.id} className="flex justify-end">
              <div className="max-w-[66%] rounded-bubble border border-line bg-user-bubble px-5 pb-3 pt-4">
                <p className="whitespace-pre-wrap text-[14px] leading-[1.6] text-ink">
                  {message.text}
                </p>
                {formatTime(message.at) !== null && (
                  <p className="mt-2 text-right text-[11px] text-muted">
                    {formatTime(message.at)}
                  </p>
                )}
              </div>
            </div>
          ) : (
            <div key={message.id} className="flex items-start gap-3">
              <img
                src="/assets/bot-avatar.png"
                alt=""
                className="mt-1 h-8 w-8 shrink-0 rounded-full object-cover"
              />
              <div className="flex min-w-0 max-w-[74%] flex-col items-start">
                <div className="whitespace-pre-wrap rounded-bubble border border-line-card bg-surface px-[22px] py-[18px] text-[14px] leading-[1.6] text-ink shadow-bubble">
                  {message.text}
                  {message.streaming && (
                    <span className="ml-0.5 inline-block animate-pulse text-aegean">▍</span>
                  )}
                  {message.wasInterrupted === true && (
                    <span className="ml-2 rounded-chip border border-terra-border bg-terra-bg px-2 py-px align-middle text-[11px] text-terra-text">
                      已截断
                    </span>
                  )}
                </div>
                <MicroLabels turnId={message.turnId} />
              </div>
            </div>
          ),
        )}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
