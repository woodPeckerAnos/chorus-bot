import { randomUUID } from "node:crypto";
import {
  EffectScope,
  runWithTurnTrace,
  type ConsolidationStrategy,
  type DomainEvent,
  type TurnSpeechRequest,
  type TurnWorkerRequest,
  type TurnLatencyTrace,
} from "@chorus-bot/contracts";
import type { CapabilityRegistry } from "@chorus-bot/capabilities";
import type { EventLogStore, MindStateStore } from "@chorus-bot/store";
import type { EgressEventStream } from "../egress-stream.js";
import type { EpochFlipController } from "../epoch-flip-controller.js";
import { LegacyStep0DecisionGate } from "../legacy-step0-gate.js";
import { TurnCoordinator, type TurnSettlement } from "../turn-coordinator.js";
import type { ActiveAction, ForkConsolidationHandler, SilentKernelOptions } from "./contracts.js";
import type { KernelEventSink, SlowOrchestrator, Step0Router } from "../silent-kernel.js";

/** 内核共享运行时：持久化串行队列与回合协调器分离，任何 LLM/Talker 都不在队列内 await。 */
export abstract class KernelRuntime {
  protected readonly eventLog: EventLogStore;
  protected readonly mindStates: MindStateStore;
  /** @deprecated 新回合路径不读取 Step0；仅用于旧构造配置迁移期识别。 */
  protected readonly step0: Step0Router | undefined;
  protected readonly orchestrator: SlowOrchestrator;
  protected readonly registry: CapabilityRegistry;
  protected readonly sink: KernelEventSink;
  protected readonly egressStream: EgressEventStream | undefined;
  protected readonly consolidationStrategy: ConsolidationStrategy;
  protected readonly onForkConsolidate: ForkConsolidationHandler | undefined;
  protected readonly epochController: EpochFlipController | undefined;
  protected readonly consolidationSignal: AbortSignal | undefined;
  protected readonly prefetchTimeoutMs: number;
  protected readonly now: () => Date;
  protected readonly createId: () => string;
  protected readonly onBackgroundError: (error: unknown) => void;
  protected readonly coordinator: TurnCoordinator;
  protected readonly kernelScope: EffectScope;

  /** sessionId → 写队列；只串行化 EventLog/MindState 与同步协调态迁移。 */
  protected readonly sessionTails = new Map<string, Promise<void>>();
  protected readonly activeActions = new Map<string, Map<string, ActiveAction>>();
  /** 墓碑是最后的迟到回执防线；actionId 永不复用。 */
  protected readonly settledActions = new Set<string>();
  protected readonly issuedActionIds = new Set<string>();
  protected readonly turnUserText = new Map<string, string>();
  /** 中间事实按 worker 累积，DONE 时一次性进入回合台账。 */
  protected readonly workerFactBuffers = new Map<string, string[]>();
  protected readonly workerRequests = new Map<string, TurnWorkerRequest>();
  protected readonly lastBotSpokeSeqByTurn = new Map<string, number>();
  protected readonly completedTraces = new Map<string, TurnLatencyTrace>();
  protected readonly retiredTurns = new Set<string>();

