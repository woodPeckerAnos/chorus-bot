import { useStore } from "../store";

/** 左下角 SSE 长连接指示灯：绿 = Connected，红闪 = 重连中。 */
export function SseStatus() {
  const { state } = useStore();
  return (
    <footer className="flex items-center gap-2 border-t border-line px-4 py-2.5">
      <span
        className={`h-1.5 w-1.5 rounded-full ${
          state.sseConnected ? "bg-olive" : "animate-pulse bg-terracotta"
        }`}
      />
      <span className="text-[11px] text-ink-soft">
        {state.sseConnected ? "SSE Connected" : "SSE 重连中…"}
      </span>
      {state.llmConfigured === false && (
        <span
          className="ml-auto rounded-full border border-gold/40 bg-gold-soft px-1.5 py-px text-[10px] text-gold"
          title="未检测到 LLM API Key，对话请求会失败"
        >
          NO LLM KEY
        </span>
      )}
    </footer>
  );
}
