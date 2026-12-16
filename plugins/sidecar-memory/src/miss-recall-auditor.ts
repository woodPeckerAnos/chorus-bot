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

// RRF (k=60) 理论值：
// - 仅靠弱语义或字面单通道排第 1：1/61 ≈ 0.01639；
// - 双通道同时命中（语义 + 字面均召回）：>= 1/61 + 1/63 ≈ 0.0322。
// 漏检审计应优先匹配最高置信节点，若同轮仅 1 个节点远高于其他候选，绝不把次优弱相关节点一并记账。
const HYBRID_SCORE_THRESHOLD = 0.025;
const LITERAL_SCORE_THRESHOLD = 0.25;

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

  public constructor(
    db: MemoryDatabase,
    coldStore: MemoryColdStore,
    options: { readonly now?: () => Date } = {},
  ) {
    this.#db = db;
    this.#coldStore = coldStore;
    this.#now = options.now ?? (() => new Date());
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
    const triggered = input.forceCheck === true || isCorrectionOrReminderUtterance(input.ownUtterance);
    if (!triggered) return [];

    const recallResult = await this.#coldStore.recall({
      sessionId: input.sessionId,
      query: input.ownUtterance,
      topK: 3,
      maxCreatedSeq: input.detectedSeq - 1,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });

    if (recallResult.nodes.length === 0) return [];

    const threshold = recallResult.mode === "hybrid_online"
      ? HYBRID_SCORE_THRESHOLD
      : LITERAL_SCORE_THRESHOLD;
    const canvasRefs = new Set(input.currentCanvasReferencedNodeIds);
    const recalledThisTurn = new Set(input.recalledNodeIdsInTurn);

    const missed = recallResult.nodes.filter((node) =>
      node.score >= threshold
      && !canvasRefs.has(node.nodeId)
      && !recalledThisTurn.has(node.nodeId),
    );
    if (missed.length === 0) return [];

    const createdAt = this.#now().toISOString();
    this.#db.transaction(() => {
      for (const node of missed) {
        this.#db.prepare(`
          INSERT INTO miss_recall_audits (
            audit_id, session_id, turn_id, detected_seq, user_correction_text,
            missed_node_id, retrieval_score, surfaced_to_canvas_agent, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
        `).run(
          `audit_${randomUUID()}`,
          input.sessionId,
          input.turnId,
          input.detectedSeq,
          input.ownUtterance,
          node.nodeId,
          node.score,
          createdAt,
        );
      }
    });

    return Object.freeze(missed);
  }

  public listAudits(sessionId: string): readonly MissRecallAuditRecord[] {
    const rows = this.#db.prepare(`
      SELECT audit_id, session_id, turn_id, detected_seq, user_correction_text,
             missed_node_id, retrieval_score, surfaced_to_canvas_agent, created_at
      FROM miss_recall_audits
      WHERE session_id = ?
      ORDER BY detected_seq DESC, rowid DESC
    `).all(sessionId) as unknown as readonly AuditRow[];
    return Object.freeze(rows.map((row) => Object.freeze({
      auditId: row.audit_id,
      sessionId: row.session_id,
      turnId: row.turn_id,
      detectedSeq: Number(row.detected_seq),
      userCorrectionText: row.user_correction_text,
      missedNodeId: row.missed_node_id,
      retrievalScore: Number(row.retrieval_score),
      surfacedToCanvasAgent: row.surfaced_to_canvas_agent === 1,
      createdAt: row.created_at,
    })));
  }
}