  public constructor(options: SilentKernelOptions) {
    this.eventLog = options.eventLog;
    this.mindStates = options.mindStates;
    this.step0 = options.step0;
    this.orchestrator = options.orchestrator;
    this.registry = options.registry;
    this.sink = options.sink;
    this.egressStream = options.egressStream;
    this.consolidationStrategy = options.consolidationStrategy ?? "sidecar_async";
    this.onForkConsolidate = options.onForkConsolidate;
    this.epochController = options.epochController;
    this.consolidationSignal = options.consolidationSignal;
    this.prefetchTimeoutMs = options.prefetchTimeoutMs ?? 80;
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? (() => randomUUID());
    this.onBackgroundError = options.onBackgroundError ?? ((error) => console.error(error));
    const gate = options.decisionGate;
    if (gate === undefined) {
      throw new Error("DefaultSilentKernel 需要显式注入 decisionGate（TurnDecisionGate）。");
    }
    // 只有显式 legacy 夹具门允许旧慢规划器处理 memory；生产 Gate 永远只能走 MEMORY_RECALL wave。
    const legacyMemoryFixture = gate instanceof LegacyStep0DecisionGate;
    this.kernelScope = options.parentScope?.fork("kernel") ?? new EffectScope("kernel");
    this.coordinator = new TurnCoordinator(
      {
        gate,
        speech: {
          start: (request: TurnSpeechRequest) => {
            if (this.sink.onSpeechDirective === undefined) {
              throw new Error("KernelEventSink.onSpeechDirective 未配置");
            }
            this.sink.onSpeechDirective(request);
          },
          cancel: (sessionId, turnId, reason) =>
            this.sink.onSpeechCancel?.(sessionId, turnId, reason),
        },
        workers: {
          start: (request) => this.startTurnWorker(request),
          cancel: (workerId, reason) => this.orchestrator.cancelActions([workerId], reason),
        },
        memoryRecallAvailable: () =>
          this.registry.hasCapability("memory_recall") &&
          this.orchestrator.spawnMemoryRecall !== undefined,
        allowedCapabilities: () =>
          this.registry
            .listRouterCards()
            .map((card) => card.capId)
            .filter((capId) => legacyMemoryFixture || capId !== "memory_recall"),
        onPresence: (input) => {
          this.sink.onPresence?.(input);
          void this.serialize(input.sessionId, async () => {
            await this.append({
              type: "PRESENCE_UPDATED",
              eventId: this.createId(),
              sessionId: input.sessionId,
              timestamp: this.now().toISOString(),
              turnId: input.turnId,
              state: input.state,
            });
          }).catch(this.onBackgroundError);
        },
        ...(options.onTurnDecision === undefined ? {} : { onDecision: options.onTurnDecision }),
        onSettled: (settlement) => {
          this.markTurnRetired(settlement.sessionId, settlement.turnId);
          this.finalizeCoordinatedTurn(settlement);
        },
        onWorkerTimeout: (request, reason) => this.recordPhysicalWorkerTimeout(request, reason),
        onError: this.onBackgroundError,
      },
      { ...(options.turnLimits ?? {}), parentScope: this.kernelScope },
    );
    this.kernelScope.onDispose("turn-coordinator", async () => {
      await this.coordinator.dispose();
      while (this.sessionTails.size > 0) await Promise.all([...this.sessionTails.values()]);
    });
  }

  public abstract handleWorkerUpdate(
    sessionId: string,
    update: import("@chorus-bot/contracts").WorkerStepUpdate,
  ): Promise<import("@chorus-bot/contracts").MindState | null>;

  protected abstract finalizeCoordinatedTurn(settlement: TurnSettlement): void;

  public async dispose(): Promise<void> {
    await this.kernelScope.dispose("kernel disposed");
  }

  public getTurnTrace(sessionId: string, turnId: string): TurnLatencyTrace | undefined {
    return (
      this.coordinator.getTrace(sessionId, turnId) ??
      this.completedTraces.get(this.turnKey(sessionId, turnId))
    );
  }

  protected rememberCompletedTrace(settlement: TurnSettlement): void {
    const key = this.turnKey(settlement.sessionId, settlement.turnId);
    if (this.completedTraces.size >= 256) {
      const oldest = this.completedTraces.keys().next().value;
      if (oldest !== undefined) this.completedTraces.delete(oldest);
    }
    this.completedTraces.set(key, settlement.trace);
  }

  protected markTurnRetired(sessionId: string, turnId: string): void {
    const key = this.turnKey(sessionId, turnId);
    if (this.retiredTurns.size >= 256) {
      const oldest = this.retiredTurns.values().next().value;
      if (oldest !== undefined) this.retiredTurns.delete(oldest);
    }
    this.retiredTurns.add(key);
  }

