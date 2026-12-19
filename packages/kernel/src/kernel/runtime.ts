import { randomUUID } from "node:crypto";
import type { ConsolidationStrategy, DomainEvent } from "@chorus-bot/contracts";
import type { CapabilityRegistry } from "@chorus-bot/capabilities";
import type { EventLogStore, MindStateStore } from "@chorus-bot/store";
import type { EpochFlipController } from "../epoch-flip-controller.js";
import type { ActiveAction, ForkConsolidationHandler, SilentKernelOptions } from "./contracts.js";
import type {
  KernelEventSink,
  PlannedAction,
  SlowOrchestrator,
  Step0Router,
} from "../silent-kernel.js";

/**
 * 内核共享运行时基类：持有依赖与 per-session 进程内状态，
 * 提供串行队列、事件追加、actionId 保留等底层基础设施。
 * 由 `kernel-user-input.ts` 与 `kernel.ts` 按职责分层继承。
 */
export abstract class KernelRuntime {
  protected readonly eventLog: EventLogStore;
  protected readonly mindStates: MindStateStore;
  protected readonly step0: Step0Router;
  protected readonly orchestrator: SlowOrchestrator;
  protected readonly registry: CapabilityRegistry;
  protected readonly sink: KernelEventSink;
  protected readonly consolidationStrategy: ConsolidationStrategy;
  protected readonly onForkConsolidate: ForkConsolidationHandler | undefined;
  protected readonly epochController: EpochFlipController | undefined;
  protected readonly consolidationSignal: AbortSignal | undefined;
  protected readonly prefetchTimeoutMs: number;
  protected readonly now: () => Date;
  protected readonly createId: () => string;
  protected readonly onBackgroundError: (error: unknown) => void;

  /**
   * sessionId → 当前队尾 Promise。所有公开写入口都挂到队尾串行执行；
   * 队列排空后自动删除该 session 的条目，空闲 session 不占状态。
   */
  protected readonly sessionTails = new Map<string, Promise<void>>();
  /**
   * 仍在执行中的动作：sessionId → actionId → 动作快照。
   * 立项时加入；收到 DONE/FAILED/CANCELLED 或被取消时移除。
   * 它既是 Step 0 判断“旧任务是否活跃”的权威集合，也是取消操作的作用范围。
   */
  protected readonly activeActions = new Map<string, Map<string, ActiveAction>>();
  /**
   * 已取消或已终结 action 的墓碑：actionId 只增不删，进程重启后清空。
   * 一方面用于验证 actionsToCancel 是否指向一个已结束的动作，另一方面让
   * handleWorkerUpdate 丢弃取消之后才到达的旧回执，避免旧结果污染 MindState。
   */
  protected readonly settledActions = new Set<string>();
  /**
   * 内核签发过的全部 actionId，包含已终结者和墓碑 id，只增不删。
   * reserveActionId 用它保证同一个 id 永不被不同动作复用，从而让墓碑语义成立。
   */
  protected readonly issuedActionIds = new Set<string>();
  /**
   * 本轮用户原文缓存，key 为 `${sessionId}\u0000${turnId}`。
   * handleUserInput 写入；handleBotSpoke 正常消费后删除。若这一轮最终没有
   * 产生 BOT_SPOKE（未开口、提前失败等），条目目前不会被主动清理。
   */
  protected readonly turnUserText = new Map<string, string>();

  public constructor(options: SilentKernelOptions) {
    this.eventLog = options.eventLog;
    this.mindStates = options.mindStates;
    this.step0 = options.step0;
    this.orchestrator = options.orchestrator;
    this.registry = options.registry;
    this.sink = options.sink;
    this.consolidationStrategy = options.consolidationStrategy ?? "sidecar_async";
    this.onForkConsolidate = options.onForkConsolidate;
    this.epochController = options.epochController;
    this.consolidationSignal = options.consolidationSignal;
    this.prefetchTimeoutMs = options.prefetchTimeoutMs ?? 80;
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? (() => randomUUID());
    this.onBackgroundError = options.onBackgroundError ?? ((error) => console.error(error));
  }

  protected async findUserText(sessionId: string, turnId: string): Promise<string> {
    const key = this.turnKey(sessionId, turnId);
    const cached = this.turnUserText.get(key);
    if (cached !== undefined) {
      this.turnUserText.delete(key);
      return cached;
    }
    const events = await this.eventLog.replay(sessionId);
    const event = events.find(
      (candidate) => candidate.type === "USER_SPOKE" && candidate.turnId === turnId,
    );
    return event?.type === "USER_SPOKE" ? event.text : "";
  }

  protected getSessionActions(sessionId: string): Map<string, ActiveAction> {
    let actions = this.activeActions.get(sessionId);
    if (actions === undefined) {
      actions = new Map();
      this.activeActions.set(sessionId, actions);
    }
    return actions;
  }

  /** 模型只能建议 actionId；全局唯一性由权威内核保证，取消墓碑因此永不被复用。 */
  protected reserveActionId(action: PlannedAction, turnId: string): PlannedAction {
    if (!this.issuedActionIds.has(action.actionId)) {
      this.issuedActionIds.add(action.actionId);
      return action;
    }
    const base = `${action.actionId}:turn:${turnId}`;
    let candidate = base;
    let sequence = 2;
    while (this.issuedActionIds.has(candidate)) {
      candidate = `${base}:${sequence}`;
      sequence += 1;
    }
    this.issuedActionIds.add(candidate);
    return { ...action, actionId: candidate };
  }

  protected append(event: DomainEvent): Promise<number> {
    return this.eventLog.append(event);
  }

  protected serialize<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.sessionTails.get(sessionId) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(operation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.sessionTails.set(sessionId, tail);
    void tail.then(() => {
      if (this.sessionTails.get(sessionId) === tail) this.sessionTails.delete(sessionId);
    });
    return result;
  }

  protected turnKey(sessionId: string, turnId: string): string {
    return `${sessionId}\u0000${turnId}`;
  }
}
