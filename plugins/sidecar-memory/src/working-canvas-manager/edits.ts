import type {
  CanvasEditOp,
  WorkingCanvasChapter,
  WorkingCanvasProjection,
} from "@chorus-bot/contracts";
import type { MemoryDatabase } from "../memory-db.js";
import { estimateCanvasTokens } from "../text.js";
import {
  CanvasTransactionAbort,
  type ApplyCanvasEditsResult,
  type CanvasChapterRow,
  type CanvasSnapshotRow,
  type WorkingCanvasLimits,
} from "./types.js";
import {
  renderWorkingCanvasProjection,
  sanitizeChapterSummary,
  sha256,
  toChapter,
  toProjection,
  tokenLimitToMaxChars,
  unicodeCharCount,
} from "./projection.js";

/** 画布存储辅助函数共享的数据库、限额与时钟上下文。 */
export interface WorkingCanvasStoreContext {
  readonly db: MemoryDatabase;
  readonly limits: WorkingCanvasLimits;
  readonly chapterSummaryMaxTokens: number;
  readonly now: () => Date;
}

export interface ApplyCanvasEditsInput {
  readonly sessionId: string;
  readonly edits: readonly CanvasEditOp[];
  readonly referencedNodeIdsToAdd?: readonly string[];
  readonly triggerReason: string;
  readonly triggerSeq: number;
  /**
   * 可选的单次调用级翻页起步物理上限覆写（仅用于大跨度 Epoch 末次轻装重试兜底，如 `softLimitTokens = 1200`）。
   * 严格钳制在 `[1, hardLimitTokens]` 区间内，绝不允许突破 `hardLimitTokens` 物理安全阀；
   * 缺省时严格沿用 `limits.forkCarryOverMaxTokens`（单 Session 默认 1000 tokens 零改动）。
   */
  readonly forkCarryOverLimitOverrideTokens?: number;
}

export function listCanvasChapters(
  db: MemoryDatabase,
  sessionId: string,
): readonly WorkingCanvasChapter[] {
  const rows = db
    .prepare(`
      SELECT id, session_id, chapter_index, summary, archived_markdown,
             source_snapshot_version, estimated_tokens, created_at
      FROM working_canvas_chapters
      WHERE session_id = ?
      ORDER BY chapter_index ASC
    `)
    .all(sessionId) as unknown as readonly CanvasChapterRow[];
  return Object.freeze(rows.map(toChapter));
}

export function countCanvasChapters(db: MemoryDatabase, sessionId: string): number {
  const row = db
    .prepare(`
      SELECT COUNT(*) AS cnt
      FROM working_canvas_chapters
      WHERE session_id = ?
    `)
    .get(sessionId) as { cnt?: number } | undefined;
  return Number(row?.cnt ?? 0);
}

export function readLatestSnapshotRow(
  db: MemoryDatabase,
  sessionId: string,
): CanvasSnapshotRow | undefined {
  return db
    .prepare(`
      SELECT canvas_version, sha256_hash, content_markdown, referenced_node_ids_json,
             char_count, hard_limit_chars, created_at
      FROM working_canvas_snapshots
      WHERE session_id = ?
      ORDER BY canvas_version DESC
      LIMIT 1
    `)
    .get(sessionId) as unknown as CanvasSnapshotRow | undefined;
}

