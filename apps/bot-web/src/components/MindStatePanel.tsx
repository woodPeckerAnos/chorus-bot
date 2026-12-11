import { Sparkles } from "lucide-react";
import type { ReactNode } from "react";
import { useStore } from "../store";
import type { SparkItem } from "../types";

function SubHeading({ children }: { children: string }) {
  return <h4 className="mb-1.5 text-[12px] leading-[1.3] text-metric-text">{children}</h4>;
}

function Chip({
  children,
  icon,
  href,
  title,
}: {
  children: ReactNode;
  icon?: ReactNode;
  href: string | undefined;
  title: string | undefined;
}) {
  const className =
    "inline-flex max-w-full items-start gap-1.5 rounded-chip border border-line bg-chip-soft px-[10px] py-[5px] text-left text-[12px] leading-[1.3] text-body";
  const content = (
    <>
      {icon}
      <span className="min-w-0 break-words">{children}</span>
    </>
  );
  return href === undefined ? (
    <span className={className} title={title}>
      {content}
    </span>
  ) : (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className={`${className} transition-colors hover:border-aegean-border`}
      title={title}
    >
      {content}
    </a>
  );
}

function SparkChip({ spark }: { spark: SparkItem }) {
  const urgent = spark.urgency !== "OPPORTUNISTIC";
  return (
    <Chip
      href={spark.artifactUrl}
      title={`${spark.capId} · ${spark.urgency}`}
      icon={
        <Sparkles
          size={13}
          strokeWidth={2}
          className={`mt-[2px] shrink-0 ${urgent ? "text-terra" : "text-gold"}`}
        />
      }
    >
      {spark.summary}
      {urgent && (
        <span className="ml-1.5 font-mono text-[10px] uppercase tracking-wide text-terra-text">
          {spark.urgency}
        </span>
      )}
    </Chip>
  );
}

/** MindState 投影卡片：Memories / Pending Sparks（/ Verified Facts / Passthrough Slots）。 */
export function MindStatePanel() {
  const { state } = useStore();
  const mindState = state.mindState;

  return (
    <section className="rounded-card border border-line-card bg-surface px-[18px] py-4 shadow-card">
      <h3 className="text-[13px] font-semibold leading-[1.35] text-ink">
        MindState Projection
      </h3>

      {mindState === null ? (
        <p className="mt-2 text-[12px] text-muted">Not loaded yet</p>
      ) : (
        <>
          <div className="mt-2.5">
            <SubHeading>Memories</SubHeading>
            {mindState.recalledMemories.length === 0 ? (
              <p className="text-[12px] text-faint">No recall this turn</p>
            ) : (
              <div className="flex flex-col items-start gap-2">
                {mindState.recalledMemories.slice(0, 8).map((memory, index) => (
                  <Chip key={index} href={undefined} title={memory}>
                    {memory}
                  </Chip>
                ))}
                {mindState.recalledMemories.length > 8 && (
                  <Chip href={undefined} title={undefined}>
                    {`…${mindState.recalledMemories.length} in total`}
                  </Chip>
                )}
              </div>
            )}
          </div>

          <div className="mt-3">
            <SubHeading>Pending Sparks</SubHeading>
            {mindState.pendingSparks.length === 0 ? (
              <p className="text-[12px] text-faint">Queue empty</p>
            ) : (
              <div className="flex flex-col items-start gap-2">
                {mindState.pendingSparks.map((spark) => (
                  <SparkChip key={spark.sparkId} spark={spark} />
                ))}
              </div>
            )}
          </div>

          {mindState.verifiedFacts.length > 0 && (
            <div className="mt-3">
              <SubHeading>Verified Facts</SubHeading>
              <div className="flex flex-col items-start gap-2">
                {mindState.verifiedFacts.slice(-5).map((fact, index) => (
                  <Chip key={index} href={undefined} title={fact}>
                    {fact}
                  </Chip>
                ))}
              </div>
            </div>
          )}

          {Object.keys(mindState.passthroughSlots).length > 0 && (
            <div className="mt-3">
              <SubHeading>Passthrough Slots</SubHeading>
              <dl className="space-y-1 font-mono text-[11px] leading-[1.45]">
                {Object.entries(mindState.passthroughSlots).map(([name, value]) => (
                  <div key={name} className="flex gap-2">
                    <dt className="shrink-0 text-muted">{name}</dt>
                    <dd className="min-w-0 truncate text-body" title={value}>
                      {value}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
        </>
      )}
    </section>
  );
}
