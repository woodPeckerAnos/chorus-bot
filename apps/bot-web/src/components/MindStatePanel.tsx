import { useStore } from "../store";
import type { SparkUrgency } from "../types";

const URGENCY_STYLE: Record<SparkUrgency, string> = {
  OPPORTUNISTIC: "border-line bg-canvas text-ink-soft",
  IDLE_PUSH: "border-gold/40 bg-gold-soft text-gold",
  INTERRUPT: "border-terracotta/40 bg-terracotta-soft text-terracotta",
};

/** MindState 投影：热记忆 / Pending Sparks / 已验证事实，卡片化只读呈现。 */
export function MindStatePanel() {
  const { state } = useStore();
  const mindState = state.mindState;

  return (
    <section>
      <h3 className="mb-1.5 text-[11px] font-medium uppercase tracking-widest text-ink-faint">
        MindState 投影
      </h3>
      {mindState === null ? (
        <div className="rounded-lg border border-line bg-card px-3 py-2.5 text-xs text-ink-faint">
          尚未加载
        </div>
      ) : (
        <div className="space-y-2">
          {mindState.pendingSparks.length > 0 && (
            <div className="rounded-lg border border-gold/40 bg-gold-soft p-2.5">
              <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-gold">
                <span>❦</span> Pending Sparks ×{mindState.pendingSparks.length}
              </div>
              <ul className="space-y-1">
                {mindState.pendingSparks.map((spark) => (
                  <li key={spark.sparkId} className="rounded-md bg-card/70 px-2 py-1.5">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`rounded-full border px-1.5 py-px text-[10px] ${URGENCY_STYLE[spark.urgency]}`}
                      >
                        {spark.urgency}
                      </span>
                      <span className="font-mono text-[10px] text-ink-faint">
                        {spark.capId}
                      </span>
                    </div>
                    <p className="mt-0.5 line-clamp-3 text-xs leading-relaxed text-ink-soft">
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
            </div>
          )}

          <div className="rounded-lg border border-line bg-card p-2.5">
            <div className="mb-1 text-[11px] font-medium text-ink-soft">
              热记忆召回 ×{mindState.recalledMemories.length}
            </div>
            {mindState.recalledMemories.length === 0 ? (
              <p className="text-xs text-ink-faint">本轮无召回</p>
            ) : (
              <ul className="space-y-1">
                {mindState.recalledMemories.slice(0, 6).map((memory, index) => (
                  <li
                    key={index}
                    className="line-clamp-2 border-l-2 border-olive/40 pl-2 text-xs leading-relaxed text-ink-soft"
                  >
                    {memory}
                  </li>
                ))}
                {mindState.recalledMemories.length > 6 && (
                  <li className="pl-2 text-[10px] text-ink-faint">
                    …共 {mindState.recalledMemories.length} 条
                  </li>
                )}
              </ul>
            )}
          </div>

          {mindState.verifiedFacts.length > 0 && (
            <div className="rounded-lg border border-line bg-card p-2.5">
              <div className="mb-1 text-[11px] font-medium text-ink-soft">
                已验证事实 ×{mindState.verifiedFacts.length}
              </div>
              <ul className="space-y-1">
                {mindState.verifiedFacts.slice(-5).map((fact, index) => (
                  <li
                    key={index}
                    className="line-clamp-2 border-l-2 border-aegean/40 pl-2 text-xs leading-relaxed text-ink-soft"
                  >
                    {fact}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {Object.keys(mindState.passthroughSlots).length > 0 && (
            <div className="rounded-lg border border-line bg-card p-2.5">
              <div className="mb-1 text-[11px] font-medium text-ink-soft">直通槽位</div>
              <dl className="space-y-0.5 font-mono text-[10px]">
                {Object.entries(mindState.passthroughSlots).map(([name, value]) => (
                  <div key={name} className="flex gap-2">
                    <dt className="shrink-0 text-ink-faint">{name}</dt>
                    <dd className="min-w-0 truncate text-ink-soft">{value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}

          <p className="px-1 text-right font-mono text-[10px] text-ink-faint">
            v{mindState.stateVersion} · {new Date(mindState.updatedAt).toLocaleTimeString()}
          </p>
        </div>
      )}
    </section>
  );
}
