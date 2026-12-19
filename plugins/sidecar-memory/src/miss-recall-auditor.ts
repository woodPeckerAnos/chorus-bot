import { randomUUID } from "node:crypto";
import type { RecalledMemoryNode } from "@chorus-bot/contracts";
import type { MemoryColdStore } from "./memory-cold-store.js";
import type { MemoryDatabase } from "./memory-db.js";

/**
 * 纠正、否决建议、重申前提或提醒“曾经说过”的轻量触发信号。
 * 不做枚举分类，仅用于决定是否启动低成本冷库反查。
 */
const CORRECTION_OR_REMINDER_SIGNAL =
  /(?:我(?:都|之前|早就|以前|刚才|上次|明明)?说过|不是说过|提过|告诉过你|忘了吗?|又忘了|不对|不是这个|不是那样|不行|不能吃|不能喝|别推荐|不要推荐|过敏|忌口|重申|强调过|早就讲过|没记住|记错了|搞错了|换一个吧|不要这个|我不吃|我不喝|我不用)/u;

/**
 * hybrid_online 漏检审计默认绝对语义地板。
 * 对齐实测 `doubao-embedding-vision-251215` 2048 维归一化点积分布：
 * 低于 0.42 的无关冷库节点即便 RRF 排位靠前，也不得记账为漏检。
 */
export const DEFAULT_MISS_AUDIT_MIN_COSINE_FLOOR = 0.42;
/** hybrid_online 漏检审计相对 Top-1 的最大余弦分差（Margin）。 */
export const DEFAULT_MISS_AUDIT_COSINE_MARGIN = 0.05;
/** 单轮最多记账的漏检节点数上限。 */
export const DEFAULT_MISS_AUDIT_MAX_PER_TURN = 2;
/** literal_fallback 离线降级路径下的确定性字面分地板。 */
export const DEFAULT_MISS_AUDIT_LITERAL_FLOOR = 0.25;
/** literal_fallback 离线降级路径下相对 Top-1 的最低分值比值。 */
export const DEFAULT_MISS_AUDIT_LITERAL_RATIO = 0.8;

/** 浮点减法边界容差，防止例如 `0.50 - 0.45 = 0.050000000000000044` 误判超限。 */
const FLOAT_EPSILON = 1e-9;

export interface MissRecallAuditorOptions {
  readonly now?: () => Date;
  /** `hybrid_online` 模式下的绝对语义相似度地板（默认 0.42）。 */
  readonly minCosineFloor?: number;
  /** `hybrid_online` 模式下相对 Top-1 的最大余弦分差（默认 0.05）。 */
  readonly cosineMargin?: number;
  /** 单轮最多记账的漏检节点数（默认 2）。 */
  readonly maxAuditsPerTurn?: number;
  /** `literal_fallback` 模式下的绝对字面分地板（默认 0.25）。 */
  readonly literalScoreFloor?: number;
  /** `literal_fallback` 模式下相对 Top-1 的最低分值比值（默认 0.8）。 */
  readonly literalTop1Ratio?: number;
}

export interface MissRecallAuditRecord {
  readonly auditId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly detectedSeq: number;
  readonly userCorrectionText: string;
  readonly missedNodeId: string;
  readonly retrievalScore: number;
  readonly surfacedToCanvasAgent: boolean;
  readonly createdAt: string;
}

interface AuditRow {
  readonly audit_id: string;
  readonly session_id: string;
  readonly turn_id: string;
  readonly detected_seq: number;
  readonly user_correction_text: string;
  readonly missed_node_id: string;
  readonly retrieval_score: number;
  readonly surfaced_to_canvas_agent: number;
  readonly created_at: string;
}

export function isCorrectionOrReminderUtterance(ownUtterance: string): boolean {
  return CORRECTION_OR_REMINDER_SIGNAL.test(ownUtterance);
}

/**
 * 漏检冷库反查审计器。
 *
 * 当用户在异步旁路中表现出纠正、否决建议或提醒“曾经说过”特征时，
 * 使用 `maxCreatedSeq: currentSeq - 1` 反查冷库旧节点：
 * 若高置信命中旧节点，且该节点既不在当前画布引用集合中、本轮也未通过 `memory_recall` 召回，
 * 则记录到 `miss_recall_audits` 并作为客观漏检上下文喂给本轮 `AutonomousMemoryPlanner`。
 */
export class MissRecallAuditor {
  readonly #db: MemoryDatabase;
  readonly #coldStore: MemoryColdStore;
  readonly #now: () => Date;
  readonly #minCosineFloor: number;
  readonly #cosineMargin: number;
  readonly #maxAuditsPerTurn: number;
  readonly #literalScoreFloor: number;
  readonly #literalTop1Ratio: number;