  /** 由协调器调用的同步派边界；真正的 worker 完成仍走 handleWorkerUpdate 串行写回。 */
  protected startTurnWorker(request: TurnWorkerRequest): void {
    const memory = request.directive.kind === "MEMORY_RECALL";
    const capId = memory ? "memory_recall" : request.directive.capability;
    const spec = this.registry.getSpec(capId);
    const rawIntent = memory
      ? request.querySummary
      : typeof request.directive.input["intent"] === "string"
        ? request.directive.input["intent"]
        : JSON.stringify(request.directive.input);
    const action: ActiveAction = {
      actionId: request.workerId,
      capId,
      intent: rawIntent,
      triggerEvidence: rawIntent.length > 0 ? rawIntent : capId,
      etaTier: spec.latencyTier,
      originTurnId: request.turnId,
      workerKind: request.kind,
    };
    this.issuedActionIds.add(request.workerId);
    this.getSessionActions(request.sessionId).set(request.workerId, action);
    this.settledActions.delete(request.workerId);
    this.workerRequests.set(request.workerId, request);
    const trace = this.coordinator.getTrace(request.sessionId, request.turnId);
    const onWorkerUpdate = async (
      update: import("@chorus-bot/contracts").WorkerStepUpdate,
    ): Promise<void> => {
      const operation = () => this.handleWorkerUpdate(request.sessionId, update);
      if (trace === undefined) await operation();
      else await runWithTurnTrace(trace, operation);
    };
    if (request.directive.kind === "MEMORY_RECALL") {
      const spawn = this.orchestrator.spawnMemoryRecall;
      if (spawn === undefined) throw new Error("SlowOrchestrator 不支持 memory recall wave");
      void Promise.resolve(
        spawn.call(this.orchestrator, {
          sessionId: request.sessionId,
          actionId: request.workerId,
          queries: request.directive.queries,
          scope: request.scope,
          onWorkerUpdate,
        }),
      ).catch((error: unknown) => this.reportSpawnFailure(request, error));
      return;
    }
    const turnHints = this.coordinator.getTurnContextHints(request.sessionId, request.turnId);
    void this.orchestrator
      .spawnAction({
        sessionId: request.sessionId,
        action,
        recentTurns: turnHints?.recentHistory ?? [],
        ...(turnHints !== undefined && turnHints.ambientNotes.length > 0
          ? { ambientNotes: turnHints.ambientNotes }
          : {}),
        scope: request.scope,
        onWorkerUpdate,
      })
      .catch((error: unknown) => this.reportSpawnFailure(request, error));
  }

  private reportSpawnFailure(request: TurnWorkerRequest, error: unknown): void {
    if (this.settledActions.has(request.workerId)) return;
    void this.handleWorkerUpdate(request.sessionId, {
      actionId: request.workerId,
      capId:
        request.directive.kind === "MEMORY_RECALL" ? "memory_recall" : request.directive.capability,
      status: "FAILED",
      summary: error instanceof Error ? error.message : String(error),
      errorCode: "WORKER_DISPATCH_FAILED",
    }).catch(this.onBackgroundError);
  }

  /** 协调器已先把 worker 标为 FAILED；这里只补持久化审计，不能再次触发重入。 */
  protected async recordPhysicalWorkerTimeout(
    request: TurnWorkerRequest,
    reason: string,
  ): Promise<void> {
    this.settledActions.add(request.workerId);
    this.activeActions.get(request.sessionId)?.delete(request.workerId);
    this.workerRequests.delete(request.workerId);
    this.workerFactBuffers.delete(request.workerId);
    await this.serialize(request.sessionId, async () => {
      await this.append({
        type: "WORKER_UPDATE",
        eventId: this.createId(),
        sessionId: request.sessionId,
        timestamp: this.now().toISOString(),
        actionId: request.workerId,
        capId:
          request.directive.kind === "MEMORY_RECALL"
            ? "memory_recall"
            : request.directive.capability,
        status: "FAILED",
        summary: reason,
        errorCode: "TURN_WORKER_TIMEOUT",
      });
    });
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

  protected reserveActionId(
    action: import("../silent-kernel.js").PlannedAction,
    turnId: string,
  ): import("../silent-kernel.js").PlannedAction {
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
