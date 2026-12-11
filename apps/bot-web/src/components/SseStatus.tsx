import { useStore } from "../store";

const APP_VERSION = "v1.0.4";

/** 页脚 56px：SSE 长连接胶囊（橄榄绿 = Connected）+ 版本号。 */
export function SseStatus() {
  const { state } = useStore();
  return (
    <footer className="flex h-[56px] shrink-0 items-center gap-2 border-t border-line px-4">
      <span
        className="inline-flex items-center gap-1.5 rounded-full border border-line-input bg-sse-pill-bg px-3 py-[5px] text-[12px] text-sse-pill-text"
        title={state.sseConnected ? "SSE 长连接正常" : "SSE 断线，自动重连中"}
      >
        <span
          className={`h-[7px] w-[7px] rounded-full ${
            state.sseConnected ? "bg-sage" : "animate-pulse bg-terra"
          }`}
        />
        {state.sseConnected ? "SSE Connected" : "SSE 重连中…"}
      </span>
      {state.llmConfigured === false && (
        <span
          className="rounded-full border border-gold-border bg-gold-bg px-2 py-px text-[10px] font-semibold text-gold-text"
          title="未检测到 LLM API Key，对话请求会失败"
        >
          NO KEY
        </span>
      )}
      <span className="ml-auto font-mono text-[11px] text-version">{APP_VERSION}</span>
    </footer>
  );
}
