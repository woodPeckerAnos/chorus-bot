import { Sparkles } from "lucide-react";
import type { ReactNode } from "react";
import { useStore } from "../store";
import type { SparkItem } from "../types";
import { ArtifactPreview } from "./ArtifactPreview";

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
    <div className="flex max-w-full flex-col items-start">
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
      {/* 产物缩略图：图片直出；卡片本身已是产物链接，失败时只补一行说明。 */}
      {spark.artifactUrl !== undefined && (
        <ArtifactPreview
          url={spark.artifactUrl}
          label={spark.summary}
          fallback="text"
          maxHeightClass="max-h-32"
        />
      )}
    </div>
  );
}

/** 从覆写式情绪槽位 `mindState.emotionalState.emotion` 提取可读单行摘要。 */
function formatEmotionChip(emotionalState: Record<string, unknown>): string | null {
  const raw = emotionalState["emotion"];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const mood = typeof rec["mood"] === "string" ? rec["mood"] : null;
  if (mood === null) return null;
  const valence = typeof rec["valence"] === "number" ? rec["valence"].toFixed(2) : "0.00";
  const arousal = typeof rec["arousal"] === "number" ? rec["arousal"].toFixed(2) : "0.00";
  const affinity = typeof rec["affinity"] === "number" ? rec["affinity"].toFixed(2) : "0.00";
  const band = typeof rec["affinityBand"] === "string" ? rec["affinityBand"] : "neutral";
  return `${mood} · V=${valence} A=${arousal} · affinity=${affinity} (${band})`;
}

/** MindState 投影卡片：Memories / Pending Sparks（/ Verified Facts / Passthrough Slots）。 */
export function MindStatePanel() {
  const { state } = useStore();
  const mindState = state.mindState;
  const emotionText = mindState === null ? null : formatEmotionChip(mindState.emotionalState);

  return (
    <section className="rounded-card border border-line-card bg-surface px-[18px] py-4 shadow-card">
      <h3 className="text-[13px] font-semibold leading-[1.35] text-ink">MindState Projection</h3>

      {mindState === null ? (
        <p className="mt-2 text-[12px] text-muted">Not loaded yet</p>
      ) : (
        <>
          {emotionText !== null && (
            <div className="mt-2.5" data-testid="emotion-overwrite-slot">
              <SubHeading>Current Emotion (Slot)</SubHeading>
              <Chip href={undefined} title={emotionText}>
                {emotionText}
              </Chip>
            </div>
          )}

          {mindState.workingCanvas !== undefined &&
            mindState.workingCanvas.contentMarkdown.trim().length > 0 && (
              <div className="mt-2.5">
                <SubHeading>
                  {`Working Canvas (v${mindState.workingCanvas.canvasVersion})`}
                </SubHeading>
                <pre className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words rounded-chip border border-line bg-chip-soft px-2.5 py-2 font-mono text-[11px] leading-[1.45] text-body">
                  {mindState.workingCanvas.contentMarkdown}
                </pre>
              </div>
            )}

          <div className="mt-2.5">
            <SubHeading>Memories</SubHeading>
            {mindState.recalledMemories.length === 0 ? (
              <p className="text-[12px] text-faint">No recall this turn</p>
            ) : (
              <div className="flex flex-col items-start gap-2">
                {mindState.recalledMemories.slice(0, 8).map((memory, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: 记忆快照只有文本，复合键同时包含文本和位置。
                  <Chip key={`${memory}:${index}`} href={undefined} title={memory}>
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
                  // biome-ignore lint/suspicious/noArrayIndexKey: 事实快照只有文本，复合键同时包含文本和位置。
                  <Chip key={`${fact}:${index}`} href={undefined} title={fact}>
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
