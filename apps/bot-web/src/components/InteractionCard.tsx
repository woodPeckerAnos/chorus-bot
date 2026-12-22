import { Check, Clock, ShieldQuestion, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useStore } from "../store";
import type { PendingInteractionRecord } from "../types";

interface FormPropertySpec {
  readonly title?: string;
  readonly description?: string;
  readonly type?: string;
}

function readSchemaProperties(
  schema: Record<string, unknown> | undefined,
): readonly { readonly key: string; readonly label: string; readonly placeholder: string }[] {
  const rawProps = schema?.properties;
  if (typeof rawProps !== "object" || rawProps === null || Array.isArray(rawProps)) {
    return [{ key: "value", label: "输入内容", placeholder: "请输入…" }];
  }
  const entries = Object.entries(rawProps as Record<string, unknown>);
  if (entries.length === 0) {
    return [{ key: "value", label: "输入内容", placeholder: "请输入…" }];
  }
  return entries.map(([key, rawSpec]) => {
    const spec =
      typeof rawSpec === "object" && rawSpec !== null ? (rawSpec as FormPropertySpec) : {};
    return {
      key,
      label: typeof spec.title === "string" && spec.title.length > 0 ? spec.title : key,
      placeholder: typeof spec.description === "string" ? spec.description : `填写 ${key}`,
    };
  });
}

function formatRemaining(expiresAt: number, nowMs: number): string {
  const sec = Math.max(0, Math.ceil((expiresAt - nowMs) / 1_000));
  if (sec >= 60) {
    const min = Math.floor(sec / 60);
    const rem = sec % 60;
    return `${min}m ${rem}s`;
  }
  return `${sec}s`;
}

/**
 * dsh 风格强交互吸顶焦点卡片：
 * 挂起在主视觉区输入框上方，不打断聊天记录排版；支持 confirm / select / form 三种契约形态，
 * 提交后自动调用 interaction.resolve 并平滑收起。
 */
export function InteractionCard() {
  const { state, resolveInteraction } = useStore();
  const active: PendingInteractionRecord | undefined = state.pendingInteractions[0];
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [formValues, setFormValues] = useState<Record<string, string>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  const activeId = active?.interactionId;
  useEffect(() => {
    if (activeId === undefined) return;
    // activeId 切换时立刻对齐当前系统时钟，避免沿用组件首次挂载时的旧时间戳导致首帧倒计时虚高（如 120s 显示成 2m 9s）。
    setNowMs(Date.now());
    setSubmitError(null);
    setFormValues({});
    const timer = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [activeId]);

  if (active === undefined) return null;

  const { payload } = active;
  const queueTotal = state.pendingInteractions.length;
  // 首帧渲染早于 useEffect 触发时，以 active.createdAt 兜底下界，确保首帧倒计时绝不超出初始 TTL。
  const effectiveNow = Math.max(nowMs, active.createdAt);
  const expired = effectiveNow >= active.expiresAt;
  const formFields = payload.kind === "form" ? readSchemaProperties(payload.schema) : [];

  const submit = async (response: unknown) => {
    if (submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await resolveInteraction(active.interactionId, response);
    } catch (error: unknown) {
      setSubmitError(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="shrink-0 px-6 pb-3">
      <div className="mx-auto max-w-[660px] rounded-card border border-aegean-border bg-surface p-4 shadow-composer">
        <div className="flex items-start gap-2.5">
          <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-aegean-bg text-aegean">
            <ShieldQuestion size={14} strokeWidth={2} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h3 className="truncate text-[13px] font-semibold text-ink">{payload.title}</h3>
              <span className="rounded-chip bg-chip-soft px-1.5 py-0.5 font-mono text-[10px] uppercase text-soft">
                {payload.kind}
              </span>
              {queueTotal > 1 && (
                <span
                  data-testid="interaction-queue-count"
                  className="rounded-chip border border-aegean-border bg-aegean-bg px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-aegean"
                >
                  1 / {queueTotal}
                </span>
              )}
              <span
                className={`ml-auto inline-flex items-center gap-1 font-mono text-[11px] tabular-nums ${
                  expired ? "text-terra-text" : "text-muted"
                }`}
              >
                <Clock size={11} strokeWidth={2} />
                {expired ? "已过期" : formatRemaining(active.expiresAt, effectiveNow)}
              </span>
            </div>
            <p className="mt-1 whitespace-pre-wrap text-[13px] leading-[1.5] text-body">
              {payload.prompt}
            </p>
          </div>
        </div>

        {submitError !== null && (
          <p className="mt-2 rounded-chip border border-terra-border bg-terra-bg px-2.5 py-1.5 text-[12px] text-terra-text">
            {submitError}
          </p>
        )}

        {payload.kind === "confirm" && (
          <div className="mt-3 flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={submitting || expired}
              onClick={() => void submit({ confirmed: false })}
              className="inline-flex items-center gap-1 rounded-chip border border-line-input bg-chip-soft px-3 py-1.5 text-[12px] font-medium text-soft transition-colors hover:bg-session-active hover:text-ink disabled:opacity-40"
            >
              <X size={13} strokeWidth={2} />
              取消
            </button>
            <button
              type="button"
              disabled={submitting || expired}
              onClick={() => void submit({ confirmed: true })}
              className="inline-flex items-center gap-1 rounded-chip bg-aegean px-3.5 py-1.5 text-[12px] font-medium text-white transition-colors hover:bg-aegean-hover disabled:opacity-40"
            >
              <Check size={13} strokeWidth={2} />
              确认执行
            </button>
          </div>
        )}

        {payload.kind === "select" && (
          <div className="mt-3 grid gap-1.5">
            {(payload.options ?? []).map((option, idx) => (
              <button
                key={option.id}
                type="button"
                disabled={submitting || expired}
                onClick={() => void submit({ optionId: option.id, label: option.label })}
                className="flex items-start gap-2.5 rounded-chip border border-line bg-canvas px-3 py-2 text-left transition-colors hover:border-aegean-border hover:bg-aegean-bg/50 disabled:opacity-40"
              >
                <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-surface font-mono text-[11px] font-semibold text-aegean">
                  {idx + 1}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] font-medium text-ink">{option.label}</span>
                  {option.description !== undefined && (
                    <span className="block text-[11px] text-muted">{option.description}</span>
                  )}
                </span>
              </button>
            ))}
          </div>
        )}

        {payload.kind === "form" && (
          <form
            className="mt-3 space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              void submit(formValues);
            }}
          >
            {formFields.map((field) => (
              <label key={field.key} className="block">
                <span className="mb-1 block text-[11px] font-medium text-soft">{field.label}</span>
                <input
                  value={formValues[field.key] ?? ""}
                  onChange={(event) =>
                    setFormValues((prev) => ({ ...prev, [field.key]: event.target.value }))
                  }
                  placeholder={field.placeholder}
                  disabled={submitting || expired}
                  className="w-full rounded-chip border border-line-input bg-canvas px-3 py-1.5 text-[13px] text-ink outline-none focus:border-aegean"
                />
              </label>
            ))}
            <div className="flex justify-end pt-1">
              <button
                type="submit"
                disabled={submitting || expired}
                className="rounded-chip bg-aegean px-3.5 py-1.5 text-[12px] font-medium text-white transition-colors hover:bg-aegean-hover disabled:opacity-40"
              >
                提交表单
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
