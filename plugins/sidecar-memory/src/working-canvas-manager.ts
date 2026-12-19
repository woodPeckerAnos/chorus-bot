import { createHash } from "node:crypto";
import {
  CanvasEditOpSchema,
  type CanvasEditOp,
  type WorkingCanvasChapter,
  type WorkingCanvasProjection,
} from "@chorus-bot/contracts";
import type { MemoryDatabase } from "./memory-db.js";
import { estimateCanvasTokens, truncateCanvasTextByTokens } from "./text.js";

export { CanvasEditOpSchema, type CanvasEditOp };

/** Freehand 式三档弹性 Token 水位默认值（纯物理量纲，不附带机械压缩规则，仅约束当前活跃页本体）。 */
export const DEFAULT_CANVAS_TARGET_TOKENS = 900;
export const DEFAULT_CANVAS_SOFT_LIMIT_TOKENS = 1_200;
export const DEFAULT_CANVAS_HARD_LIMIT_TOKENS = 2_000;

/**
 * 新页起步物理容量默认占比：一次有效 `seal_and_fork` 必须至少为新页腾出 50% 的成长空间
 *（例如 `hardLimitTokens = 2000` 时默认 `forkCarryOverMaxTokens = 1000`），防止“原样搬家式假翻页”。
 */
export const DEFAULT_FORK_CARRY_OVER_RATIO = 0.5;

/**
 * 单条章节摘要的建议长度预算（V2.2b）：
 * 在 `seal_and_fork` 契约说明中向模型客观透出（1–2 句完整短句，建议 `<= 110 tokens`，含精确起止日期与核心事件锚点），
 * 为 `DEFAULT_CHAPTER_SUMMARY_MAX_TOKENS (140)` 物理护栏留出自然缓冲，从源头避免触发截断。
 */
export const DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS = 110;

/**
 * 单条章节摘要的宽松物理 Token 护栏（V2.2b 从 100 放宽至 140）：
 * 既避免多会话 Epoch 摘要关键日期被硬腰斩，又确保 `## Archived Chapters (Cold Store Index)`
 * 只读目录永远保持轻量指针形态，不失控膨胀。
 */
export const DEFAULT_CHAPTER_SUMMARY_MAX_TOKENS = 140;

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
  /** 物理安全阀（常规编辑的硬墙，仅约束当前活跃页本体）。 */
  readonly hardLimitTokens: number;
  /**
   * 翻页新页起步物理容量上限（默认 `Math.floor(hardLimitTokens * 0.5)`，即 1000 tokens）：
   * 纯物理腾空护栏，要求 `seal_and_fork` 的 `carryOverMarkdown` 至少腾出 50% 净成长空间，
   * 杜绝把旧页几乎原样复制到新页导致的高频假翻页。
   */
  readonly forkCarryOverMaxTokens: number;
}

/**
 * 画布水位配置输入：主口径为 Token 三档 + 新页起步上限；同时兼容旧版 `*Chars` 键名（1:1 映射为 Token）。
 */
export interface WorkingCanvasLimitsInput {
  readonly targetTokens?: number;
  readonly softLimitTokens?: number;
  readonly hardLimitTokens?: number;
  readonly forkCarryOverMaxTokens?: number;
  /** @deprecated 请改用 `targetTokens`。 */
  readonly targetChars?: number;
  /** @deprecated 请改用 `softLimitTokens`。 */
  readonly softLimitChars?: number;
  /** @deprecated 请改用 `hardLimitTokens`。 */
  readonly hardLimitChars?: number;
}

/**
 * 当前活跃页原始状态视图（不包含上方只读章节目录），
 * 同时附带 `archivedIndexTokens` 与 `totalProjectionTokens` 三口径客观读数，
 * 供异步整理器构造 `[meter]` 与编辑上下文，确保 `replace` / `append` / `rewrite` 严格靶向活跃页本体。
 */
