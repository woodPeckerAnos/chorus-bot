import { createHash } from "node:crypto";
import type { WorkingCanvasChapter, WorkingCanvasProjection } from "@chorus-bot/contracts";
import { estimateCanvasTokens, truncateCanvasTextByTokens } from "../text.js";
import {
  DEFAULT_CANVAS_HARD_LIMIT_TOKENS,
  DEFAULT_CANVAS_SOFT_LIMIT_TOKENS,
  DEFAULT_CANVAS_TARGET_TOKENS,
  DEFAULT_CHAPTER_SUMMARY_MAX_TOKENS,
  DEFAULT_FORK_CARRY_OVER_RATIO,
  type CanvasChapterRow,
  type CanvasSnapshotRow,
  type WorkingCanvasLimits,
  type WorkingCanvasLimitsInput,
} from "./types.js";

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function unicodeCharCount(text: string): number {
  return Array.from(text).length;
}

export function parseNodeIds(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

/**
 * 将 `hardLimitTokens` 换算为物理上界字符数（按纯 ASCII 0.25 token/char 换算即 4x），
 * 确保 SQLite 兼容列 `hard_limit_chars` 在任何合法活跃页快照下始终满足 `char_count <= hard_limit_chars`。
 */
export function tokenLimitToMaxChars(hardLimitTokens: number): number {
  return hardLimitTokens * 4;
}

export function toChapter(row: CanvasChapterRow): WorkingCanvasChapter {
  return Object.freeze({
    id: Number(row.id),
    sessionId: row.session_id,
    chapterIndex: Number(row.chapter_index),
    summary: row.summary,
    archivedMarkdown: row.archived_markdown,
    sourceSnapshotVersion: Number(row.source_snapshot_version),
    estimatedTokens: Number(row.estimated_tokens),
    createdAt: row.created_at,
  });
}

/**
 * 清洗并按宽松物理护栏（默认 140 估算 Token，V2.2b 句界安全截断）裁剪单条章节摘要：
 * - 折叠多行换行与连续空白，保证单条摘要始终为干净单行目录项；
 * - 未超限时原样保留；超限时优先在 `[65%, 100%]` 区间内按完整句界/分句边界干净收尾，
 *   避免腰斩日期或括号，绝不撕裂代理对、绝不放任目录区膨胀。
 */
export function sanitizeChapterSummary(
  rawSummary: string,
  maxTokens: number = DEFAULT_CHAPTER_SUMMARY_MAX_TOKENS,
): string {
  const truncated = truncateCanvasTextByTokens(rawSummary, maxTokens);
  return truncated.length > 0 ? truncated : "(archived chapter)";
}

/**
 * 单独渲染上方只读章节目录区（供精确度量 `archived_index` Token 占用与复合投影拼接复用）。
 */
export function renderArchivedChaptersIndex(chapters: readonly WorkingCanvasChapter[]): string {
  if (chapters.length === 0) return "";
  return [
    "## Archived Chapters (Cold Store Index)",
    ...chapters.map((chapter) => `- [Ch.${chapter.chapterIndex}] ${chapter.summary}`),
  ].join("\n");
}

/**
 * 构造只读复合工作记忆画布投影文本：
 * - 无已封存章节（`chapters.length === 0`）时：直接原样输出 `activeMarkdown`，与历史单页行为 100% 字节一致；
 * - 存在已封存章节时：自动在活跃页上方拼接不可变的 `## Archived Chapters (Cold Store Index)` 目录区，
 *   并在下方以 `## Active Working Canvas (Page N)` 标示当前活跃页（`N = chapters.length + 1`）。
 */
export function renderWorkingCanvasProjection(
  activeMarkdown: string,
  chapters: readonly WorkingCanvasChapter[],
): string {
  if (chapters.length === 0) {
    return activeMarkdown;
  }
  const pageNumber = chapters.length + 1;
  const indexSection = renderArchivedChaptersIndex(chapters);
  const parts = [indexSection, "", `## Active Working Canvas (Page ${pageNumber})`, activeMarkdown];
  return parts.join("\n").trimEnd();
}

export function toProjection(
  row: CanvasSnapshotRow,
  chapters: readonly WorkingCanvasChapter[],
  fallbackHardLimitTokens?: number,
): WorkingCanvasProjection {
  const activeMarkdown = row.content_markdown;
  const activePageTokens = estimateCanvasTokens(activeMarkdown);
  const projectedMarkdown = renderWorkingCanvasProjection(activeMarkdown, chapters);
  const projectedTokens = estimateCanvasTokens(projectedMarkdown);
  const projectedChars = unicodeCharCount(projectedMarkdown);
  const projectedHash = sha256(projectedMarkdown);
  const hardLimitChars = Number(row.hard_limit_chars);
  const hardLimitTokens = fallbackHardLimitTokens ?? Math.max(1, Math.round(hardLimitChars / 4));

  return Object.freeze({
    canvasVersion: Number(row.canvas_version),
    sha256Hash: projectedHash,
    contentMarkdown: projectedMarkdown,
    charCount: projectedChars,
    hardLimitChars,
    estimatedTokens: projectedTokens,
    activePageTokens,
    archivedChapterCount: chapters.length,
    hardLimitTokens,
    referencedNodeIds: Object.freeze(parseNodeIds(row.referenced_node_ids_json)),
    updatedAt: row.created_at,
  });
}

export function validateLimits(limits?: WorkingCanvasLimitsInput): WorkingCanvasLimits {
  const targetTokens = Math.floor(
    limits?.targetTokens ?? limits?.targetChars ?? DEFAULT_CANVAS_TARGET_TOKENS,
  );
  const softLimitTokens = Math.floor(
    limits?.softLimitTokens ?? limits?.softLimitChars ?? DEFAULT_CANVAS_SOFT_LIMIT_TOKENS,
  );
  const hardLimitTokens = Math.floor(
    limits?.hardLimitTokens ?? limits?.hardLimitChars ?? DEFAULT_CANVAS_HARD_LIMIT_TOKENS,
  );
  const forkCarryOverMaxTokens = Math.floor(
    limits?.forkCarryOverMaxTokens ??
      Math.max(1, Math.floor(hardLimitTokens * DEFAULT_FORK_CARRY_OVER_RATIO)),
  );
  if (
    !Number.isFinite(targetTokens) ||
    targetTokens <= 0 ||
    !Number.isFinite(softLimitTokens) ||
    softLimitTokens < targetTokens ||
    !Number.isFinite(hardLimitTokens) ||
    hardLimitTokens < softLimitTokens ||
    !Number.isFinite(forkCarryOverMaxTokens) ||
    forkCarryOverMaxTokens <= 0 ||
    forkCarryOverMaxTokens > hardLimitTokens
  ) {
    throw new RangeError(
      `Invalid canvas token limits: target=${targetTokens}, soft=${softLimitTokens}, hard=${hardLimitTokens}, forkCarryOverMax=${forkCarryOverMaxTokens}`,
    );
  }
  return Object.freeze({
    targetTokens,
    softLimitTokens,
    hardLimitTokens,
    forkCarryOverMaxTokens,
  });
}
