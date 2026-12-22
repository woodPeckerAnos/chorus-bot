/**
 * 前台 Epoch 翻页控制器模块入口。
 *
 * `EpochFlipController` 管理已提交轮次、尾部 overlap、成本门控与在途翻页状态，并
 * re-export 该模块的公开类型与默认值。配置、token 估算和门控评估位于
 * `./epoch-flip/cost-gate.ts`，配置和结果类型位于 `./epoch-flip/types.ts`。
 */
import type { ConversationMessage } from "@chorus-bot/store";
import type { LlmMessage } from "@chorus-bot/llm";
import { estimateMessagesTokens } from "./executive/output-spill.js";
import {
  groupAtomicLlmMessages,
  sliceAtomicLlmMessageGroups,
  validateAtomicToolGroupIntegrity,
} from "./epoch-flip/atomic-groups.js";
import {
  evaluateEpochCostGate,
  estimateTurnTokens,
  resolveEpochFlipConfig,
} from "./epoch-flip/cost-gate.js";
import type {
  CommitEpochFlipResult,
  EpochCommittedTurn,
  EpochCostGateEvaluation,
  EpochFlipConfig,
  EpochFlipConfigInput,
  EpochFlipTriggerReason,
  EpochSessionSnapshot,
  InFlightEpochFlip,
} from "./epoch-flip/types.js";

export {
  DEFAULT_CACHE_WRITE_READ_RATIO,
  DEFAULT_EPOCH_COST_HORIZON_TURNS,
  DEFAULT_EPOCH_FLIP_TOKENS,
  DEFAULT_EPOCH_FLIP_TURNS,
  DEFAULT_EPOCH_HARD_CEILING_TOKENS,
  DEFAULT_EPOCH_OVERLAP_TURNS,
} from "./epoch-flip/types.js";
export {
  evaluateEpochCostGate,
  estimateTurnTokens,
  resolveEpochFlipConfig,
} from "./epoch-flip/cost-gate.js";
export {
  groupAtomicLlmMessages,
  sliceAtomicLlmMessageGroups,
  validateAtomicToolGroupIntegrity,
  type AtomicLlmMessageGroup,
} from "./epoch-flip/atomic-groups.js";
export type {
  CommitEpochFlipResult,
  EpochCommittedTurn,
  EpochCostGateEvaluation,
  EpochFlipConfig,
  EpochFlipConfigInput,
  EpochFlipDecisionReason,
  EpochFlipTriggerReason,
  EpochSessionSnapshot,
  InFlightEpochFlip,
} from "./epoch-flip/types.js";

interface MutableEpochSession {
  readonly sessionId: string;
  turns: EpochCommittedTurn[];
  pendingUser?: { readonly turnId: string; readonly text: string };
  epochIndex: number;
  unpaidCacheDebt: number;
  /** 最近一次成功翻页实际释放的旧历史体积（每经过 1 轮按此值衰减偿还债务）。 */
  debtRepaymentPerTurn: number;
  inFlightFlip?: InFlightEpochFlip;
  flipCount: number;
  deferredByCostGateCount: number;
  failedFlipCount: number;
}

/**
 * 前台 `recentTurns` 确定性 Epoch 整块翻页控制器（V2.2）。
 *
 * 核心工程不变量：
 * 1. **Epoch 内只追加不滑动弹出**：在翻页提交之前，绝不逐轮丢弃最老消息，保证主 Talker 前缀 100% 命中上游 KV Cache；
 * 2. **纯物理量纲门控**：基于 `epochFlipTurns` / `epochFlipTokens` / `epochHardCeilingTokens` 与 SoL-Pi 风格
 *    Cost Gate + `unpaidCacheDebt`（逐轮衰减偿还）决定翻页时机，零语义规则；
 * 3. **并发水位线防误裁**：发起翻页瞬间锁定 `flipWatermarkTurnId` 与 `inFlightFlip`（防重入）；后台整理期间
 *    新到达的对话轮次正常追加在水位线之后；确认新画布落盘后再提交裁切，仅裁掉严格早于水位线之前超过
 *    `epochOverlapTurns` 轮的旧历史，水位线之后新消息 100% 完整保留；
 * 4. **Fail-Closed 事务保护**：整理中断、超时或失败时调用 `abortFlip`，保持窗口零裁切、债务零更新、释放锁，
 *    留待下一安全时机重试。
 */
