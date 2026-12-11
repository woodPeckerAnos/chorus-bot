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
    <main className="flex h-full min-w-[560px] flex-1 flex-col bg-stage">
      <header className="flex h-[68px] shrink-0 items-center gap-2.5 border-b border-line px-7">
        <img
          src="/assets/bot-avatar.png"
          alt="chorus-bot 头像"
          className="h-[34px] w-[34px] shrink-0 rounded-full object-cover"
        />
        <span className="min-w-0 flex-1 truncate text-[16px] font-semibold leading-[1.3] tracking-[-0.01em]">
          {state.activeSessionId ?? "…"}
        </span>
        {state.mindState !== null && (
          <span
            className="rounded-full border border-line-pill bg-surface px-3 py-[5px] text-[12px] text-soft"
            title={`MindState 更新时间 ${new Date(state.mindState.updatedAt).toLocaleTimeString("zh-CN", { hour12: false })}`}
          >
            MindState v{state.mindState.stateVersion}
          </span>
        )}
        {latestTelemetry?.ttftMs != null && (
          <span className="rounded-full bg-aegean px-[13px] py-[5px] text-[12px] font-semibold text-white">
            TTFT {latestTelemetry.ttftMs}ms
          </span>
        )}
      </header>
      <MessageList />
      <Composer />
    </main>
  );
}
