/**
 * Inspector 顶部 `Executive Loop` 实时控制面卡片（替代旧版 `StanceFrame`）。
 *
 * 实时呈现常驻 Freehand 控制面的核心物理指标：
 * - 当前状态：`ACTIVE`（呼吸脉冲）/ `SLEEP`；
 * - 实时步进阶段文案（如 `思考中…`、`检索记忆中…`、`已派发后台任务 #job_01`）；
 * - Epoch 编号、累计步数与单次唤醒护栏进度（`step / maxStepsPerWake`）；
 * - 当前上下文 Token 估算与上游 Prompt Prefix-Cache 实时命中率（%）。
 */
import { Activity, Moon } from "lucide-react";
import { useStore } from "../store";

export function ExecutiveLoopPanel() {
  const { state } = useStore();
  const exec = state.executiveState;
  const progress = state.executiveProgress;

  const status = progress?.status ?? exec?.status ?? "SLEEP";
  const isActive = status === "ACTIVE";
  const phaseLabel = progress?.label ?? exec?.phaseLabel ?? "休眠中";
  const epochIndex = progress?.epochIndex ?? exec?.epochIndex ?? 0;
  const stepInWake = progress?.step ?? exec?.stepsInCurrentWake ?? 0;
  const maxSteps = progress?.maxStepsPerWake ?? exec?.maxStepsPerWake ?? 8;
  const totalSteps = exec?.totalSteps ?? stepInWake;
  const contextTokens = progress?.contextTokensEst ?? exec?.lastContextTokens ?? 0;
  const cacheRate = progress?.cacheHitRate ?? exec?.cacheHitRate ?? null;
  const activeJobs = progress?.activeJobsCount ?? exec?.activeJobsCount ?? 0;

  return (
    <section
      data-testid="executive-loop-panel"
      className="rounded-card border border-line-card bg-surface px-[18px] py-4 shadow-card"
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="text-[13px] font-semibold leading-[1.35] text-ink">Executive Loop</h3>
          <p className="mt-1 flex flex-wrap gap-x-2 font-mono text-[11px] leading-[1.2] text-muted">
            <span>Epoch #{epochIndex}</span>
            <span>·</span>
            <span>
              Steps: {isActive ? `${stepInWake}/${maxSteps}` : totalSteps}
            </span>
            {activeJobs > 0 && (
              <>
                <span>·</span>
                <span className="text-aegean">{activeJobs} active job(s)</span>
              </>
            )}
          </p>
        </div>
        <span
          data-testid="executive-status-badge"
          className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-semibold leading-[1.2] tracking-[0.02em] ${
            isActive ? "bg-aegean text-white" : "bg-chip-soft text-muted"
          }`}
        >
          {isActive ? (
            <Activity size={12} strokeWidth={2.2} className="animate-pulse" />
          ) : (
            <Moon size={12} strokeWidth={2.2} />
          )}
          {status}
        </span>
      </div>

      <div className="mt-3 flex items-center gap-2 rounded-chip border border-line bg-chip-soft/70 px-3 py-2 text-[12px] text-body">
        <span
          className={`h-2 w-2 shrink-0 rounded-full ${
            isActive ? "animate-pulse bg-aegean" : "bg-faint"
          }`}
        />
        <span className="min-w-0 truncate font-medium">{phaseLabel}</span>
        {progress?.detail !== undefined && progress.detail.length > 0 && (
          <span className="ml-auto max-w-[160px] truncate font-mono text-[11px] text-muted">
            {progress.detail}
          </span>
        )}
      </div>

      <div className="mt-2.5 grid grid-cols-2 gap-2 font-mono text-[11px] text-soft">
        <div className="rounded-chip border border-line bg-surface px-2.5 py-1.5">
          <div className="text-[10px] uppercase tracking-wide text-muted">Context</div>
          <div className="mt-0.5 font-semibold text-ink tabular-nums">
            {contextTokens > 0 ? `${contextTokens.toLocaleString()} tok` : "—"}
          </div>
        </div>
        <div className="rounded-chip border border-line bg-surface px-2.5 py-1.5">
          <div className="text-[10px] uppercase tracking-wide text-muted">Cache Hit Rate</div>
          <div className="mt-0.5 font-semibold text-ink tabular-nums">
            {cacheRate !== null ? `${(cacheRate * 100).toFixed(1)}%` : "—"}
          </div>
        </div>
      </div>
    </section>
  );
}
