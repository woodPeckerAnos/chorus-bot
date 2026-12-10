import { useEffect, useRef } from "react";
import { useStore } from "../store";
import { MicroLabels } from "./MicroLabels";

/** 主对话消息流：用户右置蓝底、Bot 左置白卡，保留真实聊天的呼吸感。 */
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
          <div className="text-2xl text-gold">❦</div>
          <p className="mt-2 text-[13px] text-ink-faint">
            向 chorus-bot 说点什么，观察双速内核如何接话。
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
      <div className="mx-auto flex max-w-2xl flex-col gap-4">
        {state.messages.map((message) =>
          message.role === "user" ? (
            <div key={message.id} className="flex justify-end">
              <div className="max-w-[80%] whitespace-pre-wrap rounded-2xl rounded-br-sm bg-aegean px-3.5 py-2 text-[13.5px] leading-relaxed text-white">
                {message.text}
              </div>
            </div>
          ) : (
            <div key={message.id} className="flex flex-col items-start">
              <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-bl-sm border border-line bg-card px-3.5 py-2 text-[13.5px] leading-relaxed">
                {message.text}
                {message.streaming && (
                  <span className="ml-0.5 inline-block animate-pulse text-aegean">▍</span>
                )}
                {message.wasInterrupted === true && (
                  <span className="ml-2 rounded-full border border-terracotta/40 bg-terracotta-soft px-1.5 py-px align-middle text-[10px] text-terracotta">
                    已截断
                  </span>
                )}
              </div>
              <MicroLabels turnId={message.turnId} />
            </div>
          ),
        )}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
