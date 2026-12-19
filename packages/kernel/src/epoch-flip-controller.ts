import { estimateCanvasTokens } from "@chorus-bot/contracts";
import type { ConversationMessage } from "@chorus-bot/store";

/**
 * 前台 `recentTurns` Epoch 整块翻页默认物理参数（纯物理量纲，严格零语义规则）。
 */
export const DEFAULT_EPOCH_FLIP_TURNS = 24;
export const DEFAULT_EPOCH_FLIP_TOKENS = 12_000;
export const DEFAULT_EPOCH_HARD_CEILING_TOKENS = 20_000;
export const DEFAULT_EPOCH_OVERLAP_TURNS = 6;
export const DEFAULT_EPOCH_COST_HORIZON_TURNS = 16;
export const DEFAULT_CACHE_WRITE_READ_RATIO = 10;

export interface EpochFlipConfig {
  /** 触发翻页评估的最小累计轮数（默认 24）。 */
  readonly epochFlipTurns: number;
  /** 触发翻页评估的估算 Token 水位（复用零依赖 `estimateCanvasTokens`，默认 12000）。 */
  readonly epochFlipTokens: number;
  /** 物理硬天花板（触达即无条件放行翻页，绕过 Cost Gate，默认 20000）。 */
  readonly epochHardCeilingTokens: number;
  /** 翻页后保留的最近连续性桥接轮数（默认 6）。 */
  readonly epochOverlapTurns: number;
  /** 用于估算预期未来收益的对话视野 H（默认 16）。 */
  readonly epochCostHorizonTurns: number;
  /** 未命中/重写单价相对缓存命中读取单价的倍率（默认 10）。 */
  readonly cacheWriteReadRatio: number;
}

export type EpochFlipConfigInput = Partial<EpochFlipConfig>;

export interface EpochCommittedTurn {
  readonly turnId: string;
  readonly userText?: string;
  readonly assistantText: string;
  /** 复用零依赖 `estimateCanvasTokens` 计算的本轮物理 Token 估算值。 */
  readonly estimatedTokens: number;
  readonly committedSeq?: number;
}

export type EpochFlipTriggerReason =
  | "cost_gate_passed"
  | "hard_ceiling"
  | "external_trigger";

export type EpochFlipDecisionReason =
  | EpochFlipTriggerReason
  | "below_threshold"
  | "insufficient_evictable_turns"
  | "deferred_by_cost_gate"
  | "flip_in_flight";

/**
 * 纯物理 Cost Gate 数学门控单次评估结果（借鉴 SoL-Pi 缓存债务模型）：
 * - $S_{\text{evict}}$：翻页可释放的旧历史体积；
 * - $S_{\text{keep}}$：翻页后新 Epoch 保留的连续性桥接体积；
 * - $C_{\text{rewrite}} = S_{\text{keep}} \times \text{cacheWriteReadRatio}$：新 Epoch 首帧冷启动重写成本；
 * - $G_{\text{save}} = H \times S_{\text{evict}}$：未来 $H$ 轮预期省下的缓存读取成本；
 * - 常规放行条件：$G_{\text{save}} > C_{\text{rewrite}} + \text{unpaidCacheDebt}$。
 */
export interface EpochCostGateEvaluation {
  readonly shouldFlip: boolean;
  readonly reason: EpochFlipDecisionReason;
  readonly turnCount: number;
  readonly totalTokens: number;
  readonly evictableTurns: number;
  readonly evictableTokens: number;
  readonly keptOverlapTokens: number;
  readonly rewriteCost: number;
  readonly projectedSavings: number;
  readonly unpaidCacheDebt: number;
  readonly requiredThreshold: number;
}

export interface InFlightEpochFlip {
  /** 发起翻页瞬间最后一条已提交轮次的 turnId，用于并发新消息隔离与防误裁。 */
  readonly flipWatermarkTurnId: string;
  readonly triggerReason: EpochFlipTriggerReason;
  readonly evictableTurnsAtStart: number;
  readonly evictableTokensAtStart: number;
  readonly keptOverlapTokensAtStart: number;
  readonly rewriteCostAtStart: number;
  readonly startedAt: string;
}