export interface ActiveCanvasPageState {
  readonly canvasVersion: number;
  readonly activeMarkdown: string;
  readonly activeTokens: number;
  readonly activeChars: number;
  /** 上方只读 `## Archived Chapters` 目录区占用的估算 Token 数（无章节时为 0）。 */
  readonly archivedIndexTokens: number;
  /** 完整复合投影（只读目录 + 当前活跃页）的总估算 Token 数。 */
  readonly totalProjectionTokens: number;
  readonly referencedNodeIds: readonly string[];
  readonly chapters: readonly WorkingCanvasChapter[];
  readonly chapterCount: number;
  readonly updatedAt: string;
}

interface CanvasSnapshotRow {
  readonly canvas_version: number;
  readonly sha256_hash: string;
  readonly content_markdown: string;
  readonly referenced_node_ids_json: string;
  readonly char_count: number;
  readonly hard_limit_chars: number;
  readonly created_at: string;
}

interface CanvasChapterRow {
  readonly id: number;
  readonly session_id: string;
  readonly chapter_index: number;
  readonly summary: string;
  readonly archived_markdown: string;
  readonly source_snapshot_version: number;
  readonly estimated_tokens: number;
  readonly created_at: string;
}

export type ApplyCanvasEditsResult =
  | {
      readonly ok: true;
      readonly changed: boolean;
      /** 本次落盘是否被客观归类为 COMPACT（非翻页场景下：超软水位、Token 净减少、rewrite 或显式标记）。 */
      readonly isCompact: boolean;
      /** 本次提交是否通过 `seal_and_fork` 成功封存了旧活跃页并开启新页。 */
      readonly forked: boolean;
      /** 若本次提交封存了新章节，返回最后封存的不可变章节记录。 */
      readonly sealedChapter?: WorkingCanvasChapter;
      /** 本次提交完成后该会话的累计已封存章节总数。 */
      readonly chapterCount: number;
      /** 编辑前活跃页本体的估算 Token 数。 */
      readonly prevTokens: number;
      /** 编辑后活跃页本体的估算 Token 数。 */
      readonly nextTokens: number;
      /** 完整只读投影（存在已封存章节时自动在活跃页上方拼接 `## Archived Chapters` 目录，sha256 对完整投影计算）。 */
      readonly snapshot: WorkingCanvasProjection;
    }
  | {
      readonly ok: false;
      readonly reason: "hard_limit_exceeded";
      readonly currentTokens: number;
      readonly hardLimitTokens: number;
      readonly excessTokens: number;
      readonly currentChars: number;
      /** 本次被物理安全阀拦截的超限候选活跃页全文，供原地裁切重试或翻页交接使用。 */
      readonly attemptedContent: string;
    }
  | {
      readonly ok: false;
      readonly reason: "fork_carry_over_limit_exceeded";
      /** 模型刚生成的超限 `carryOverMarkdown` 估算 Token 数。 */
      readonly proposedTokens: number;
      /** 当前配置的翻页新页起步物理上限（`forkCarryOverMaxTokens`）。 */
      readonly limitTokens: number;
      /** 精确超额 Token 数（`proposedTokens - limitTokens`）。 */
      readonly overByTokens: number;
      readonly currentChars: number;
      /** 被物理起步护栏拦截的 `carryOverMarkdown` 草稿全文，供轻装精简重试直接反馈给模型。 */
      readonly attemptedContent: string;
      /** 伴随本次超限翻页提交的章节摘要草稿。 */
      readonly attemptedChapterSummary: string;
    }
  | {
      readonly ok: false;
      readonly reason: "duplicate_chapter_rejected";
      readonly duplicateBy: "source_snapshot_version" | "archived_markdown_hash";
      readonly sourceSnapshotVersion: number;
      readonly existingChapterIndex: number;
    }
  | {
      readonly ok: false;
      readonly reason: "old_text_not_found";
      readonly missingOldText: string;
    };

/**
 * 内部事务回滚哨兵：用于在 SQLite 事务内已发生临时写入（如封存旧章）但最终校验失败时，
 * 通过抛错强制 `MemoryDatabase.transaction()` 执行真正的 `ROLLBACK;`，确保零脏写。
 */
class CanvasTransactionAbort extends Error {
  public readonly result: Exclude<ApplyCanvasEditsResult, { readonly ok: true }>;

