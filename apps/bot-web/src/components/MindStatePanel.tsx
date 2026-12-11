import { useStore } from "../store";
import type { SparkUrgency } from "../types";

const URGENCY_STYLE: Record<SparkUrgency, string> = {
  OPPORTUNISTIC: "border-line bg-chip-soft text-soft",
  IDLE_PUSH: "border-gold-border bg-gold-bg text-gold-text",
  INTERRUPT: "border-terra-border bg-terra-bg text-terra-text",
};

function SubHeading({ children }: { children: string }) {
  return <h4 className="mb-1.5 text-[12px] font-medium text-metric-text">{children}</h4>;
}

function Chip({ children, title }: { children: string; title?: string }) {
  return (
    <span
      title={title ?? children}
      className="inline-block max-w-full truncate rounded-chip border border-line bg-chip-soft px-[10px] py-[5px] text-[12px] text-body"
    >
      {children}
    </span>
  );
}

/** MindState 投影卡片：热记忆 / Pending Sparks / 已验证事实 / 直通槽位。 */
export function MindStatePanel() {
  const { state } = useStore();
  const mindState = state.mindState;

  return (
    <section className="rounded-card border border-line-card bg-surface p-[16px_18px] shadow-card">
      <div className="flex items-baseline gap-2">
        <h3 className="text-[13px] font-semibold leading-[1.35]">MindState 投影</h3>
        {mindState !== null && (
          <span className="ml-auto font-mono text-[10px] text-muted">
            v{mindState.stateVersion} ·{" "}
            {new Date(mindState.updatedAt).toLocaleTimeString("zh-CN", { hour12: false })}
          </span>
        )}
      </div>

      {mindState === null ? (
        <p className="mt-2 text-[12px] text-muted">尚未加载</p>
      ) : (
        <div className="mt-3 space-y-4">
          <div>
            <SubHeading>{`Pending Sparks（${mindState.pendingSparks.length}）`}</SubHeading>
            {mindState.pendingSparks.length === 0 ? (
              <p className="text-[12px] text-faint">队列空</p>
            ) : (
              <ul className="space-y-2">
                {mindState.pendingSparks.map((spark) => (
                  <li key={spark.sparkId}>
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`rounded-chip border px-2 py-px text-[11px] font-semibold ${URGENCY_STYLE[spark.urgency]}`}
                      >
                        {spark.urgency}
                      </span>
                      <span className="font-mono text-[10px] text-muted">{spark.capId}</span>
                    </div>
                    <p className="mt-1 line-clamp-3 text-[12px] leading-relaxed text-body">
                      {spark.summary}
                    </p>
                    {spark.artifactUrl !== undefined && (
                      <a
                        href={spark.artifactUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="mt-0.5 inline-block font-mono text-[10px] text-aegean hover:underline"
                      >
                        {spark.artifactUrl}
                      </a>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div>
            <SubHeading>{`热记忆召回（${mindState.recalledMemories.length}）`}</SubHeading>
            {mindState.recalledMemories.length === 0 ? (
              <p className="text-[12px] text-faint">本轮无召回</p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {mindState.recalledMemories.slice(0, 8).map((memory, index) => (
                  <Chip key={index}>{memory}</Chip>
                ))}
                {mindState.recalledMemories.length > 8 && (
                  <Chip>{`…共 ${mindState.recalledMemories.length} 条`}</Chip>
                )}
              </div>
            )}
          </div>

          <div>
            <SubHeading>{`已验证事实（${mindState.verifiedFacts.length}）`}</SubHeading>
            {mindState.verifiedFacts.length === 0 ? (
              <p className="text-[12px] text-faint">暂无</p>
            ) : (
              <div className="flex flex-col items-start gap-1.5">
                {mindState.verifiedFacts.slice(-5).map((fact, index) => (
                  <Chip key={index}>{fact}</Chip>
                ))}
              </div>
            )}
          </div>

          {Object.keys(mindState.passthroughSlots).length > 0 && (
            <div>
              <SubHeading>直通槽位</SubHeading>
              <dl className="space-y-1 font-mono text-[11px]">
                {Object.entries(mindState.passthroughSlots).map(([name, value]) => (
                  <div key={name} className="flex gap-2">
                    <dt className="shrink-0 text-muted">{name}</dt>
                    <dd className="min-w-0 truncate text-body">{value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
