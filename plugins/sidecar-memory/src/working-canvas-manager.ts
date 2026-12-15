import { createHash } from "node:crypto";
import { z } from "zod";
import type { WorkingCanvasProjection } from "@chorus-bot/contracts";
import type { MemoryDatabase } from "./memory-db.js";

export const DEFAULT_CANVAS_TARGET_CHARS = 1_500;
export const DEFAULT_CANVAS_SOFT_LIMIT_CHARS = 1_800;
export const DEFAULT_CANVAS_HARD_LIMIT_CHARS = 2_200;

export interface WorkingCanvasLimits {
  readonly targetChars: number;
  readonly softLimitChars: number;
  readonly hardLimitChars: number;
}

/** 自由画布的极简局部编辑原语：replace 要求 oldText 精确命中，append 在末尾追加。 */
export const CanvasEditOpSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("replace"),
    oldText: z.string(),
    newText: z.string(),
  }),
  z.object({
    op: z.literal("append"),
    newText: z.string(),
  }),
]);
export type CanvasEditOp = z.infer<typeof CanvasEditOpSchema>;

interface CanvasSnapshotRow {
  readonly canvas_version: number;
  readonly sha256_hash: string;
  readonly content_markdown: string;
  readonly referenced_node_ids_json: string;
  readonly char_count: number;
  readonly hard_limit_chars: number;
  readonly created_at: string;
}

export type ApplyCanvasEditsResult =
  | {
      readonly ok: true;
      readonly changed: boolean;
      readonly snapshot: WorkingCanvasProjection;
    }
  | {
      readonly ok: false;
      readonly reason: "hard_limit_exceeded";
      readonly currentChars: number;
      readonly hardLimitChars: number;
      readonly excessChars: number;
    }
  | {
      readonly ok: false;
      readonly reason: "old_text_not_found";
      readonly missingOldText: string;
    };

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function unicodeCharCount(text: string): number {
  return Array.from(text).length;
}

