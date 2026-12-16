import { createHash } from "node:crypto";
import { z } from "zod";
import type { WorkingCanvasProjection } from "@chorus-bot/contracts";
import type { MemoryDatabase } from "./memory-db.js";
import { estimateCanvasTokens } from "./text.js";

/** Freehand 式三档弹性 Token 水位默认值（纯物理量纲，不附带机械压缩规则）。 */
export const DEFAULT_CANVAS_TARGET_TOKENS = 900;
export const DEFAULT_CANVAS_SOFT_LIMIT_TOKENS = 1_200;
export const DEFAULT_CANVAS_HARD_LIMIT_TOKENS = 2_000;

/** @deprecated 兼容旧导出，请改用 `DEFAULT_CANVAS_TARGET_TOKENS` 等 Token 常量。 */
export const DEFAULT_CANVAS_TARGET_CHARS = DEFAULT_CANVAS_TARGET_TOKENS;
/** @deprecated 兼容旧导出，请改用 `DEFAULT_CANVAS_SOFT_LIMIT_TOKENS`。 */
export const DEFAULT_CANVAS_SOFT_LIMIT_CHARS = DEFAULT_CANVAS_SOFT_LIMIT_TOKENS;
/** @deprecated 兼容旧导出，请改用 `DEFAULT_CANVAS_HARD_LIMIT_TOKENS`。 */
export const DEFAULT_CANVAS_HARD_LIMIT_CHARS = DEFAULT_CANVAS_HARD_LIMIT_TOKENS;

export interface WorkingCanvasLimits {
  /** 参考舒适水位（仅作客观 Meter 反馈，绝不阻断写入）。 */
  readonly targetTokens: number;
  /** 软压力线（仅作客观提示与 COMPACT 遥测判定，绝不拒写）。 */
  readonly softLimitTokens: number;
  /** 物理安全阀（唯一触发拦截与原地裁切重试的硬墙）。 */
  readonly hardLimitTokens: number;
}

/**
 * 画布水位配置输入：主口径为 Token 三档；同时兼容旧版 `*Chars` 键名（1:1 映射为 Token）。
 */
export interface WorkingCanvasLimitsInput {
  readonly targetTokens?: number;
  readonly softLimitTokens?: number;
  readonly hardLimitTokens?: number;
  /** @deprecated 请改用 `targetTokens`。 */
  readonly targetChars?: number;
  /** @deprecated 请改用 `softLimitTokens`。 */
  readonly softLimitChars?: number;
  /** @deprecated 请改用 `hardLimitTokens`。 */
  readonly hardLimitChars?: number;
}