export interface CommitEpochFlipResult {
  readonly committed: boolean;
  readonly epochIndex: number;
  readonly evictedTurnIds: readonly string[];
  readonly keptOverlapTurnIds: readonly string[];
  readonly preservedPostWatermarkTurnIds: readonly string[];
  readonly evictedTokens: number;
  readonly keptOverlapTokens: number;
  readonly addedCacheDebt: number;
  readonly unpaidCacheDebt: number;
}

export interface EpochSessionSnapshot {
  readonly sessionId: string;
  readonly epochIndex: number;
  readonly turnCount: number;
  readonly totalTokens: number;
  readonly unpaidCacheDebt: number;
  readonly debtRepaymentPerTurn: number;
  readonly inFlightFlip?: InFlightEpochFlip;
  readonly flipCount: number;
  readonly deferredByCostGateCount: number;
  readonly failedFlipCount: number;
}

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

export function resolveEpochFlipConfig(input?: EpochFlipConfigInput): EpochFlipConfig {
  const epochFlipTurns = Math.max(1, Math.floor(input?.epochFlipTurns ?? DEFAULT_EPOCH_FLIP_TURNS));
  const epochFlipTokens = Math.max(1, Math.floor(input?.epochFlipTokens ?? DEFAULT_EPOCH_FLIP_TOKENS));
  const epochHardCeilingTokens = Math.max(
    epochFlipTokens,
    Math.floor(input?.epochHardCeilingTokens ?? DEFAULT_EPOCH_HARD_CEILING_TOKENS),
  );
  const epochOverlapTurns = Math.max(0, Math.floor(input?.epochOverlapTurns ?? DEFAULT_EPOCH_OVERLAP_TURNS));
  const epochCostHorizonTurns = Math.max(
    1,
    Math.floor(input?.epochCostHorizonTurns ?? DEFAULT_EPOCH_COST_HORIZON_TURNS),
  );
  const cacheWriteReadRatio = Math.max(
    0,
    Number.isFinite(input?.cacheWriteReadRatio)
      ? (input!.cacheWriteReadRatio as number)
      : DEFAULT_CACHE_WRITE_READ_RATIO,
  );
  return Object.freeze({
    epochFlipTurns,
    epochFlipTokens,
    epochHardCeilingTokens,
    epochOverlapTurns,
    epochCostHorizonTurns,
    cacheWriteReadRatio,
  });
}

/**
 * 计算单轮对话的物理估算 Token（复用零依赖 `estimateCanvasTokens`）。
 */
export function estimateTurnTokens(userText: string | undefined, assistantText: string): number {
  const userTokens = userText !== undefined && userText.length > 0 ? estimateCanvasTokens(userText) : 0;
  const assistantTokens = assistantText.length > 0 ? estimateCanvasTokens(assistantText) : 0;
  return userTokens + assistantTokens;
}

/**
 * 纯函数物理 Cost Gate 数学评估器（便于独立单测与确定性审计）。
 */
