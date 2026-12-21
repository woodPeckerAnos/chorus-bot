import { PanelRight } from "lucide-react";
import { useStore } from "../store";
import { Composer } from "./Composer";
import { InteractionCard } from "./InteractionCard";
import { MessageList } from "./MessageList";

interface ChatStageProps {
  readonly inspectorOpen: boolean;
  readonly onOpenInspector: () => void;
}

/** 中栏：主对话舞台 + 顶栏轻量遥测（MindState 版本号 / 本轮 TTFT）。 */
export function ChatStage({ inspectorOpen, onOpenInspector }: ChatStageProps) {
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
          alt=""
          className="h-[34px] w-[34px] shrink-0 object-contain"
        />
        <span className="min-w-0 flex-1 truncate text-[16px] font-semibold leading-[1.3] tracking-[-0.01em] text-ink">
          {state.activeSessionId ?? "…"}
        </span>
        {state.llmConfigured === false && (
          <span
            className="shrink-0 whitespace-nowrap rounded-full border border-gold-border bg-gold-bg px-3 py-[5px] text-[12px] font-medium leading-[1.2] text-gold-text"
            title="No LLM API key detected — chat requests will fail"
          >
            NO LLM KEY
          </span>
        )}
        {!inspectorOpen && (
          <button
            type="button"
            onClick={onOpenInspector}
            className="shrink-0 rounded p-1.5 text-metric-text transition-colors hover:bg-chip-soft hover:text-ink"
            title="Open Kernel Inspector"
          >
            <PanelRight size={16} strokeWidth={1.8} />
          </button>
        )}
        {state.mindState !== null && (
          <span
            className="shrink-0 rounded-full border border-line-pill bg-surface px-3 py-[5px] text-[12px] leading-[1.2] text-soft"
            title={`MindState updated at ${new Date(state.mindState.updatedAt).toLocaleTimeString("en-US", { hour12: true })}`}
          >
            MindState v{state.mindState.stateVersion}
          </span>
        )}
        {latestTelemetry?.ttftMs != null && (
          <span className="shrink-0 rounded-full bg-aegean px-[13px] py-[5px] text-[12px] font-semibold leading-[1.2] text-white">
            TTFT {latestTelemetry.ttftMs}ms
          </span>
        )}
      </header>
      <MessageList />
      <InteractionCard />
      <Composer />
    </main>
  );
}