/**
 * 自由画布的对称编辑原语：
 * - `replace`：局部精确替换，要求 `oldText` 在当前画布中逐字命中；
 * - `append`：在当前画布末尾增量追加；
 * - `rewrite`：整块原子重写/重组，允许模型在画布凌乱、冗余或逼近容量上限时一次性自主重排与提炼。
 */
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
  z.object({
    op: z.literal("rewrite"),
    content: z.string(),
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
      /** 本次落盘是否被客观归类为 COMPACT（超软水位、Token 净减少、rewrite 或显式标记）。 */
      readonly isCompact: boolean;
      readonly prevTokens: number;
      readonly nextTokens: number;
      readonly snapshot: WorkingCanvasProjection;
    }
  | {
      readonly ok: false;
      readonly reason: "hard_limit_exceeded";
      readonly currentTokens: number;
      readonly hardLimitTokens: number;
      readonly excessTokens: number;
      readonly currentChars: number;
      /** 本次被物理安全阀拦截的超限候选画布全文，供原地裁切重试直接递回给模型。 */
      readonly attemptedContent: string;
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

/**
 * 将 `hardLimitTokens` 换算为物理上界字符数（按纯 ASCII 0.25 token/char 换算即 4x），
 * 确保 SQLite 兼容列 `hard_limit_chars` 在任何合法快照下始终满足 `char_count <= hard_limit_chars`。
 */
function tokenLimitToMaxChars(hardLimitTokens: number): number {
  return hardLimitTokens * 4;
}

function toProjection(row: CanvasSnapshotRow, fallbackHardLimitTokens?: number): WorkingCanvasProjection {
  const estimatedTokens = estimateCanvasTokens(row.content_markdown);
  const hardLimitChars = Number(row.hard_limit_chars);
  const hardLimitTokens = fallbackHardLimitTokens
    ?? Math.max(1, Math.round(hardLimitChars / 4));
  return Object.freeze({
    canvasVersion: Number(row.canvas_version),
    sha256Hash: row.sha256_hash,
    contentMarkdown: row.content_markdown,
    charCount: Number(row.char_count),
    hardLimitChars,
    estimatedTokens,
    hardLimitTokens,
    referencedNodeIds: Object.freeze(parseNodeIds(row.referenced_node_ids_json)),
    updatedAt: row.created_at,
  });
}

function validateLimits(limits?: WorkingCanvasLimitsInput): WorkingCanvasLimits {
  const targetTokens = Math.floor(
    limits?.targetTokens ?? limits?.targetChars ?? DEFAULT_CANVAS_TARGET_TOKENS,
  );
  const softLimitTokens = Math.floor(
    limits?.softLimitTokens ?? limits?.softLimitChars ?? DEFAULT_CANVAS_SOFT_LIMIT_TOKENS,
  );
  const hardLimitTokens = Math.floor(
    limits?.hardLimitTokens ?? limits?.hardLimitChars ?? DEFAULT_CANVAS_HARD_LIMIT_TOKENS,
  );
  if (
    !Number.isFinite(targetTokens) || targetTokens <= 0
    || !Number.isFinite(softLimitTokens) || softLimitTokens < targetTokens
    || !Number.isFinite(hardLimitTokens) || hardLimitTokens < softLimitTokens
  ) {
    throw new RangeError(
      `Invalid canvas token limits: target=${targetTokens}, soft=${softLimitTokens}, hard=${hardLimitTokens}`,
    );
  }
  return Object.freeze({ targetTokens, softLimitTokens, hardLimitTokens });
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
      readonly limits?: WorkingCanvasLimitsInput;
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
    return row === undefined ? undefined : toProjection(row, this.#limits.hardLimitTokens);
  }

  public isOverSoftLimit(snapshot: WorkingCanvasProjection | undefined): boolean {
    if (snapshot === undefined) return false;
    const tokens = snapshot.estimatedTokens ?? estimateCanvasTokens(snapshot.contentMarkdown);
    return tokens > this.#limits.softLimitTokens;
  }

  /**
   * 原子应用画布编辑操作（`replace` / `append` / `rewrite`）。
   * - 弹性区内（`<= hardLimitTokens`）所有合法编辑一律先落盘、不回滚，绝不做 `<= targetTokens` 的机械拦截；
   * - 任意 `replace` 的 `oldText` 未精确命中时直接返回 `old_text_not_found`，不落半成品；
   * - 仅当估算 Token 超过唯一物理安全阀 `hardLimitTokens` 时拦截，返回超限草稿全文与精确超额 Token 供原地裁切重试；
   * - 仅当 `sha256_hash` 发生变化时才递增 `canvas_version` 并写入新快照；
   * - 遥测口径：当本次成功提交源自超软压力线、导致估算 Token 净减少或执行了 `rewrite` 精炼时，
   *   `trigger_reason` 客观记为 `'COMPACT'`，确保运行态可观测。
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
      const prevTokens = current === undefined
        ? 0
        : (current.estimatedTokens ?? estimateCanvasTokens(current.contentMarkdown));
      const wasOverSoftLimit = this.isOverSoftLimit(current);
      let nextContent = current?.contentMarkdown ?? "";
      let usedRewrite = false;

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
        } else if (edit.op === "rewrite") {
          // 原子整块替换画布内容，允许模型在冗余累积或逼近安全阀时自主重排合并。
          nextContent = edit.content;
          usedRewrite = true;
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
      const nextTokens = estimateCanvasTokens(normalizedContent);
      const hardLimitChars = tokenLimitToMaxChars(this.#limits.hardLimitTokens);

      // 唯一物理安全阀：绝不写入超过 hardLimitTokens 的快照；弹性区内（<= hardLimitTokens）一律放行落盘。
      if (nextTokens > this.#limits.hardLimitTokens) {
        return {
          ok: false,
          reason: "hard_limit_exceeded",
          currentTokens: nextTokens,
          hardLimitTokens: this.#limits.hardLimitTokens,
          excessTokens: nextTokens - this.#limits.hardLimitTokens,
          currentChars: charCount,
          attemptedContent: normalizedContent,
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
            isCompact: false,
            prevTokens,
            nextTokens,
            snapshot: Object.freeze({ ...current, referencedNodeIds: Object.freeze(mergedNodeIds) }),
          };
        }
        return {
          ok: true,
          changed: false,
          isCompact: false,
          prevTokens,
          nextTokens,
          snapshot: current,
        };
      }

      if (current === undefined && normalizedContent.length === 0) {
        const emptySnapshot: WorkingCanvasProjection = Object.freeze({
          canvasVersion: 0,
          sha256Hash: hash,
          contentMarkdown: "",
          charCount: 0,
          hardLimitChars,
          estimatedTokens: 0,
          hardLimitTokens: this.#limits.hardLimitTokens,
          referencedNodeIds: Object.freeze(mergedNodeIds),
          updatedAt: this.#now().toISOString(),
        });
        return {
          ok: true,
          changed: false,
          isCompact: false,
          prevTokens: 0,
          nextTokens: 0,
          snapshot: emptySnapshot,
        };
      }

      // 客观 COMPACT 遥测判定：
      // 1) 编辑前已超过软压力线；或
      // 2) 本次提交导致估算 Token 数净减少；或
      // 3) 模型显式执行了 rewrite 重组精炼；或
      // 4) 调用方已显式标记为 COMPACT / compacted。
      const isCompactionCommit =
        wasOverSoftLimit
        || (current !== undefined && nextTokens < prevTokens)
        || usedRewrite
        || input.triggerReason === "COMPACT"
        || input.triggerReason.includes("compacted");
      const effectiveTriggerReason = isCompactionCommit ? "COMPACT" : input.triggerReason;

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
        hardLimitChars,
        effectiveTriggerReason,
        input.triggerSeq,
        createdAt,
      );

      return {
        ok: true,
        changed: true,
        isCompact: isCompactionCommit,
        prevTokens,
        nextTokens,
        snapshot: Object.freeze({
          canvasVersion: nextVersion,
          sha256Hash: hash,
          contentMarkdown: normalizedContent,
          charCount,
          hardLimitChars,
          estimatedTokens: nextTokens,
          hardLimitTokens: this.#limits.hardLimitTokens,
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
        estimatedTokens: estimateCanvasTokens(target.content_markdown),
        hardLimitTokens: this.#limits.hardLimitTokens,
        referencedNodeIds: Object.freeze(parseNodeIds(target.referenced_node_ids_json)),
        updatedAt: createdAt,
      });
    });
  }
}