export function evaluateEpochCostGate(input: {
  readonly turns: readonly EpochCommittedTurn[];
  readonly unpaidCacheDebt: number;
  readonly config: EpochFlipConfig;
  readonly inFlightFlip?: InFlightEpochFlip;
  readonly forceExternalTrigger?: boolean;
}): EpochCostGateEvaluation {
  const turnCount = input.turns.length;
  let totalTokens = 0;
  for (const turn of input.turns) {
    totalTokens += turn.estimatedTokens;
  }

  const keepCount = Math.min(turnCount, input.config.epochOverlapTurns);
  const evictableTurns = Math.max(0, turnCount - keepCount);
  let evictableTokens = 0;
  for (let i = 0; i < evictableTurns; i += 1) {
    evictableTokens += input.turns[i]!.estimatedTokens;
  }
  const keptOverlapTokens = Math.max(0, totalTokens - evictableTokens);

  // 若无可释放旧历史（evictableTurns === 0），不会发生窗口平移与前缀冷启动重写。
  const rewriteCost = evictableTurns > 0
    ? keptOverlapTokens * input.config.cacheWriteReadRatio
    : 0;
  const projectedSavings = input.config.epochCostHorizonTurns * evictableTokens;
  const unpaidCacheDebt = Math.max(0, input.unpaidCacheDebt);
  const requiredThreshold = rewriteCost + unpaidCacheDebt;

  if (input.inFlightFlip !== undefined) {
    return Object.freeze({
      shouldFlip: false,
      reason: "flip_in_flight",
      turnCount,
      totalTokens,
      evictableTurns,
      evictableTokens,
      keptOverlapTokens,
      rewriteCost,
      projectedSavings,
      unpaidCacheDebt,
      requiredThreshold,
    });
  }

  // 1. 外部显式触发（例如跨夜长静默边界）：只要存在已提交轮次即无条件放行。
  if (input.forceExternalTrigger === true && turnCount > 0) {
    return Object.freeze({
      shouldFlip: true,
      reason: "external_trigger",
      turnCount,
      totalTokens,
      evictableTurns,
      evictableTokens,
      keptOverlapTokens,
      rewriteCost,
      projectedSavings,
      unpaidCacheDebt,
      requiredThreshold,
    });
  }

  // 2. 物理硬天花板：触达 `epochHardCeilingTokens` 无条件放行，直接绕过 Cost Gate。
  if (totalTokens >= input.config.epochHardCeilingTokens && turnCount > 0) {
    return Object.freeze({
      shouldFlip: true,
      reason: "hard_ceiling",
      turnCount,
      totalTokens,
      evictableTurns,
      evictableTokens,
      keptOverlapTokens,
      rewriteCost,
      projectedSavings,
      unpaidCacheDebt,
      requiredThreshold,
    });
  }

  // 3. 尚未触及常规评估水位（轮数与 Token 均低于阈值）：保持当前 Epoch 不翻页。
  const reachedEvalWatermark =
    turnCount >= input.config.epochFlipTurns
    || totalTokens >= input.config.epochFlipTokens;
  if (!reachedEvalWatermark) {
    return Object.freeze({
      shouldFlip: false,
      reason: "below_threshold",
      turnCount,
      totalTokens,
      evictableTurns,
      evictableTokens,
      keptOverlapTokens,
      rewriteCost,
      projectedSavings,
      unpaidCacheDebt,
      requiredThreshold,
    });
  }

  // 4. 虽达水位但不足以释放任何旧历史（例如总轮数 <= overlap）：无法通过翻页省出前缀。
  if (evictableTurns === 0 || evictableTokens <= 0) {
    return Object.freeze({
      shouldFlip: false,
      reason: "insufficient_evictable_turns",
      turnCount,
      totalTokens,
      evictableTurns,
      evictableTokens,
      keptOverlapTokens,
      rewriteCost,
      projectedSavings,
      unpaidCacheDebt,
      requiredThreshold,
    });
  }

  // 5. 纯物理 Cost Gate + 未偿缓存债务门控：仅当 G_save > C_rewrite + unpaidCacheDebt 时放行。
  if (projectedSavings > requiredThreshold) {
    return Object.freeze({
      shouldFlip: true,
      reason: "cost_gate_passed",
      turnCount,
      totalTokens,
      evictableTurns,
      evictableTokens,
      keptOverlapTokens,
      rewriteCost,
      projectedSavings,
      unpaidCacheDebt,
      requiredThreshold,
    });
  }

  return Object.freeze({
    shouldFlip: false,
    reason: "deferred_by_cost_gate",
    turnCount,
    totalTokens,
    evictableTurns,
    evictableTokens,
    keptOverlapTokens,
    rewriteCost,
    projectedSavings,
    unpaidCacheDebt,
    requiredThreshold,
  });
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
    readonly committedSeq?: number;
  }): EpochCommittedTurn {
    const session = this.#getOrCreateSession(input.sessionId);

    // 若之前存在待回答的同 turnId 用户消息，将其消费清除。
    if (session.pendingUser?.turnId === input.turnId) {
      delete session.pendingUser;
    }

    const userText = input.userText !== undefined && input.userText.length > 0
      ? input.userText
      : undefined;
    const entry: EpochCommittedTurn = Object.freeze({
      turnId: input.turnId,
      ...(userText !== undefined ? { userText } : {}),
      assistantText: input.assistantText,
      estimatedTokens: estimateTurnTokens(userText, input.assistantText),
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
      session === undefined
      || session.inFlightFlip === undefined
      || session.inFlightFlip.flipWatermarkTurnId !== watermarkTurnId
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

    const addedCacheDebt = evictedTurns.length > 0
      ? keptOverlapTokens * this.config.cacheWriteReadRatio
      : 0;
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
      session === undefined
      || session.inFlightFlip === undefined
      || session.inFlightFlip.flipWatermarkTurnId !== watermarkTurnId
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
