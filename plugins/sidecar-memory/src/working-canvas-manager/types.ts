import {
  CanvasEditOpSchema,
  type CanvasEditOp,
  type WorkingCanvasChapter,
  type WorkingCanvasProjection,
} from "@chorus-bot/contracts";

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

export interface CanvasSnapshotRow {
  readonly canvas_version: number;
  readonly sha256_hash: string;
  readonly content_markdown: string;
  readonly referenced_node_ids_json: string;
  readonly char_count: number;
  readonly hard_limit_chars: number;
  readonly created_at: string;
}

export interface CanvasChapterRow {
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
export class CanvasTransactionAbort extends Error {
  public readonly result: Exclude<ApplyCanvasEditsResult, { readonly ok: true }>;

  public constructor(result: Exclude<ApplyCanvasEditsResult, { readonly ok: true }>) {
    super(`Canvas transaction aborted: ${result.reason}`);
    this.name = "CanvasTransactionAbort";
    this.result = result;
  }
}
