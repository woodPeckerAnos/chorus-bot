import type {
  CognitiveSidecar,
  EffectScope,
  FailureTaxonomy,
  InputEnvelope,
} from "@chorus-bot/contracts";
import { buildAmbientNote } from "../context-compiler.js";
import { type ParsedV2Projection, deduplicate, parseV2Projection } from "./helpers.js";
import { KernelRuntime } from "./runtime.js";
import type { TurnAcceptance } from "../silent-kernel.js";

/** 新输入入口：只做持久化与同步投影；策略全部交给事件驱动的 TurnDecisionGate。 */
export abstract class KernelUserInput extends KernelRuntime {
  public async handleUserBargeIn(sessionId: string): Promise<void> {
    const turnId = this.coordinator.currentTurnId(sessionId);
    if (turnId === undefined) return;
    for (const action of this.activeActions.get(sessionId)?.values() ?? []) {
      if (action.originTurnId === turnId) this.settledActions.add(action.actionId);
    }
    this.markTurnRetired(sessionId, turnId);
    this.coordinator.preempt(sessionId, "INTERRUPTED");
  }

  public handleUserInput(params: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly userText: string;
    readonly modality: "text" | "voice";
    readonly inputEnvelope?: InputEnvelope;
    readonly skipUserEventAppend?: boolean;
    readonly precompiledHistory?: readonly {
      readonly role: "user" | "assistant";
      readonly text: string;
    }[];
    readonly ambientNotes?: readonly string[];
  }): Promise<TurnAcceptance> {
    // 抢占不能等数据库或 prefetch：先同步中止旧 turn 的所有操作，再把旧 action 墓碑化。
    const previousTurnId = this.coordinator.currentTurnId(params.sessionId);
    if (previousTurnId !== undefined) {
      for (const action of this.activeActions.get(params.sessionId)?.values() ?? []) {
        if (action.originTurnId === previousTurnId) this.settledActions.add(action.actionId);
      }
      this.markTurnRetired(params.sessionId, previousTurnId);
      this.coordinator.preempt(params.sessionId, "SUPERSEDED");
    }
    return this.serialize(params.sessionId, async () => {
      this.turnUserText.set(this.turnKey(params.sessionId, params.turnId), params.userText);
      if (params.skipUserEventAppend !== true) {
        await this.append({
          type: "USER_SPOKE",
          eventId: this.createId(),
          sessionId: params.sessionId,
          timestamp: this.now().toISOString(),
          turnId: params.turnId,
          text: params.userText,
          modality: params.modality,
          visibility: "normal",
          ...(params.inputEnvelope === undefined ? {} : { inputEnvelope: params.inputEnvelope }),
        });
      }
      this.epochController?.recordPendingUserTurn(params.sessionId, params.turnId, params.userText);

      const [recentHistory, currentMindState, recalledMemories] = await Promise.all([
        params.precompiledHistory !== undefined
          ? Promise.resolve(params.precompiledHistory)
          : this.eventLog.listRecentTurns(params.sessionId, 3),
        this.mindStates.get(params.sessionId),
        this.prefetchAll(params.sessionId, params.userText),
      ]);
      const syncProjection = this.readSyncMemoryProjection(params.sessionId);
      const nextMindState = await this.mindStates.update(params.sessionId, (current) => ({
        ...current,
        recalledMemories: deduplicate([...recalledMemories, ...current.recalledMemories]).slice(
          0,
          20,
        ),
        ...(syncProjection === undefined
          ? {}
          : {
              priorityDirectives: syncProjection.priorityDirectives,
              ...(syncProjection.workingCanvas !== undefined
                ? { workingCanvas: syncProjection.workingCanvas }
                : {}),
              pragmaticTelemetry: syncProjection.pragmaticTelemetry,
            }),
      }));
      const hasMediaInput =
        params.inputEnvelope?.parts.some((part) => part.type === "media") ?? false;
      // 优先复用 ContextCompiler 产出的只读环境注脚；若调用方直调内核但携带 inputEnvelope.ambient，则按同一规则派生。
      const derivedAmbient =
        params.ambientNotes !== undefined
          ? params.ambientNotes
          : (() => {
              const note = buildAmbientNote(params.inputEnvelope?.ambient);
              return note === undefined ? [] : [note];
            })();
      // startTurn 只同步启动 Gate，不 await LLM；新输入/ worker 回执因此可以继续进入队列。
      return this.coordinator.startTurn({
        sessionId: params.sessionId,
        turnId: params.turnId,
        userText: params.userText,
        mindState: nextMindState ?? currentMindState,
        recentHistory,
        hasMediaInput,
        ambientNotes: derivedAmbient,
      });
    });
  }

  /**
   * 统一记录回合失败并执行风控防投毒隔离：
   * - INPUT_BLOCKED：将触发本轮的 USER_SPOKE 标为 quarantined，阻止毒丸继续进入后续模型上下文；
   * - OUTPUT_BLOCKED：将助手侧半截草稿标为 quarantined（无草稿时补写隔离态墓碑）；
   * - 同步追加 FAILURE_NOTICE 领域事件并发布稳态 failure_notice 游标事件。
   */
  public handleTurnFailure(params: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly code: FailureTaxonomy;
    readonly retryable: boolean;
    readonly userHint: string;
  }): Promise<readonly string[]> {
    return this.serialize(params.sessionId, async () => {
      let quarantinedNodeIds: readonly string[] = [];
      if (params.code === "INPUT_BLOCKED") {
        quarantinedNodeIds =
          (await this.eventLog.quarantineTurn?.({
            sessionId: params.sessionId,
            turnId: params.turnId,
            roles: ["user"],
            reason: params.code,
          })) ?? [];
      } else if (params.code === "OUTPUT_BLOCKED") {
        quarantinedNodeIds =
          (await this.eventLog.quarantineTurn?.({
            sessionId: params.sessionId,
            turnId: params.turnId,
            roles: ["assistant"],
            reason: params.code,
          })) ?? [];
      }

      await this.append({
        type: "FAILURE_NOTICE",
        eventId: this.createId(),
        sessionId: params.sessionId,
        timestamp: this.now().toISOString(),
        turnId: params.turnId,
        code: params.code,
        retryable: params.retryable,
        userHint: params.userHint,
        ...(quarantinedNodeIds.length === 0 ? {} : { quarantinedNodeIds }),
      });

      this.egressStream?.publish({
        sessionId: params.sessionId,
        turnId: params.turnId,
        kind: "failure_notice",
        payload: {
          code: params.code,
          turnId: params.turnId,
          retryable: params.retryable,
          userHint: params.userHint,
          ...(quarantinedNodeIds.length === 0
            ? {}
            : { quarantinedNodeIds: [...quarantinedNodeIds] }),
        },
      });

      return quarantinedNodeIds;
    });
  }

  protected async prefetchAll(sessionId: string, userText: string): Promise<readonly string[]> {
    const scope = this.kernelScope.fork(`prefetch:${sessionId}`);
    try {
      const groups = await Promise.all(
        this.registry
          .listSidecars()
          // 情绪侧车改为覆写式单槽位（emotionalState.emotion）喂给 Talker，
          // 绝不再重复 append 进 MindState.recalledMemories 造成 `情绪=calm` 刷屏。
          .filter((sidecar) => sidecar.sidecarId !== "emotion")
          .map((sidecar) => this.prefetchOne(sidecar, sessionId, userText, scope)),
      );
      return groups.flat();
    } finally {
      await scope.dispose("prefetch finished");
    }
  }

  protected prefetchOne(
    sidecar: CognitiveSidecar,
    sessionId: string,
    userText: string,
    parentScope: EffectScope,
  ): Promise<readonly string[]> {
    const scope = parentScope.fork(`prefetch:${sidecar.sidecarId}`);
    const controller = new AbortController();
    const abort = (): void => controller.abort(`prefetch ${sidecar.sidecarId} disposed`);
    scope.onDispose("abort-prefetch", abort);
    const timeout = new Promise<readonly string[]>((resolve) => {
      scope.setTimeout(
        "prefetch-timeout",
        () => {
          controller.abort(
            `sidecar ${sidecar.sidecarId} prefetch exceeded ${this.prefetchTimeoutMs}ms`,
          );
          resolve([]);
        },
        this.prefetchTimeoutMs,
      );
    });
    const prefetch = sidecar
      .prefetch({ sessionId, userText, signal: controller.signal })
      .catch(() => [] as readonly string[]);
    return Promise.race([prefetch, timeout]).finally(async () => {
      await scope.dispose("prefetch settled");
    });
  }

  /** 0ms 同步读取 V2 投影；通过窄鸭子类型保持 kernel 不依赖 memory 插件。 */
  protected readSyncMemoryProjection(sessionId: string): ParsedV2Projection | undefined {
    for (const sidecar of this.registry.listSidecars()) {
      const candidate = sidecar as CognitiveSidecar & {
        getSessionProjection?: (sid: string) => unknown;
      };
      if (typeof candidate.getSessionProjection === "function") {
        const raw = candidate.getSessionProjection(sessionId);
        const parsed = parseV2Projection(raw);
        if (parsed !== undefined) return parsed;
      }
    }
    return undefined;
  }
}