export class EpochFlipController {
  public readonly config: EpochFlipConfig;
  readonly #now: () => Date;
  readonly #sessions = new Map<string, MutableEpochSession>();

  public constructor(options?: {
    readonly config?: EpochFlipConfigInput;
    readonly now?: () => Date;
  }) {
    this.config = resolveEpochFlipConfig(options?.config);
    this.#now = options?.now ?? (() => new Date());
  }

  /**
   * 记录本轮已接收但尚未完成 `BOT_SPOKE` 对账的最新用户输入，
   * 使 `getActiveRecentTurns()` 在调用 `Talker` 前即可返回完整的活跃 Epoch + 本轮用户输入。
   */
  public recordPendingUserTurn(sessionId: string, turnId: string, userText: string): void {
    const session = this.#getOrCreateSession(sessionId);
    session.pendingUser = { turnId, text: userText };
  }

  /**
   * 在一轮对话完成 `BOT_SPOKE` 提交落账后追加进当前 Epoch 活跃窗口，
   * 并按上一轮成功翻页实际省下的旧历史体积衰减偿还 1 轮 `unpaidCacheDebt`。
   *
   * 注意：此方法**绝不**弹出最老消息；所有裁切仅在翻页整理确认落盘后经 `commitFlip` 原子完成。
   */
  public recordCommittedTurn(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly userText?: string;
    readonly assistantText: string;
    /** 可选原子工具调用闭环组消息列表（用于主循环 transcript 精确原子切片）。 */
    readonly messages?: readonly LlmMessage[];
    readonly committedSeq?: number;
  }): EpochCommittedTurn {
    const session = this.#getOrCreateSession(input.sessionId);

    // 若之前存在待回答的同 turnId 用户消息，将其消费清除。
    if (session.pendingUser?.turnId === input.turnId) {
      delete session.pendingUser;
    }

    const userText =
      input.userText !== undefined && input.userText.length > 0 ? input.userText : undefined;
    const atomicMessages =
      input.messages !== undefined && input.messages.length > 0
        ? Object.freeze([...input.messages])
        : undefined;
    const estimatedTokens =
      atomicMessages !== undefined
        ? estimateMessagesTokens(atomicMessages)
        : estimateTurnTokens(userText, input.assistantText);
    const entry: EpochCommittedTurn = Object.freeze({
      turnId: input.turnId,
      ...(userText !== undefined ? { userText } : {}),
      assistantText: input.assistantText,
      ...(atomicMessages !== undefined ? { messages: atomicMessages } : {}),
      estimatedTokens,
      ...(input.committedSeq !== undefined ? { committedSeq: input.committedSeq } : {}),
    });

    // 若同一 turnId 已有记录（极罕见重入），替换为最终确认文本；否则严格尾部追加。
    const existingIndex = session.turns.findIndex((t) => t.turnId === input.turnId);
    if (existingIndex >= 0) {
      session.turns[existingIndex] = entry;
    } else {
      session.turns.push(entry);
    }

    // 未偿缓存债务逐轮按实际省下的成本（上一轮翻页释放的旧历史体积）衰减偿还。
    if (session.unpaidCacheDebt > 0 && session.debtRepaymentPerTurn > 0) {
      session.unpaidCacheDebt = Math.max(0, session.unpaidCacheDebt - session.debtRepaymentPerTurn);
    }

    return entry;
  }

  /**
   * 投影当前会话的活跃 Epoch `recentTurns` 列表（供 `DefaultSpeechGate` 与 `LlmTalker` 直接消费）。
   * 若存在尚未完结的 `pendingUser`，追加在末尾（与 `EventLog.listRecentTurns` 语义一致）。
   */
  public getActiveRecentTurns(sessionId: string): readonly ConversationMessage[] {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      return [];
    }
    const messages: ConversationMessage[] = [];
    for (const turn of session.turns) {
      if (turn.userText !== undefined && turn.userText.length > 0) {
        messages.push({ role: "user", text: turn.userText });
      }
      if (turn.assistantText.trim().length > 0) {
        messages.push({ role: "assistant", text: turn.assistantText });
      }
    }
    if (session.pendingUser !== undefined && session.pendingUser.text.length > 0) {
      messages.push({ role: "user", text: session.pendingUser.text });
    }
    return messages;
  }

  /**
   * 仅投影截至指定 `flipWatermarkTurnId`（含）的已提交轮次，
   * 供 `CacheSafeForkConsolidator` 在翻页整理时精确复现发起翻页瞬间的稳定前缀。
   */
  public getCommittedRecentTurnsUpTo(
    sessionId: string,
    watermarkTurnId?: string,
  ): readonly ConversationMessage[] {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      return [];
    }
    let slice: readonly EpochCommittedTurn[] = session.turns;
    if (watermarkTurnId !== undefined) {
      const idx = session.turns.findIndex((t) => t.turnId === watermarkTurnId);
      if (idx >= 0) {
        slice = session.turns.slice(0, idx + 1);
      }
    }
    const messages: ConversationMessage[] = [];
    for (const turn of slice) {
      if (turn.userText !== undefined && turn.userText.length > 0) {
        messages.push({ role: "user", text: turn.userText });
      }
      if (turn.assistantText.trim().length > 0) {
        messages.push({ role: "assistant", text: turn.assistantText });
      }
    }
    return messages;
  }

  /**
   * 投影当前活跃 Epoch 的原子消息序列（保留完整的 `assistant(reasoning + tool_calls)` + `tool` 闭环组）。
   * 若轮次仅记录纯文本 `userText`/`assistantText`，平滑投影为常规 user/assistant 消息。
   */
  public getActiveAtomicMessages(sessionId: string): readonly LlmMessage[] {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) return [];
    return this.#projectAtomicMessages(session.turns);
  }

  /**
   * 仅投影截至指定 `flipWatermarkTurnId`（含）的原子消息序列，供变体 A `CacheSafeForkConsolidator`
   * 精确复现发起翻页瞬间的完整热缓存前缀（绝不拆散任何 tool_call / tool_result 对）。
   */
  public getCommittedAtomicMessagesUpTo(
    sessionId: string,
    watermarkTurnId?: string,
  ): readonly LlmMessage[] {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) return [];
    let slice: readonly EpochCommittedTurn[] = session.turns;
    if (watermarkTurnId !== undefined) {
      const idx = session.turns.findIndex((t) => t.turnId === watermarkTurnId);
      if (idx >= 0) {
        slice = session.turns.slice(0, idx + 1);
      }
    }
    return this.#projectAtomicMessages(slice);
  }

  #projectAtomicMessages(turns: readonly EpochCommittedTurn[]): readonly LlmMessage[] {
    const out: LlmMessage[] = [];
    for (const turn of turns) {
      if (turn.messages !== undefined && turn.messages.length > 0) {
        out.push(...turn.messages);
      } else {
        if (turn.userText !== undefined && turn.userText.length > 0) {
          out.push({ role: "user", content: turn.userText });
        }
        if (turn.assistantText.trim().length > 0) {
          out.push({ role: "assistant", content: turn.assistantText });
        }
      }
    }
    return Object.freeze(out);
  }

  /** 只读评估当前会话是否满足 Epoch 翻页门控（不改变任何内部状态）。 */
  public evaluate(
    sessionId: string,
    options?: { readonly forceExternalTrigger?: boolean },
  ): EpochCostGateEvaluation {
    const session = this.#sessions.get(sessionId);
    return evaluateEpochCostGate({
      turns: session?.turns ?? [],
      unpaidCacheDebt: session?.unpaidCacheDebt ?? 0,
      config: this.config,
      ...(session?.inFlightFlip !== undefined ? { inFlightFlip: session.inFlightFlip } : {}),
      ...(options?.forceExternalTrigger === true ? { forceExternalTrigger: true } : {}),
    });
  }

  /**
   * 评估并尝试原子发起一次 Epoch 翻页：
   * - 若满足放行条件（Cost Gate 通过 / 硬天花板 / 外部显式触发）且无在途翻页，
   *   立即锁定 `inFlightFlip` 与 `flipWatermarkTurnId`（当前最后一条已提交轮次）并返回翻页句柄；
   * - 否则返回 `undefined`（若因 Cost Gate 拦截则累加观测计数），窗口与债务均保持不变。
   */
  public beginFlipIfEligible(
    sessionId: string,
    options?: { readonly forceExternalTrigger?: boolean },
  ): InFlightEpochFlip | undefined {
    const session = this.#sessions.get(sessionId);
    if (session === undefined || session.turns.length === 0) {
      return undefined;
    }
    const evaluation = this.evaluate(sessionId, options);
    if (!evaluation.shouldFlip) {
      if (evaluation.reason === "deferred_by_cost_gate") {
        session.deferredByCostGateCount += 1;
      }
      return undefined;
    }

    const watermarkTurn = session.turns[session.turns.length - 1]!;
    const triggerReason = evaluation.reason as EpochFlipTriggerReason;
    const flip: InFlightEpochFlip = Object.freeze({
      flipWatermarkTurnId: watermarkTurn.turnId,
      triggerReason,
      evictableTurnsAtStart: evaluation.evictableTurns,
      evictableTokensAtStart: evaluation.evictableTokens,
      keptOverlapTokensAtStart: evaluation.keptOverlapTokens,
      rewriteCostAtStart: evaluation.rewriteCost,
      startedAt: this.#now().toISOString(),
    });
    session.inFlightFlip = flip;
    return flip;
  }

  /**
   * 在后台整理确认成功落盘新画布快照后，原子提交本次 Epoch 翻页裁切：
   * - 仅裁掉严格早于 `flipWatermarkTurnId` 之前超过 `epochOverlapTurns` 轮的旧历史；
   * - 翻页期间在 `flipWatermarkTurnId` 之后新到达的并发消息 100% 完整保留；
   * - 将本次新 Epoch 首帧冷启动重写成本计入 `unpaidCacheDebt`，并记录每轮实际省下的旧历史体积用于后续衰减偿还；
   * - 释放 `inFlightFlip` 锁。
   */
  public commitFlip(sessionId: string, watermarkTurnId: string): CommitEpochFlipResult {
    const session = this.#sessions.get(sessionId);
    if (
      session === undefined ||
      session.inFlightFlip === undefined ||
      session.inFlightFlip.flipWatermarkTurnId !== watermarkTurnId
    ) {
      return Object.freeze({
        committed: false,
        epochIndex: session?.epochIndex ?? 0,
        evictedTurnIds: [],
        keptOverlapTurnIds: [],
        preservedPostWatermarkTurnIds: [],
        evictedTokens: 0,
        keptOverlapTokens: 0,
        addedCacheDebt: 0,
        unpaidCacheDebt: session?.unpaidCacheDebt ?? 0,
      });
    }

    const wmIdx = session.turns.findIndex((t) => t.turnId === watermarkTurnId);
    if (wmIdx < 0) {
      // 水位线轮次不存在时 Fail-Closed 释放锁且不裁窗。
      delete session.inFlightFlip;
      return Object.freeze({
        committed: false,
        epochIndex: session.epochIndex,
        evictedTurnIds: [],
        keptOverlapTurnIds: [],
        preservedPostWatermarkTurnIds: [],
        evictedTokens: 0,
        keptOverlapTokens: 0,
        addedCacheDebt: 0,
        unpaidCacheDebt: session.unpaidCacheDebt,
      });
    }

    const upToWatermark = session.turns.slice(0, wmIdx + 1);
    const postWatermark = session.turns.slice(wmIdx + 1);

    const overlapCount = Math.min(upToWatermark.length, this.config.epochOverlapTurns);
    const evictCount = Math.max(0, upToWatermark.length - overlapCount);
    const evictedTurns = upToWatermark.slice(0, evictCount);
    const keptOverlapTurns = upToWatermark.slice(evictCount);

    let evictedTokens = 0;
    for (const turn of evictedTurns) {
      evictedTokens += turn.estimatedTokens;
    }
    let keptOverlapTokens = 0;
    for (const turn of keptOverlapTurns) {
      keptOverlapTokens += turn.estimatedTokens;
    }

    // 仅裁掉水位线之前超出 overlap 的旧历史；水位线后并发到达的新轮次 100% 完整保留。
    session.turns = [...keptOverlapTurns, ...postWatermark];

    const addedCacheDebt =
      evictedTurns.length > 0 ? keptOverlapTokens * this.config.cacheWriteReadRatio : 0;
    if (addedCacheDebt > 0) {
      session.unpaidCacheDebt += addedCacheDebt;
    }
    if (evictedTokens > 0) {
      session.debtRepaymentPerTurn = evictedTokens;
    }

    session.epochIndex += 1;
    session.flipCount += 1;
    delete session.inFlightFlip;

    return Object.freeze({
      committed: true,
      epochIndex: session.epochIndex,
      evictedTurnIds: Object.freeze(evictedTurns.map((t) => t.turnId)),
      keptOverlapTurnIds: Object.freeze(keptOverlapTurns.map((t) => t.turnId)),
      preservedPostWatermarkTurnIds: Object.freeze(postWatermark.map((t) => t.turnId)),
      evictedTokens,
      keptOverlapTokens,
      addedCacheDebt,
      unpaidCacheDebt: session.unpaidCacheDebt,
    });
  }

  /**
   * Fail-Closed 回滚：整理因中断、超时或校验失败时调用。
   * 严格保持原窗口零裁切、缓存债务零变更，仅释放 `inFlightFlip` 留待下一安全时机重试。
   */
  public abortFlip(sessionId: string, watermarkTurnId: string): boolean {
    const session = this.#sessions.get(sessionId);
    if (
      session === undefined ||
      session.inFlightFlip === undefined ||
      session.inFlightFlip.flipWatermarkTurnId !== watermarkTurnId
    ) {
      return false;
    }
    delete session.inFlightFlip;
    session.failedFlipCount += 1;
    return true;
  }

  /**
   * 便捷事务封装：检查门控 → 锁定水位线 → 执行异步整理 → 成功则 `commitFlip`，异常或失败则 Fail-Closed `abortFlip`。
   */
  public async runFlipTransaction(
    sessionId: string,
    consolidate: (flip: InFlightEpochFlip) => Promise<boolean>,
    options?: { readonly forceExternalTrigger?: boolean },
  ): Promise<{
    readonly triggered: boolean;
    readonly flip?: InFlightEpochFlip;
    readonly commitResult?: CommitEpochFlipResult;
    readonly aborted?: boolean;
  }> {
    const flip = this.beginFlipIfEligible(sessionId, options);
    if (flip === undefined) {
      return { triggered: false };
    }
    try {
      const ok = await consolidate(flip);
      if (ok) {
        const commitResult = this.commitFlip(sessionId, flip.flipWatermarkTurnId);
        return { triggered: true, flip, commitResult };
      }
      this.abortFlip(sessionId, flip.flipWatermarkTurnId);
      return { triggered: true, flip, aborted: true };
    } catch (error) {
      this.abortFlip(sessionId, flip.flipWatermarkTurnId);
      throw error;
    }
  }

  /** 获取会话当前只读状态快照（供观测、单测与 E2E 契约断言）。 */
  public getSessionSnapshot(sessionId: string): EpochSessionSnapshot {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      return Object.freeze({
        sessionId,
        epochIndex: 0,
        turnCount: 0,
        totalTokens: 0,
        unpaidCacheDebt: 0,
        debtRepaymentPerTurn: 0,
        flipCount: 0,
        deferredByCostGateCount: 0,
        failedFlipCount: 0,
      });
    }
    let totalTokens = 0;
    for (const turn of session.turns) {
      totalTokens += turn.estimatedTokens;
    }
    return Object.freeze({
      sessionId,
      epochIndex: session.epochIndex,
      turnCount: session.turns.length,
      totalTokens,
      unpaidCacheDebt: session.unpaidCacheDebt,
      debtRepaymentPerTurn: session.debtRepaymentPerTurn,
      ...(session.inFlightFlip !== undefined ? { inFlightFlip: session.inFlightFlip } : {}),
      flipCount: session.flipCount,
      deferredByCostGateCount: session.deferredByCostGateCount,
      failedFlipCount: session.failedFlipCount,
    });
  }

  /** 获取当前活跃窗口中已提交轮次的只读拷贝。 */
  public getCommittedTurns(sessionId: string): readonly EpochCommittedTurn[] {
    const session = this.#sessions.get(sessionId);
    return session === undefined ? [] : Object.freeze([...session.turns]);
  }

  #getOrCreateSession(sessionId: string): MutableEpochSession {
    let session = this.#sessions.get(sessionId);
    if (session === undefined) {
      session = {
        sessionId,
        turns: [],
        epochIndex: 0,
        unpaidCacheDebt: 0,
        debtRepaymentPerTurn: 0,
        flipCount: 0,
        deferredByCostGateCount: 0,
        failedFlipCount: 0,
      };
      this.#sessions.set(sessionId, session);
    }
    return session;
  }
}