export function applyCanvasEdits(
  ctx: WorkingCanvasStoreContext,
  input: ApplyCanvasEditsInput,
): ApplyCanvasEditsResult {
  try {
    return ctx.db.transaction(() => {
      const currentRow = readLatestSnapshotRow(ctx.db, input.sessionId);
      const existingChapters = listCanvasChapters(ctx.db, input.sessionId);
      const prevActiveContent = currentRow?.content_markdown ?? "";
      const prevTokens = estimateCanvasTokens(prevActiveContent);
      const wasOverSoftLimit = prevTokens > ctx.limits.softLimitTokens;
      const currentProjection =
        currentRow === undefined
          ? undefined
          : toProjection(currentRow, existingChapters, ctx.limits.hardLimitTokens);

      let nextActiveContent = prevActiveContent;
      let usedRewrite = false;
      let usedFork = false;
      let forkAttempted = false;
      let latestAttemptedSummary = "";
      const createdAt = ctx.now().toISOString();
      const nextChapters: WorkingCanvasChapter[] = [...existingChapters];
      let latestSealedChapter: WorkingCanvasChapter | undefined;

      for (const edit of input.edits) {
        if (edit.op === "replace") {
          if (edit.oldText.length === 0) {
            if (nextActiveContent.length > 0) {
              throw new CanvasTransactionAbort({
                ok: false,
                reason: "old_text_not_found",
                missingOldText: "",
              });
            }
            nextActiveContent = edit.newText;
          } else {
            const index = nextActiveContent.indexOf(edit.oldText);
            if (index < 0) {
              throw new CanvasTransactionAbort({
                ok: false,
                reason: "old_text_not_found",
                missingOldText: edit.oldText,
              });
            }
            nextActiveContent = `${nextActiveContent.slice(0, index)}${edit.newText}${nextActiveContent.slice(index + edit.oldText.length)}`;
          }
        } else if (edit.op === "rewrite") {
          // 仅原子替换当前活跃页本体，已封存章节目录丝毫不受影响。
          nextActiveContent = edit.content;
          usedRewrite = true;
        } else if (edit.op === "seal_and_fork") {
          forkAttempted = true;
          latestAttemptedSummary = edit.chapterSummary;
          const pageToArchive = nextActiveContent.trimEnd();
          if (pageToArchive.length > 0) {
            const sourceVersion = currentRow !== undefined ? Number(currentRow.canvas_version) : 0;

            // 确定性防重复封章守卫 1：同一 sourceSnapshotVersion 绝不允许被二次封存为新章。
            const duplicateVersionChapter = nextChapters.find(
              (ch) => ch.sourceSnapshotVersion === sourceVersion,
            );
            if (duplicateVersionChapter !== undefined) {
              throw new CanvasTransactionAbort({
                ok: false,
                reason: "duplicate_chapter_rejected",
                duplicateBy: "source_snapshot_version",
                sourceSnapshotVersion: sourceVersion,
                existingChapterIndex: duplicateVersionChapter.chapterIndex,
              });
            }

            // 确定性防重复封章守卫 2：待封存正文与最新一章 archived_markdown 哈希完全一致时拒绝空转重复封章。
            const latestChapter = nextChapters[nextChapters.length - 1];
            if (
              latestChapter !== undefined &&
              sha256(pageToArchive) === sha256(latestChapter.archivedMarkdown.trimEnd())
            ) {
              throw new CanvasTransactionAbort({
                ok: false,
                reason: "duplicate_chapter_rejected",
                duplicateBy: "archived_markdown_hash",
                sourceSnapshotVersion: sourceVersion,
                existingChapterIndex: latestChapter.chapterIndex,
              });
            }

            // ① 在当前 SQLite 事务内先将旧活跃页不可变写入 working_canvas_chapters；
            // 若后续 carryOverMarkdown 超出 forkCarryOverMaxTokens，CanvasTransactionAbort 会整体回滚此写入。
            const nextChapterIndex = nextChapters.length + 1;
            const safeSummary = sanitizeChapterSummary(
              edit.chapterSummary,
              ctx.chapterSummaryMaxTokens,
            );
            const archivedTokens = estimateCanvasTokens(pageToArchive);
            const insertChapter = ctx.db
              .prepare(`
                INSERT INTO working_canvas_chapters (
                  session_id, chapter_index, summary, archived_markdown,
                  source_snapshot_version, estimated_tokens, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
              `)
              .run(
                input.sessionId,
                nextChapterIndex,
                safeSummary,
                pageToArchive,
                sourceVersion,
                archivedTokens,
                createdAt,
              );
            const sealed: WorkingCanvasChapter = Object.freeze({
              id: Number(insertChapter.lastInsertRowid),
              sessionId: input.sessionId,
              chapterIndex: nextChapterIndex,
              summary: safeSummary,
              archivedMarkdown: pageToArchive,
              sourceSnapshotVersion: sourceVersion,
              estimatedTokens: archivedTokens,
              createdAt,
            });
            nextChapters.push(sealed);
            latestSealedChapter = sealed;
            usedFork = true;
          }
          // ② 切换当前活跃页本体为新页交接内容 carryOverMarkdown。
          nextActiveContent = edit.carryOverMarkdown;
        } else {
          const addition = edit.newText;
          if (addition.length === 0) continue;
          if (nextActiveContent.length === 0) {
            nextActiveContent = addition;
          } else if (nextActiveContent.endsWith("\n") || addition.startsWith("\n")) {
            nextActiveContent = `${nextActiveContent}${addition}`;
          } else {
            nextActiveContent = `${nextActiveContent}\n${addition}`;
          }
        }
      }

      const normalizedActiveContent = nextActiveContent.trimEnd();
      const activeCharCount = unicodeCharCount(normalizedActiveContent);
      const nextActiveTokens = estimateCanvasTokens(normalizedActiveContent);
      const hardLimitChars = tokenLimitToMaxChars(ctx.limits.hardLimitTokens);

      // 翻页新页起步物理腾空护栏：默认要求新页 carryOverMarkdown <= forkCarryOverMaxTokens（1000），
      // 若调用方显式提供单次兜底上限（如大跨度 Epoch 末次轻装重试的 softLimitTokens = 1200），
      // 仍强制钳制 <= hardLimitTokens（2000）；超限时整事务回滚，绝不提交假翻页或残留幽灵章节。
      const effectiveForkCarryOverLimit =
        input.forkCarryOverLimitOverrideTokens !== undefined &&
        Number.isFinite(input.forkCarryOverLimitOverrideTokens)
          ? Math.min(
              ctx.limits.hardLimitTokens,
              Math.max(1, Math.floor(input.forkCarryOverLimitOverrideTokens)),
            )
          : ctx.limits.forkCarryOverMaxTokens;
      if (forkAttempted && nextActiveTokens > effectiveForkCarryOverLimit) {
        throw new CanvasTransactionAbort({
          ok: false,
          reason: "fork_carry_over_limit_exceeded",
          proposedTokens: nextActiveTokens,
          limitTokens: effectiveForkCarryOverLimit,
          overByTokens: nextActiveTokens - effectiveForkCarryOverLimit,
          currentChars: activeCharCount,
          attemptedContent: normalizedActiveContent,
          attemptedChapterSummary: latestAttemptedSummary,
        });
      }

      // 常规编辑唯一物理安全阀：严格仅约束当前活跃页本体；若超限则整事务回滚。
      if (nextActiveTokens > ctx.limits.hardLimitTokens) {
        throw new CanvasTransactionAbort({
          ok: false,
          reason: "hard_limit_exceeded",
          currentTokens: nextActiveTokens,
          hardLimitTokens: ctx.limits.hardLimitTokens,
          excessTokens: nextActiveTokens - ctx.limits.hardLimitTokens,
          currentChars: activeCharCount,
          attemptedContent: normalizedActiveContent,
        });
      }

      // 对「只读章节目录 + 当前活跃页」完整渲染文本计算 sha256，维持 KV-Cache 去重与字节稳定契约。
      const projectedMarkdown = renderWorkingCanvasProjection(
        normalizedActiveContent,
        nextChapters,
      );
      const projectedHash = sha256(projectedMarkdown);
      const projectedTokens = estimateCanvasTokens(projectedMarkdown);
      const projectedChars = unicodeCharCount(projectedMarkdown);

      const mergedNodeIds = [
        ...new Set([
          ...(currentProjection?.referencedNodeIds ?? []),
          ...(input.referencedNodeIdsToAdd ?? [])
            .map((id) => id.trim())
            .filter((id) => id.length > 0),
        ]),
      ];

      // 仅当完整投影的 sha256_hash 发生变化时递增版本号并落盘快照。
      if (currentProjection !== undefined && projectedHash === currentProjection.sha256Hash) {
        if (mergedNodeIds.length > currentProjection.referencedNodeIds.length) {
          ctx.db
            .prepare(`
              UPDATE working_canvas_snapshots
              SET referenced_node_ids_json = ?
              WHERE session_id = ? AND canvas_version = ?
            `)
            .run(JSON.stringify(mergedNodeIds), input.sessionId, currentProjection.canvasVersion);
          return {
            ok: true,
            changed: false,
            isCompact: false,
            forked: false,
            chapterCount: nextChapters.length,
            prevTokens,
            nextTokens: nextActiveTokens,
            snapshot: Object.freeze({
              ...currentProjection,
              referencedNodeIds: Object.freeze(mergedNodeIds),
            }),
          };
        }
        return {
          ok: true,
          changed: false,
          isCompact: false,
          forked: false,
          chapterCount: nextChapters.length,
          prevTokens,
          nextTokens: nextActiveTokens,
          snapshot: currentProjection,
        };
      }

      if (
        currentProjection === undefined &&
        normalizedActiveContent.length === 0 &&
        nextChapters.length === 0
      ) {
        const emptySnapshot: WorkingCanvasProjection = Object.freeze({
          canvasVersion: 0,
          sha256Hash: projectedHash,
          contentMarkdown: "",
          charCount: 0,
          hardLimitChars,
          estimatedTokens: 0,
          activePageTokens: 0,
          archivedChapterCount: 0,
          hardLimitTokens: ctx.limits.hardLimitTokens,
          referencedNodeIds: Object.freeze(mergedNodeIds),
          updatedAt: createdAt,
        });
        return {
          ok: true,
          changed: false,
          isCompact: false,
          forked: false,
          chapterCount: 0,
          prevTokens: 0,
          nextTokens: 0,
          snapshot: emptySnapshot,
        };
      }

      // 客观 trigger_reason 归类：
      // - 发生翻页时显式记为 'FORK'（与 'COMPACT' 解耦，便于审计翻页与原地压缩各自频次）；
      // - 非翻页场景沿用原有 COMPACT 客观判定。
      const isCompactionCommit =
        !usedFork &&
        (wasOverSoftLimit ||
          (currentProjection !== undefined && nextActiveTokens < prevTokens) ||
          usedRewrite ||
          input.triggerReason === "COMPACT" ||
          input.triggerReason.includes("compacted"));
      const effectiveTriggerReason = usedFork
        ? "FORK"
        : isCompactionCommit
          ? "COMPACT"
          : input.triggerReason;

      const nextVersion = (currentProjection?.canvasVersion ?? 0) + 1;
      ctx.db
        .prepare(`
          INSERT INTO working_canvas_snapshots (
            session_id, canvas_version, sha256_hash, content_markdown,
            referenced_node_ids_json, char_count, hard_limit_chars,
            trigger_reason, trigger_seq, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          input.sessionId,
          nextVersion,
          projectedHash,
          normalizedActiveContent,
          JSON.stringify(mergedNodeIds),
          activeCharCount,
          hardLimitChars,
          effectiveTriggerReason,
          input.triggerSeq,
          createdAt,
        );

      return {
        ok: true,
        changed: true,
        isCompact: isCompactionCommit,
        forked: usedFork,
        ...(latestSealedChapter !== undefined ? { sealedChapter: latestSealedChapter } : {}),
        chapterCount: nextChapters.length,
        prevTokens,
        nextTokens: nextActiveTokens,
        snapshot: Object.freeze({
          canvasVersion: nextVersion,
          sha256Hash: projectedHash,
          contentMarkdown: projectedMarkdown,
          charCount: projectedChars,
          hardLimitChars,
          estimatedTokens: projectedTokens,
          activePageTokens: nextActiveTokens,
          archivedChapterCount: nextChapters.length,
          hardLimitTokens: ctx.limits.hardLimitTokens,
          referencedNodeIds: Object.freeze(mergedNodeIds),
          updatedAt: createdAt,
        }),
      };
    });
  } catch (error) {
    if (error instanceof CanvasTransactionAbort) {
      return error.result;
    }
    throw error;
  }
}

/**
 * 回滚至历史版本：采用追加新版本快照的方式保留完整不可变审计历史，
 * 保证 canvas_version 单调递增，并基于当前已封存章节重新计算复合投影哈希。
 */
export function rollbackCanvasToVersion(
  ctx: WorkingCanvasStoreContext,
  input: {
    readonly sessionId: string;
    readonly targetVersion: number;
    readonly triggerSeq: number;
    readonly triggerReason?: string;
  },
): WorkingCanvasProjection | null {
  return ctx.db.transaction(() => {
    const target = ctx.db
      .prepare(`
        SELECT canvas_version, sha256_hash, content_markdown, referenced_node_ids_json,
               char_count, hard_limit_chars, created_at
        FROM working_canvas_snapshots
        WHERE session_id = ? AND canvas_version = ?
      `)
      .get(input.sessionId, input.targetVersion) as unknown as CanvasSnapshotRow | undefined;
    if (target === undefined) return null;

    const latest = readLatestSnapshotRow(ctx.db, input.sessionId);
    const chapters = listCanvasChapters(ctx.db, input.sessionId);
    const nextVersion = (latest !== undefined ? Number(latest.canvas_version) : 0) + 1;
    const createdAt = ctx.now().toISOString();
    const projectedMarkdown = renderWorkingCanvasProjection(target.content_markdown, chapters);
    const projectedHash = sha256(projectedMarkdown);

    ctx.db
      .prepare(`
        INSERT INTO working_canvas_snapshots (
          session_id, canvas_version, sha256_hash, content_markdown,
          referenced_node_ids_json, char_count, hard_limit_chars,
          trigger_reason, trigger_seq, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.sessionId,
        nextVersion,
        projectedHash,
        target.content_markdown,
        target.referenced_node_ids_json,
        target.char_count,
        target.hard_limit_chars,
        input.triggerReason ?? `rollback_to_v${input.targetVersion}`,
        input.triggerSeq,
        createdAt,
      );

    return toProjection(
      {
        ...target,
        canvas_version: nextVersion,
        sha256_hash: projectedHash,
        created_at: createdAt,
      },
      chapters,
      ctx.limits.hardLimitTokens,
    );
  });
}
