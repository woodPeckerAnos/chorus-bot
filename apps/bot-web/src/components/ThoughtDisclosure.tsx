import { ChevronDown, ChevronRight, Sparkles } from "lucide-react";
import { useState } from "react";

interface ThoughtDisclosureProps {
  readonly text: string;
  readonly streaming: boolean;
  /** 当前气泡是否已开始收到正文 speech.chunk；用于非推理模型开播正文后隐藏空的 Thinking… 占位。 */
  readonly hasSpeech?: boolean;
}

/**
 * 思维链折叠条（thought_delta 专用）：
 * - 思考中（streaming=true）：即使尚未吐出首个正文字符也立即呈现带呼吸动态的 `Thinking…` 条，
 *   支持随时点击展开实时查看流式推理轨迹；
 * - 结束后（streaming=false）：静默收敛为 `Thought process · N chars` 折叠摘要；
 * - 若整轮从未产出思考内容且已进入正文或结束，自动隐藏避免噪音。
 */
export function ThoughtDisclosure({ text, streaming, hasSpeech = false }: ThoughtDisclosureProps) {
  const [open, setOpen] = useState(false);
  const hasThoughtText = text.trim().length > 0;
  // 无真实思考内容（如 --think off 或尚未收到 thought.delta）时不渲染空的 Thought process / Thinking… 折叠条。
  if (!hasThoughtText) return null;
  void hasSpeech;

  return (
    <div
      data-testid="thought-disclosure"
      data-streaming={streaming ? "true" : "false"}
      className={`mb-2 w-full rounded-chip border text-[12px] text-soft transition-colors ${
        streaming ? "border-aegean-border bg-aegean-bg/45" : "border-line bg-chip-soft/90"
      }`}
    >
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left transition-colors hover:text-ink"
      >
        {open ? (
          <ChevronDown size={13} strokeWidth={2} className="shrink-0 text-muted" />
        ) : (
          <ChevronRight size={13} strokeWidth={2} className="shrink-0 text-muted" />
        )}
        <Sparkles
          size={12}
          strokeWidth={1.8}
          className={`shrink-0 ${streaming ? "animate-pulse text-aegean" : "text-muted"}`}
        />
        {streaming ? (
          <>
            <span className="animate-pulse font-medium text-aegean">Thinking…</span>
            <span className="ml-auto font-mono text-[11px] tabular-nums text-muted">
              {hasThoughtText ? `${text.length} chars` : "streaming"}
            </span>
          </>
        ) : (
          <span className="font-medium text-soft">
            Thought process ·{" "}
            <span className="font-mono text-[11px] tabular-nums text-muted">
              {text.length} chars
            </span>
          </span>
        )}
      </button>
      {open && (
        <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-words border-t border-line px-3 py-2 font-mono text-[11px] leading-[1.55] text-soft">
          {hasThoughtText ? text : "正在思考中，等待推理流输出…"}
        </pre>
      )}
    </div>
  );
}
