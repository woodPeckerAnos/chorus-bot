import {
  createTurnLatencyTrace,
  getCurrentTurnTrace,
  runWithTurnTrace,
  type CognitiveSidecar,
  type MindState,
  type StanceFrame,
  type WorkerStepUpdate,
} from "@chorus-bot/contracts";
import type { ActiveAction } from "./contracts.js";
import { type ParsedV2Projection, deduplicate, parseV2Projection } from "./helpers.js";
import { KernelRuntime } from "./runtime.js";
import type { Step0Decision } from "../silent-kernel.js";

/**
 * 内核用户输入层：处理 `handleUserInput`，并承载 Step 0 决策校验、
 * 侧车 prefetch 与同步记忆投影读取等只被该入口使用的辅助方法。
 */
export abstract class KernelUserInput extends KernelRuntime {
  /** 由子类 `DefaultSilentKernel` 实现，供异步 action 回调回到内核的统一入口。 */
  public abstract handleWorkerUpdate(
    sessionId: string,
    update: WorkerStepUpdate,
  ): Promise<MindState | null>;

  public handleUserInput(params: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly userText: string;
    readonly modality: "text" | "voice";
  }): Promise<StanceFrame> {
    // 聚合窗已在入口释放；从这里起用 ALS 隐式串联本 Turn 的前台打点。
    // 不改 SilentKernel/Step0/Speech/Llm/Gateway 的任何业务方法签名。
    const trace = createTurnLatencyTrace(params.sessionId, params.turnId);
    return runWithTurnTrace(trace, () =>
      this.serialize(params.sessionId, async () => {
        this.turnUserText.set(this.turnKey(params.sessionId, params.turnId), params.userText);
        await this.append({
          type: "USER_SPOKE",
          eventId: this.createId(),
          sessionId: params.sessionId,
          timestamp: this.now().toISOString(),
          turnId: params.turnId,
          text: params.userText,
          modality: params.modality,
        });
        this.epochController?.recordPendingUserTurn(
          params.sessionId,
          params.turnId,
          params.userText,
        );

        const recentTurns = await this.eventLog.listRecentTurns(params.sessionId, 3);
        const activeBefore = [...(this.activeActions.get(params.sessionId)?.values() ?? [])];
        const currentMindState = await this.mindStates.get(params.sessionId);
        // 0ms 同步读取 V2 记忆投影（Priority 护栏 + 当前自由画布 + 语用遥测），不触发任何网络或扫描。
        const syncProjection = this.readSyncMemoryProjection(params.sessionId);
        const effectivePriorityDirectives =
          syncProjection?.priorityDirectives ?? currentMindState.priorityDirectives;
        const effectiveWorkingCanvas =
          syncProjection?.workingCanvas ?? currentMindState.workingCanvas;

        // Step 0 与全部侧车同时起跑。V2 记忆侧车 prefetch 为 0ms 空操作，热上下文已由 syncProjection 同步挂载。
        const [rawDecision, recalledMemories] = await Promise.all([
          this.step0.decide({
            userText: params.userText,
            recentTurns,
            activeActions: activeBefore.map(({ actionId, capId, intent }) => ({
              actionId,
              capId,
              intent,
            })),
            routerCards: this.registry.listRouterCards(),
            ...(effectivePriorityDirectives.length > 0
              ? {
                  priorityDirectivesSummary: effectivePriorityDirectives.map(
                    (rule) => rule.ruleText,
                  ),
                }
              : {}),
            ...(effectiveWorkingCanvas !== undefined &&
            effectiveWorkingCanvas.contentMarkdown.length > 0
              ? { workingCanvasMarkdown: effectiveWorkingCanvas.contentMarkdown }
              : {}),
            // 已登记但探活降级的能力不在名片里；显式告知 Step 0，才能把“用户要的能力
            // 暂时挂了”转成 missingCapabilities，而不是盲目派发必败任务。
            ...(this.registry.listUnavailableCards === undefined
              ? {}
              : { unavailableCapabilities: this.registry.listUnavailableCards() }),
          }),
          this.prefetchAll(params.sessionId, params.userText),
        ]);
        const decision = this.validateDecision(rawDecision);

        // 取消语义由 actionsToCancel 独立承载（与 posture 正交）。清洗层已按权威
        // activeActions 过滤并在改口场景补齐；这里再做一次活跃/墓碑过滤兜底，
        // 防止模型编造或重复取消已结束的 id。
        const cancelledActionIds = [...decision.actionsToCancel].filter((actionId) => {
          const active = this.activeActions.get(params.sessionId)?.has(actionId) ?? false;
          return active || !this.settledActions.has(actionId);
        });
        for (const actionId of cancelledActionIds) this.settledActions.add(actionId);
        await this.orchestrator.cancelActions(
          cancelledActionIds,
          `turn ${params.turnId}: ${decision.posture}`,
        );
        for (const actionId of cancelledActionIds) {
          this.activeActions.get(params.sessionId)?.delete(actionId);
        }

        const sessionActions = this.getSessionActions(params.sessionId);
        const actionsToSpawn = decision.actionsToSpawn.map((action) =>
          this.reserveActionId(action, params.turnId),
        );
        const spawnedActionIds: string[] = [];
        for (const action of actionsToSpawn) {
          const spec = this.registry.getSpec(action.capId);
          const active: ActiveAction = { ...action, etaTier: spec.latencyTier };
          sessionActions.set(action.actionId, active);
          this.settledActions.delete(action.actionId);
          spawnedActionIds.push(action.actionId);
        }

        const mindState = await this.mindStates.update(params.sessionId, (current) => ({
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
        const posture =
          decision.posture === "HOLD" && spawnedActionIds.length === 0
            ? "DIRECT"
            : decision.posture;
        const stance: StanceFrame = {
          turnId: params.turnId,
          stateVersion: mindState.stateVersion,
          posture,
          holdTimeoutMs: posture === "HOLD" ? this.resolveHoldTimeout(decision) : 0,
          // 前台打断与 posture 正交；有实际取消时清洗层已保证 interrupt=true（R1），
          // 这里再做一次对齐，绝不让“取消了旧任务但前台旧流继续播”的组合漏出。
          interruptCurrentSpeech: decision.interruptCurrentSpeech || cancelledActionIds.length > 0,
          inflightActions: [...sessionActions.values()].map((action) => ({
            actionId: action.actionId,
            capId: action.capId,
            intent: action.intent,
            etaTier: action.etaTier,
          })),
          missingCapabilities: decision.missingCapabilities,
          forbidClaimingIncapacity: true,
          forbidGuessingFacts: posture === "BRIDGE" || posture === "HOLD",
          ...(decision.suggestedAngle === undefined
            ? {}
            : { suggestedAngle: decision.suggestedAngle }),
        };
        await this.append({
          type: "STANCE_ISSUED",
          eventId: this.createId(),
          sessionId: params.sessionId,
          timestamp: this.now().toISOString(),
          turnId: params.turnId,
          posture: stance.posture,
          interruptCurrentSpeech: stance.interruptCurrentSpeech,
          spawnedActionIds,
          cancelledActionIds,
        });

        // 先同步姿态，再异步启动慢核。即使 Tier 2 MCP 连接很慢，也绝不会拖延
        // handleUserInput 返回或前台 BRIDGE 的第一个字。
        await this.sink.onStanceReady({
          sessionId: params.sessionId,
          userText: params.userText,
          stance,
          mindState,
        });
        for (const action of actionsToSpawn) {
          const savedTrace = getCurrentTurnTrace();
          void this.orchestrator
            .spawnAction({
              sessionId: params.sessionId,
              action,
              recentTurns,
              onWorkerUpdate: async (update) => {
                // WorkerPool 边界仍靠 actionId 关联；这里只显式恢复诊断上下文，
                // 不让后台回调串到之后新建的其他 Turn。
                if (savedTrace === undefined) {
                  await this.handleWorkerUpdate(params.sessionId, update);
                } else {
                  await runWithTurnTrace(savedTrace, () =>
                    this.handleWorkerUpdate(params.sessionId, update),
                  );
                }
              },
            })
            .catch(this.onBackgroundError);
        }
        return stance;
      }),
    );
  }

  protected validateDecision(decision: Step0Decision): Step0Decision {
    const missing = new Set(decision.missingCapabilities);
    const actionsToSpawn = decision.actionsToSpawn.filter((action) => {
      if (this.registry.hasCapability(action.capId)) return true;
      missing.add(action.capId);
      return false;
    });
    return { ...decision, actionsToSpawn, missingCapabilities: [...missing] };
  }

  protected resolveHoldTimeout(decision: Step0Decision): number {
    if (decision.holdTimeoutMs > 0) return decision.holdTimeoutMs;
    const first = decision.actionsToSpawn[0];
    if (first === undefined) return 1800;
    return this.registry.getSpec(first.capId).holdFallbackMs || 1800;
  }

  protected async prefetchAll(sessionId: string, userText: string): Promise<readonly string[]> {
    const groups = await Promise.all(
      this.registry.listSidecars().map((sidecar) => this.prefetchOne(sidecar, sessionId, userText)),
    );
    return groups.flat();
  }

  protected prefetchOne(
    sidecar: CognitiveSidecar,
    sessionId: string,
    userText: string,
  ): Promise<readonly string[]> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<readonly string[]>((resolve) => {
      timer = setTimeout(() => {
        controller.abort(
          `sidecar ${sidecar.sidecarId} prefetch exceeded ${this.prefetchTimeoutMs}ms`,
        );
        resolve([]);
      }, this.prefetchTimeoutMs);
    });
    const prefetch = sidecar
      .prefetch({ sessionId, userText, signal: controller.signal })
      .catch(() => [] as readonly string[]);
    return Promise.race([prefetch, timeout]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }

  /**
   * 0ms 同步读取支持 V2 记忆投影的侧车状态（鸭子类型隔离，内核不依赖插件包）。
   */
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