function parseNodeIds(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

function toProjection(row: CanvasSnapshotRow): WorkingCanvasProjection {
  return Object.freeze({
    canvasVersion: Number(row.canvas_version),
    sha256Hash: row.sha256_hash,
    contentMarkdown: row.content_markdown,
    charCount: Number(row.char_count),
    hardLimitChars: Number(row.hard_limit_chars),
    referencedNodeIds: Object.freeze(parseNodeIds(row.referenced_node_ids_json)),
    updatedAt: row.created_at,
  });
}

function validateLimits(limits?: Partial<WorkingCanvasLimits>): WorkingCanvasLimits {
  const targetChars = Math.floor(limits?.targetChars ?? DEFAULT_CANVAS_TARGET_CHARS);
  const softLimitChars = Math.floor(limits?.softLimitChars ?? DEFAULT_CANVAS_SOFT_LIMIT_CHARS);
  const hardLimitChars = Math.floor(limits?.hardLimitChars ?? DEFAULT_CANVAS_HARD_LIMIT_CHARS);
  if (
    !Number.isFinite(targetChars) || targetChars <= 0
    || !Number.isFinite(softLimitChars) || softLimitChars < targetChars
    || !Number.isFinite(hardLimitChars) || hardLimitChars < softLimitChars
  ) {
    throw new RangeError(
      `Invalid canvas limits: target=${targetChars}, soft=${softLimitChars}, hard=${hardLimitChars}`,
    );
  }
  return Object.freeze({ targetChars, softLimitChars, hardLimitChars });
}

/**
 * Autonomous 无枚举自由有界工作记忆画布管理器。
 *
 * 确定性代码只守硬物理边界（三档弹性水位 + 精确 replace 校验 + sha256 去重 + 不可变快照），
 * 不写死任何固定比例或分区模板，所有结构组织与精炼策略均由模型自发现。
 */
export class WorkingCanvasManager {
  readonly #db: MemoryDatabase;
  readonly #limits: WorkingCanvasLimits;
  readonly #now: () => Date;

  public constructor(
    db: MemoryDatabase,
    options: {
      readonly limits?: Partial<WorkingCanvasLimits>;
      readonly now?: () => Date;
    } = {},
  ) {
    this.#db = db;
    this.#limits = validateLimits(options.limits);
    this.#now = options.now ?? (() => new Date());
  }

  public get limits(): WorkingCanvasLimits {
    return this.#limits;
  }

  public getCurrentSnapshot(sessionId: string): WorkingCanvasProjection | undefined {
    const row = this.#db.prepare(`
      SELECT canvas_version, sha256_hash, content_markdown, referenced_node_ids_json,
             char_count, hard_limit_chars, created_at
      FROM working_canvas_snapshots
      WHERE session_id = ?
      ORDER BY canvas_version DESC
      LIMIT 1
    `).get(sessionId) as unknown as CanvasSnapshotRow | undefined;
    return row === undefined ? undefined : toProjection(row);
  }

  public isOverSoftLimit(snapshot: WorkingCanvasProjection | undefined): boolean {
    return (snapshot?.charCount ?? 0) > this.#limits.softLimitChars;
  }

  /**
   * 原子应用局部编辑操作。
   * - 任意 replace 的 oldText 未精确命中时直接拒绝，不落半成品；
   * - 新字数超过 hardLimitChars 时拒绝提交并返回精确差值，供调用方触发最多 1 次收缩重试；
   * - 仅当 sha256_hash 发生变化时才递增 canvas_version 并写入新快照。
   */
  public applyEdits(input: {
    readonly sessionId: string;
    readonly edits: readonly CanvasEditOp[];
    readonly referencedNodeIdsToAdd?: readonly string[];
    readonly triggerReason: string;
    readonly triggerSeq: number;
  }): ApplyCanvasEditsResult {
    return this.#db.transaction(() => {
      const current = this.getCurrentSnapshot(input.sessionId);
      let nextContent = current?.contentMarkdown ?? "";

      for (const edit of input.edits) {
        if (edit.op === "replace") {
          if (edit.oldText.length === 0) {
            if (nextContent.length > 0) {
              return { ok: false, reason: "old_text_not_found", missingOldText: "" };
            }
            nextContent = edit.newText;
          } else {
            const index = nextContent.indexOf(edit.oldText);
            if (index < 0) {
              return { ok: false, reason: "old_text_not_found", missingOldText: edit.oldText };
            }
            nextContent = `${nextContent.slice(0, index)}${edit.newText}${nextContent.slice(index + edit.oldText.length)}`;
          }
        } else {
          const addition = edit.newText;
          if (addition.length === 0) continue;
          if (nextContent.length === 0) {
            nextContent = addition;
          } else if (nextContent.endsWith("\n") || addition.startsWith("\n")) {
            nextContent = `${nextContent}${addition}`;
          } else {
            nextContent = `${nextContent}\n${addition}`;
          }
        }
      }

      const normalizedContent = nextContent.trimEnd();
      const charCount = unicodeCharCount(normalizedContent);
      if (charCount > this.#limits.hardLimitChars) {
        return {
          ok: false,
          reason: "hard_limit_exceeded",
          currentChars: charCount,
          hardLimitChars: this.#limits.hardLimitChars,
          excessChars: charCount - this.#limits.hardLimitChars,
        };
      }

      const hash = sha256(normalizedContent);
      const mergedNodeIds = [
        ...new Set([
          ...(current?.referencedNodeIds ?? []),
          ...(input.referencedNodeIdsToAdd ?? []).map((id) => id.trim()).filter((id) => id.length > 0),
        ]),
      ];

      // 仅当 sha256_hash 发生变化时递增版本号并落盘快照。
      if (current !== undefined && hash === current.sha256Hash) {
        // 若仅有新引用的冷库节点 ID 而画布正文未变，仍保持版本号不变，避免空版本膨胀。
        if (mergedNodeIds.length > current.referencedNodeIds.length) {
          this.#db.prepare(`
            UPDATE working_canvas_snapshots
            SET referenced_node_ids_json = ?
            WHERE session_id = ? AND canvas_version = ?
          `).run(JSON.stringify(mergedNodeIds), input.sessionId, current.canvasVersion);
          return {
            ok: true,
            changed: false,
            snapshot: Object.freeze({ ...current, referencedNodeIds: Object.freeze(mergedNodeIds) }),
          };
        }
        return { ok: true, changed: false, snapshot: current };
      }

      if (current === undefined && normalizedContent.length === 0) {
        const emptySnapshot: WorkingCanvasProjection = Object.freeze({
          canvasVersion: 0,
          sha256Hash: hash,
          contentMarkdown: "",
          charCount: 0,
          hardLimitChars: this.#limits.hardLimitChars,
          referencedNodeIds: Object.freeze(mergedNodeIds),
          updatedAt: this.#now().toISOString(),
        });
        return { ok: true, changed: false, snapshot: emptySnapshot };
      }

      const nextVersion = (current?.canvasVersion ?? 0) + 1;
      const createdAt = this.#now().toISOString();
      this.#db.prepare(`
        INSERT INTO working_canvas_snapshots (
          session_id, canvas_version, sha256_hash, content_markdown,
          referenced_node_ids_json, char_count, hard_limit_chars,
          trigger_reason, trigger_seq, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.sessionId,
        nextVersion,
        hash,
        normalizedContent,
        JSON.stringify(mergedNodeIds),
        charCount,
        this.#limits.hardLimitChars,
        input.triggerReason,
        input.triggerSeq,
        createdAt,
      );

      return {
        ok: true,
        changed: true,
        snapshot: Object.freeze({
          canvasVersion: nextVersion,
          sha256Hash: hash,
          contentMarkdown: normalizedContent,
          charCount,
          hardLimitChars: this.#limits.hardLimitChars,
          referencedNodeIds: Object.freeze(mergedNodeIds),
          updatedAt: createdAt,
        }),
      };
    });
  }

  /**
   * 回滚至历史版本：采用追加新版本快照的方式保留完整不可变审计历史，
   * 保证 canvas_version 单调递增。
   */
  public rollbackToVersion(input: {
    readonly sessionId: string;
    readonly targetVersion: number;
    readonly triggerSeq: number;
    readonly triggerReason?: string;
  }): WorkingCanvasProjection | null {
    return this.#db.transaction(() => {
      const target = this.#db.prepare(`
        SELECT canvas_version, sha256_hash, content_markdown, referenced_node_ids_json,
               char_count, hard_limit_chars, created_at
        FROM working_canvas_snapshots
        WHERE session_id = ? AND canvas_version = ?
      `).get(input.sessionId, input.targetVersion) as unknown as CanvasSnapshotRow | undefined;
      if (target === undefined) return null;

      const latest = this.getCurrentSnapshot(input.sessionId);
      const nextVersion = (latest?.canvasVersion ?? 0) + 1;
      const createdAt = this.#now().toISOString();

      this.#db.prepare(`
        INSERT INTO working_canvas_snapshots (
          session_id, canvas_version, sha256_hash, content_markdown,
          referenced_node_ids_json, char_count, hard_limit_chars,
          trigger_reason, trigger_seq, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.sessionId,
        nextVersion,
        target.sha256_hash,
        target.content_markdown,
        target.referenced_node_ids_json,
        target.char_count,
        target.hard_limit_chars,
        input.triggerReason ?? `rollback_to_v${input.targetVersion}`,
        input.triggerSeq,
        createdAt,
      );

      return Object.freeze({
        canvasVersion: nextVersion,
        sha256Hash: target.sha256_hash,
        contentMarkdown: target.content_markdown,
        charCount: Number(target.char_count),
        hardLimitChars: Number(target.hard_limit_chars),
        referencedNodeIds: Object.freeze(parseNodeIds(target.referenced_node_ids_json)),
        updatedAt: createdAt,
      });
    });
  }
}
