import { useStore } from "../store";
import { Composer } from "./Composer";
import { MessageList } from "./MessageList";

/** 中栏：主对话舞台 + 顶栏轻量遥测（MindState 版本号 / 本轮 TTFT）。 */
export function ChatStage() {
  const { state } = useStore();

  // 顶栏 TTFT 取最近一次已出声的 turn。
  const latestTelemetry = (() => {
    for (let i = state.messages.length - 1; i >= 0; i -= 1) {
      const message = state.messages[i];
      if (message?.role === "bot" && message.turnId !== undefined) {
        const telemetry = state.telemetryByTurn[message.turnId];
        if (telemetry !== undefined) return telemetry;
      }
    }
    return undefined;
  })();

  return (
    <main className="flex h-full min-w-0 flex-col">
      <header className="flex items-center gap-2 border-b border-line bg-canvas px-5 py-2.5">
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
          {state.activeSessionId ?? "…"}
        </span>
        {state.mindState !== null && (
          <span className="rounded-full border border-line bg-card px-2 py-0.5 font-mono text-[11px] text-ink-soft">
            MindState v{state.mindState.stateVersion}
          </span>
        )}
        {latestTelemetry?.ttftMs != null && (
          <span className="rounded-full border border-aegean/40 bg-aegean-soft px-2 py-0.5 font-mono text-[11px] text-aegean">
            TTFT {latestTelemetry.ttftMs}ms
          </span>
        )}
      </header>
      <MessageList />
      <Composer />
    </main>
  );
}
