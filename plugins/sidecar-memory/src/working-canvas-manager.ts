/**
 * WorkingCanvasManager 模块入口。
 *
 * 负责 WorkingCanvas 快照、章节与三档水位线的持久化管理，对外提供读写、归档与回滚 API。
 * 子模块位于 `./working-canvas-manager/`：`types.ts` 定义公开类型，`projection.ts`
 * 负责投影渲染与限制校验，`edits.ts` 负责事务化编辑、章节操作和版本回滚。
 */
import type { WorkingCanvasChapter, WorkingCanvasProjection } from "@chorus-bot/contracts";
import type { MemoryDatabase } from "./memory-db.js";
import { estimateCanvasTokens } from "./text.js";
import {
  applyCanvasEdits,
  countCanvasChapters,
  listCanvasChapters,
  readLatestSnapshotRow,
  rollbackCanvasToVersion,
  type ApplyCanvasEditsInput,
  type WorkingCanvasStoreContext,
} from "./working-canvas-manager/edits.js";
import {
  parseNodeIds,
  renderArchivedChaptersIndex,
  renderWorkingCanvasProjection,
  toProjection,
  validateLimits,
} from "./working-canvas-manager/projection.js";
import {
  DEFAULT_CHAPTER_SUMMARY_MAX_TOKENS,
  type ActiveCanvasPageState,
  type ApplyCanvasEditsResult,
  type WorkingCanvasLimits,
  type WorkingCanvasLimitsInput,
} from "./working-canvas-manager/types.js";

export {
  CanvasEditOpSchema,
  DEFAULT_CANVAS_HARD_LIMIT_CHARS,
  DEFAULT_CANVAS_HARD_LIMIT_TOKENS,
  DEFAULT_CANVAS_SOFT_LIMIT_CHARS,
  DEFAULT_CANVAS_SOFT_LIMIT_TOKENS,
  DEFAULT_CANVAS_TARGET_CHARS,
  DEFAULT_CANVAS_TARGET_TOKENS,
  DEFAULT_CHAPTER_SUMMARY_MAX_TOKENS,
  DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS,
  DEFAULT_FORK_CARRY_OVER_RATIO,
  type ActiveCanvasPageState,
  type ApplyCanvasEditsResult,
  type CanvasEditOp,
  type WorkingCanvasLimits,
  type WorkingCanvasLimitsInput,
} from "./working-canvas-manager/types.js";
export {
  renderArchivedChaptersIndex,
  renderWorkingCanvasProjection,
  sanitizeChapterSummary,
} from "./working-canvas-manager/projection.js";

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
    return listCanvasChapters(this.#db, sessionId);
  }

  /** 读取指定会话当前的已封存章节数量。 */
  public getChapterCount(sessionId: string): number {
    return countCanvasChapters(this.#db, sessionId);
  }

  /**
   * 读取当前活跃页的原始可编辑状态（不含只读章节目录拼接头），
   * 同时返回 `archivedIndexTokens` 与 `totalProjectionTokens` 三口径客观 Token 读数，
   * 供 `MemorySidecar` 构造 `[meter]` 与编辑上下文。
   */
  public getActivePageState(sessionId: string): ActiveCanvasPageState | undefined {
    const row = readLatestSnapshotRow(this.#db, sessionId);
    if (row === undefined) return undefined;
    const chapters = this.listChapters(sessionId);
    const activeMarkdown = row.content_markdown;
    const activeTokens = estimateCanvasTokens(activeMarkdown);
    const archivedIndexTokens =
      chapters.length > 0 ? estimateCanvasTokens(renderArchivedChaptersIndex(chapters)) : 0;
    const totalProjectionTokens =
      chapters.length > 0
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
    const row = readLatestSnapshotRow(this.#db, sessionId);
    if (row === undefined) return undefined;
    const chapters = this.listChapters(sessionId);
    return toProjection(row, chapters, this.#limits.hardLimitTokens);
  }

  /** 判定当前活跃页本体是否超过软压力线（仅度量活跃页，不含上方只读章节目录）。 */
  public isOverSoftLimit(snapshot: WorkingCanvasProjection | undefined): boolean {
    if (snapshot === undefined) return false;
    const activeTokens =
      snapshot.activePageTokens ??
      snapshot.estimatedTokens ??
      estimateCanvasTokens(snapshot.contentMarkdown);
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
      edits: [
        {
          op: "seal_and_fork",
          chapterSummary: input.chapterSummary,
          carryOverMarkdown: input.carryOverMarkdown,
        },
      ],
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
  public applyEdits(input: ApplyCanvasEditsInput): ApplyCanvasEditsResult {
    return applyCanvasEdits(this.#storeContext(), input);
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
    return rollbackCanvasToVersion(this.#storeContext(), input);
  }

  #storeContext(): WorkingCanvasStoreContext {
    return {
      db: this.#db,
      limits: this.#limits,
      chapterSummaryMaxTokens: this.#chapterSummaryMaxTokens,
      now: this.#now,
    };
  }
}
