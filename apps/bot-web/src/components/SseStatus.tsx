import { useStore } from "../store";

const APP_VERSION = "v1.0.4";

/** 页脚 56px：SSE 长连接胶囊（橄榄绿点 = Connected）+ 版本号。 */
export function SseStatus() {
  const { state } = useStore();
  return (
    <footer className="flex h-[56px] shrink-0 items-center gap-2 border-t border-line px-4">
      <span
        className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-line-input bg-sse-pill-bg px-3 py-[5px] text-[12px] leading-[1.2] text-sse-pill-text"
        title={state.sseConnected ? "SSE stream connected" : "SSE disconnected, reconnecting"}
      >
        <span
          className={`h-[7px] w-[7px] rounded-full ${
            state.sseConnected ? "bg-sage" : "animate-pulse bg-terra"
          }`}
        />
        {state.sseConnected ? "SSE Connected" : "SSE reconnecting…"}
      </span>
      <span className="ml-auto shrink-0 whitespace-nowrap font-mono text-[11px] text-version">
        {APP_VERSION}
      </span>
    </footer>
  );
}