  public constructor(
    db: MemoryDatabase,
    coldStore: MemoryColdStore,
    options: MissRecallAuditorOptions = {},
  ) {
    this.#db = db;
    this.#coldStore = coldStore;
    this.#now = options.now ?? (() => new Date());
    this.#minCosineFloor = options.minCosineFloor ?? DEFAULT_MISS_AUDIT_MIN_COSINE_FLOOR;
    this.#cosineMargin = options.cosineMargin ?? DEFAULT_MISS_AUDIT_COSINE_MARGIN;
    this.#maxAuditsPerTurn = Math.max(
      1,
      Math.floor(options.maxAuditsPerTurn ?? DEFAULT_MISS_AUDIT_MAX_PER_TURN),
    );
    this.#literalScoreFloor = options.literalScoreFloor ?? DEFAULT_MISS_AUDIT_LITERAL_FLOOR;
    this.#literalTop1Ratio = options.literalTop1Ratio ?? DEFAULT_MISS_AUDIT_LITERAL_RATIO;
  }

  public async auditTurn(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly detectedSeq: number;
    readonly ownUtterance: string;
    readonly currentCanvasReferencedNodeIds: readonly string[];
    readonly recalledNodeIdsInTurn: readonly string[];
    /** 允许在无显式关键词但上层检测到否定上下文时强制执行低成本反查。 */
    readonly forceCheck?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<readonly RecalledMemoryNode[]> {
    if (input.detectedSeq <= 1) return [];
    const triggered =
      input.forceCheck === true || isCorrectionOrReminderUtterance(input.ownUtterance);
    if (!triggered) return [];

    const recallResult = await this.#coldStore.recall({
      sessionId: input.sessionId,
      query: input.ownUtterance,
      maxCreatedSeq: input.detectedSeq - 1,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });

    if (recallResult.nodes.length === 0) return [];

    const canvasRefs = new Set(input.currentCanvasReferencedNodeIds);
    const recalledThisTurn = new Set(input.recalledNodeIdsInTurn);

    // 1. 排除已在当前画布引用或本轮已由显式 memory_recall 召回的节点。
    const eligible = recallResult.nodes.filter(
      (node) => !canvasRefs.has(node.nodeId) && !recalledThisTurn.has(node.nodeId),
    );
    if (eligible.length === 0) return [];

    const missed =
      recallResult.mode === "hybrid_online"
        ? this.#filterHybridCandidates(eligible)
        : this.#filterLiteralFallbackCandidates(eligible);
    if (missed.length === 0) return [];

    const createdAt = this.#now().toISOString();
    this.#db.transaction(() => {
      for (const node of missed) {
        this.#db
          .prepare(`
          INSERT INTO miss_recall_audits (
            audit_id, session_id, turn_id, detected_seq, user_correction_text,
            missed_node_id, retrieval_score, surfaced_to_canvas_agent, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
        `)
          .run(
            `audit_${randomUUID()}`,
            input.sessionId,
            input.turnId,
            input.detectedSeq,
            input.ownUtterance,
            node.nodeId,
            node.rawCosine ?? node.score,
            createdAt,
          );
      }
    });

    return Object.freeze(missed);
  }

  /**
   * `hybrid_online` 主路径过滤：
   * 摒弃纯秩次 RRF 阈值，改用原始余弦相似度（`rawCosine`）绝对地板 + Top-1 相对 Margin 过滤，
   * 消除无关冷库节点仅靠双通道靠前排位被误记账的问题。
   */
  #filterHybridCandidates(eligible: readonly RecalledMemoryNode[]): readonly RecalledMemoryNode[] {
    const withCosine = eligible
      .filter(
        (node): node is RecalledMemoryNode & { readonly rawCosine: number } =>
          typeof node.rawCosine === "number" && Number.isFinite(node.rawCosine),
      )
      .sort((left, right) => right.rawCosine - left.rawCosine);

    const top1 = withCosine[0];
    if (top1 === undefined || top1.rawCosine < this.#minCosineFloor - FLOAT_EPSILON) {
      return [];
    }

    const top1Cosine = top1.rawCosine;
    return withCosine
      .filter(
        (node) =>
          node.rawCosine >= this.#minCosineFloor - FLOAT_EPSILON &&
          top1Cosine - node.rawCosine <= this.#cosineMargin + FLOAT_EPSILON,
      )
      .slice(0, this.#maxAuditsPerTurn);
  }

  /**
   * `literal_fallback` 离线/无 Key 降级路径过滤：
   * 保留确定性字面分地板，并叠加相对 Top-1 分值比值过滤与单轮上限，确保 Mock/离线单测稳定无误报。
   */
  #filterLiteralFallbackCandidates(
    eligible: readonly RecalledMemoryNode[],
  ): readonly RecalledMemoryNode[] {
    const aboveFloor = [...eligible]
      .filter((node) => node.score >= this.#literalScoreFloor - FLOAT_EPSILON)
      .sort((left, right) => right.score - left.score);

    const top1 = aboveFloor[0];
    if (top1 === undefined) return [];

    const minRelativeScore = top1.score * this.#literalTop1Ratio - FLOAT_EPSILON;
    return aboveFloor
      .filter((node) => node.score >= minRelativeScore)
      .slice(0, this.#maxAuditsPerTurn);
  }

  public listAudits(sessionId: string): readonly MissRecallAuditRecord[] {
    const rows = this.#db
      .prepare(`
      SELECT audit_id, session_id, turn_id, detected_seq, user_correction_text,
             missed_node_id, retrieval_score, surfaced_to_canvas_agent, created_at
      FROM miss_recall_audits
      WHERE session_id = ?
      ORDER BY detected_seq DESC, rowid DESC
    `)
      .all(sessionId) as unknown as readonly AuditRow[];
    return Object.freeze(
      rows.map((row) =>
        Object.freeze({
          auditId: row.audit_id,
          sessionId: row.session_id,
          turnId: row.turn_id,
          detectedSeq: Number(row.detected_seq),
          userCorrectionText: row.user_correction_text,
          missedNodeId: row.missed_node_id,
          retrievalScore: Number(row.retrieval_score),
          surfacedToCanvasAgent: row.surfaced_to_canvas_agent === 1,
          createdAt: row.created_at,
        }),
      ),
    );
  }
}
