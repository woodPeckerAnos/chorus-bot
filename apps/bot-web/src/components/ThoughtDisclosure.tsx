import { ChevronDown, ChevronRight, Sparkles } from "lucide-react";
import { useState } from "react";

interface ThoughtDisclosureProps {
  readonly text: string;
  readonly streaming: boolean;
}

/**
 * 思维链折叠条（thought_delta 专用）：
 * 默认折叠为低密度微状态指示条，与下方正文 speech_delta 气泡严格视觉隔离；
 * 展开后以等宽静音文字只读呈现思考轨迹。
 */
export function ThoughtDisclosure({ text, streaming }: ThoughtDisclosureProps) {
  const [open, setOpen] = useState(false);
  if (text.trim().length === 0) return null;

  return (
    <div className="mb-2 w-full rounded-chip border border-line bg-chip-soft/90 text-[12px] text-soft">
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
        <span className="font-medium">{streaming ? "Thinking…" : "Thought process"}</span>
        <span className="ml-auto font-mono text-[11px] tabular-nums text-muted">
          {text.length} chars
        </span>
      </button>
      {open && (
        <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-words border-t border-line px-3 py-2 font-mono text-[11px] leading-[1.55] text-soft">
          {text}
        </pre>
      )}
    </div>
  );
}