  public constructor(result: Exclude<ApplyCanvasEditsResult, { readonly ok: true }>) {
    super(`Canvas transaction aborted: ${result.reason}`);
    this.name = "CanvasTransactionAbort";
    this.result = result;
  }
}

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
 * 确保 SQLite 兼容列 `hard_limit_chars` 在任何合法活跃页快照下始终满足 `char_count <= hard_limit_chars`。
 */
function tokenLimitToMaxChars(hardLimitTokens: number): number {
  return hardLimitTokens * 4;
}

function toChapter(row: CanvasChapterRow): WorkingCanvasChapter {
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
  const parts = [
    indexSection,
    "",
    `## Active Working Canvas (Page ${pageNumber})`,
    activeMarkdown,
  ];
  return parts.join("\n").trimEnd();
}

function toProjection(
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
  const hardLimitTokens = fallbackHardLimitTokens
    ?? Math.max(1, Math.round(hardLimitChars / 4));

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
  const forkCarryOverMaxTokens = Math.floor(
    limits?.forkCarryOverMaxTokens ?? Math.max(1, Math.floor(hardLimitTokens * DEFAULT_FORK_CARRY_OVER_RATIO)),
  );
  if (
    !Number.isFinite(targetTokens) || targetTokens <= 0
    || !Number.isFinite(softLimitTokens) || softLimitTokens < targetTokens
    || !Number.isFinite(hardLimitTokens) || hardLimitTokens < softLimitTokens
    || !Number.isFinite(forkCarryOverMaxTokens)
    || forkCarryOverMaxTokens <= 0
    || forkCarryOverMaxTokens > hardLimitTokens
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

/**
 * Autonomous 无枚举自由有界工作记忆画布管理器（支持 V2.1.3a 轻装 `seal_and_fork` 写满翻页通道）。
 *
 * 核心不变量：
 * 1. `working_canvas_snapshots.content_markdown` 始终只持久化「当前活跃页本体」，
 *    绝不混入上方只读目录，因此 `replace` / `append` / `rewrite` 与 `hardLimitTokens` 严格靶向活跃页；
 * 2. `working_canvas_chapters` 独立保存不可变旧页归档（严禁写入 `memory_nodes` 污染冷库）；
 * 3. 物理腾空护栏 `forkCarryOverMaxTokens`（默认 `hardLimitTokens * 0.5 = 1000`）：
 *    `seal_and_fork` 的 `carryOverMarkdown` 必须 `<= forkCarryOverMaxTokens`，保证每次有效翻页至少腾出 50% 净成长空间，
 *    否则整事务回滚、零脏写；
 * 4. 确定性防重守卫：禁止对已归档的同一 `sourceSnapshotVersion` 或与最新章 `archived_markdown` 哈希完全一致的页面重复封章；
 * 5. `getCurrentSnapshot()` 输出「只读章节目录 + 当前活跃页」复合投影，并对完整投影计算 `sha256Hash`，
 *    无缝维持 KV-Cache 去重与字节稳定契约。
 */
export class WorkingCanvasManager {
  readonly #db: MemoryDatabase;
  readonly #limits: WorkingCanvasLimits;
  readonly #chapterSummaryMaxTokens: number;
  readonly #now: () => Date;

  public constructor(
    db: MemoryDatabase,
    options: {
      readonly limits?: WorkingCanvasLimitsInput;
      readonly chapterSummaryMaxTokens?: number;
      readonly now?: () => Date;
    } = {},
  ) {
    this.#db = db;
    this.#limits = validateLimits(options.limits);
    this.#chapterSummaryMaxTokens = Math.max(
      16,
      Math.floor(options.chapterSummaryMaxTokens ?? DEFAULT_CHAPTER_SUMMARY_MAX_TOKENS),
    );
    this.#now = options.now ?? (() => new Date());
  }

  public get limits(): WorkingCanvasLimits {
    return this.#limits;
  }

  /** 按 `chapter_index ASC` 读取指定会话的全部不可变已封存章节。 */
  public listChapters(sessionId: string): readonly WorkingCanvasChapter[] {
    const rows = this.#db.prepare(`
      SELECT id, session_id, chapter_index, summary, archived_markdown,
             source_snapshot_version, estimated_tokens, created_at
      FROM working_canvas_chapters
      WHERE session_id = ?
      ORDER BY chapter_index ASC
    `).all(sessionId) as unknown as readonly CanvasChapterRow[];
    return Object.freeze(rows.map(toChapter));
  }

  /** 读取指定会话当前的已封存章节数量。 */
  public getChapterCount(sessionId: string): number {
    const row = this.#db.prepare(`
      SELECT COUNT(*) AS cnt
      FROM working_canvas_chapters
      WHERE session_id = ?
    `).get(sessionId) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /**
   * 读取当前活跃页的原始可编辑状态（不含只读章节目录拼接头），
   * 同时返回 `archivedIndexTokens` 与 `totalProjectionTokens` 三口径客观 Token 读数，
   * 供 `MemorySidecar` 构造 `[meter]` 与编辑上下文。
   */
  public getActivePageState(sessionId: string): ActiveCanvasPageState | undefined {
    const row = this.#getLatestSnapshotRow(sessionId);
    if (row === undefined) return undefined;
    const chapters = this.listChapters(sessionId);
    const activeMarkdown = row.content_markdown;
    const activeTokens = estimateCanvasTokens(activeMarkdown);
    const archivedIndexTokens = chapters.length > 0
      ? estimateCanvasTokens(renderArchivedChaptersIndex(chapters))
      : 0;
    const totalProjectionTokens = chapters.length > 0
      ? estimateCanvasTokens(renderWorkingCanvasProjection(activeMarkdown, chapters))
      : activeTokens;

    return Object.freeze({
      canvasVersion: Number(row.canvas_version),
      activeMarkdown,
      activeTokens,
      activeChars: Number(row.char_count),
      archivedIndexTokens,
      totalProjectionTokens,
      referencedNodeIds: Object.freeze(parseNodeIds(row.referenced_node_ids_json)),
      chapters,
      chapterCount: chapters.length,
      updatedAt: row.created_at,
    });
  }

  /**
   * 读取面向表达层与内核 MindState 的只读复合画布投影：
   * 若存在已封存章节，自动将 `## Archived Chapters (Cold Store Index)` 拼接在活跃页上方，
   * 并对完整渲染文本计算 `sha256Hash`。
   */
  public getCurrentSnapshot(sessionId: string): WorkingCanvasProjection | undefined {
    const row = this.#getLatestSnapshotRow(sessionId);
    if (row === undefined) return undefined;
    const chapters = this.listChapters(sessionId);
    return toProjection(row, chapters, this.#limits.hardLimitTokens);
  }

  /** 判定当前活跃页本体是否超过软压力线（仅度量活跃页，不含上方只读章节目录）。 */
  public isOverSoftLimit(snapshot: WorkingCanvasProjection | undefined): boolean {
    if (snapshot === undefined) return false;
    const activeTokens = snapshot.activePageTokens
      ?? snapshot.estimatedTokens
      ?? estimateCanvasTokens(snapshot.contentMarkdown);
    return activeTokens > this.#limits.softLimitTokens;
  }

  /**
   * 显式原子翻页入口（`seal_and_fork`）：
   * 复用与 `applyEdits` 完全一致的 SQLite 单事务逻辑，强制执行：
   * 1. 确定性防重复封章守卫（同 `sourceSnapshotVersion` 或同 `archived_markdown` sha256 直接拒绝）；
   * 2. 纯物理新页起步护栏（`estimateCanvasTokens(carryOverMarkdown) <= forkCarryOverMaxTokens`）；
   * 3. 任一条件不满足时整事务回滚，确保 `working_canvas_chapters` 与 `working_canvas_snapshots` 零脏写。
   */
  public sealAndFork(input: {
    readonly sessionId: string;
    readonly chapterSummary: string;
    readonly carryOverMarkdown: string;
    readonly referencedNodeIdsToAdd?: readonly string[];
    readonly triggerSeq: number;
  }): ApplyCanvasEditsResult {
    return this.applyEdits({
      sessionId: input.sessionId,
      edits: [{
        op: "seal_and_fork",
        chapterSummary: input.chapterSummary,
        carryOverMarkdown: input.carryOverMarkdown,
      }],
      ...(input.referencedNodeIdsToAdd !== undefined
        ? { referencedNodeIdsToAdd: input.referencedNodeIdsToAdd }
        : {}),
      triggerReason: "FORK",
      triggerSeq: input.triggerSeq,
    });
  }

  /**
   * 原子应用画布编辑操作（`replace` / `append` / `rewrite` / `seal_and_fork`）。
   *
   * 关键事务语义：
   * - `replace` / `append` / `rewrite` 始终仅作用于当前活跃页本体，绝不篡改已封存章节目录；
   * - `seal_and_fork` 在同一个 SQLite 事务内：① 校验防重守卫（同 `sourceSnapshotVersion` 或同 `archived_markdown` 哈希拒绝重复封章），
   *   ② 将当前非空活跃页不可变归档至 `working_canvas_chapters`，③ 校验新页 `carryOverMarkdown <= forkCarryOverMaxTokens`
   *   （并 `<= hardLimitTokens`）后按 `trigger_reason = 'FORK'` 落盘至 `working_canvas_snapshots`；
   * - 若常规编辑超 `hardLimitTokens`、翻页起步超 `forkCarryOverMaxTokens` 或触发防重守卫，
   *   通过 `CanvasTransactionAbort` 触发 SQLite 整事务回滚，确保两张表均零脏写；
   * - 仅当完整渲染投影的 `sha256Hash` 发生变化时才递增 `canvas_version` 并写入新快照，维持 KV-Cache 去重契约。
   */
  public applyEdits(input: {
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
  }): ApplyCanvasEditsResult {
    try {
      return this.#db.transaction(() => {
        const currentRow = this.#getLatestSnapshotRow(input.sessionId);
        const existingChapters = this.listChapters(input.sessionId);
        const prevActiveContent = currentRow?.content_markdown ?? "";
        const prevTokens = estimateCanvasTokens(prevActiveContent);
        const wasOverSoftLimit = prevTokens > this.#limits.softLimitTokens;
        const currentProjection = currentRow === undefined
          ? undefined
          : toProjection(currentRow, existingChapters, this.#limits.hardLimitTokens);

        let nextActiveContent = prevActiveContent;
        let usedRewrite = false;
        let usedFork = false;
        let forkAttempted = false;
        let latestAttemptedSummary = "";
        const createdAt = this.#now().toISOString();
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
                latestChapter !== undefined
                && sha256(pageToArchive) === sha256(latestChapter.archivedMarkdown.trimEnd())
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
                this.#chapterSummaryMaxTokens,
              );
              const archivedTokens = estimateCanvasTokens(pageToArchive);
              const insertChapter = this.#db.prepare(`
                INSERT INTO working_canvas_chapters (
                  session_id, chapter_index, summary, archived_markdown,
                  source_snapshot_version, estimated_tokens, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
              `).run(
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
        const hardLimitChars = tokenLimitToMaxChars(this.#limits.hardLimitTokens);

        // 翻页新页起步物理腾空护栏：默认要求新页 carryOverMarkdown <= forkCarryOverMaxTokens（1000），
        // 若调用方显式提供单次兜底上限（如大跨度 Epoch 末次轻装重试的 softLimitTokens = 1200），
        // 仍强制钳制 <= hardLimitTokens（2000）；超限时整事务回滚，绝不提交假翻页或残留幽灵章节。
        const effectiveForkCarryOverLimit = input.forkCarryOverLimitOverrideTokens !== undefined
          && Number.isFinite(input.forkCarryOverLimitOverrideTokens)
          ? Math.min(
              this.#limits.hardLimitTokens,
              Math.max(1, Math.floor(input.forkCarryOverLimitOverrideTokens)),
            )
          : this.#limits.forkCarryOverMaxTokens;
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
        if (nextActiveTokens > this.#limits.hardLimitTokens) {
          throw new CanvasTransactionAbort({
            ok: false,
            reason: "hard_limit_exceeded",
            currentTokens: nextActiveTokens,
            hardLimitTokens: this.#limits.hardLimitTokens,
            excessTokens: nextActiveTokens - this.#limits.hardLimitTokens,
            currentChars: activeCharCount,
            attemptedContent: normalizedActiveContent,
          });
        }

        // 对「只读章节目录 + 当前活跃页」完整渲染文本计算 sha256，维持 KV-Cache 去重与字节稳定契约。
        const projectedMarkdown = renderWorkingCanvasProjection(normalizedActiveContent, nextChapters);
        const projectedHash = sha256(projectedMarkdown);
        const projectedTokens = estimateCanvasTokens(projectedMarkdown);
        const projectedChars = unicodeCharCount(projectedMarkdown);

        const mergedNodeIds = [
          ...new Set([
            ...(currentProjection?.referencedNodeIds ?? []),
            ...(input.referencedNodeIdsToAdd ?? []).map((id) => id.trim()).filter((id) => id.length > 0),
          ]),
        ];

        // 仅当完整投影的 sha256_hash 发生变化时递增版本号并落盘快照。
        if (currentProjection !== undefined && projectedHash === currentProjection.sha256Hash) {
          if (mergedNodeIds.length > currentProjection.referencedNodeIds.length) {
            this.#db.prepare(`
              UPDATE working_canvas_snapshots
              SET referenced_node_ids_json = ?
              WHERE session_id = ? AND canvas_version = ?
            `).run(JSON.stringify(mergedNodeIds), input.sessionId, currentProjection.canvasVersion);
            return {
              ok: true,
              changed: false,
              isCompact: false,
              forked: false,
              chapterCount: nextChapters.length,
              prevTokens,
              nextTokens: nextActiveTokens,
              snapshot: Object.freeze({ ...currentProjection, referencedNodeIds: Object.freeze(mergedNodeIds) }),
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

        if (currentProjection === undefined && normalizedActiveContent.length === 0 && nextChapters.length === 0) {
          const emptySnapshot: WorkingCanvasProjection = Object.freeze({
            canvasVersion: 0,
            sha256Hash: projectedHash,
            contentMarkdown: "",
            charCount: 0,
            hardLimitChars,
            estimatedTokens: 0,
            activePageTokens: 0,
            archivedChapterCount: 0,
            hardLimitTokens: this.#limits.hardLimitTokens,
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
        const isCompactionCommit = !usedFork && (
          wasOverSoftLimit
          || (currentProjection !== undefined && nextActiveTokens < prevTokens)
          || usedRewrite
          || input.triggerReason === "COMPACT"
          || input.triggerReason.includes("compacted")
        );
        const effectiveTriggerReason = usedFork
          ? "FORK"
          : (isCompactionCommit ? "COMPACT" : input.triggerReason);

        const nextVersion = (currentProjection?.canvasVersion ?? 0) + 1;
        this.#db.prepare(`
          INSERT INTO working_canvas_snapshots (
            session_id, canvas_version, sha256_hash, content_markdown,
            referenced_node_ids_json, char_count, hard_limit_chars,
            trigger_reason, trigger_seq, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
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
            hardLimitTokens: this.#limits.hardLimitTokens,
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

      const latest = this.#getLatestSnapshotRow(input.sessionId);
      const chapters = this.listChapters(input.sessionId);
      const nextVersion = (latest !== undefined ? Number(latest.canvas_version) : 0) + 1;
      const createdAt = this.#now().toISOString();
      const projectedMarkdown = renderWorkingCanvasProjection(target.content_markdown, chapters);
      const projectedHash = sha256(projectedMarkdown);

      this.#db.prepare(`
        INSERT INTO working_canvas_snapshots (
          session_id, canvas_version, sha256_hash, content_markdown,
          referenced_node_ids_json, char_count, hard_limit_chars,
          trigger_reason, trigger_seq, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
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
        this.#limits.hardLimitTokens,
      );
    });
  }

  #getLatestSnapshotRow(sessionId: string): CanvasSnapshotRow | undefined {
    return this.#db.prepare(`
      SELECT canvas_version, sha256_hash, content_markdown, referenced_node_ids_json,
             char_count, hard_limit_chars, created_at
      FROM working_canvas_snapshots
      WHERE session_id = ?
      ORDER BY canvas_version DESC
      LIMIT 1
    `).get(sessionId) as unknown as CanvasSnapshotRow | undefined;
  }
}
