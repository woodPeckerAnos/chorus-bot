/**
 * SilentKernel 模块入口。
 *
 * `DefaultSilentKernel` 组合用户输入、worker 更新、外部触发器与 fork 整理，并保留
 * 原公开契约的 re-export。其继承链与辅助按层次放在 `./kernel/`：
 * `runtime.ts` 持有依赖和 session 状态，`user-input.ts` 处理主输入流程，
 * `helpers.ts` 提供纯函数辅助，`contracts.ts` 定义公开选项与类型。
 */
import {
  DEFAULT_MAX_FACTS_RETAINED,
  SparkUrgencySchema,
  type MindState,
  type SparkItem,
  type WorkerStepUpdate,
} from "@chorus-bot/contracts";
import type { InFlightEpochFlip } from "./epoch-flip-controller.js";
import type { ForkConsolidationTriggerInput, SilentKernelOptions } from "./kernel/contracts.js";
import {
  clipFact,
  collectArtifactUrls,
  deduplicate,
  extractV2Projection,
  isRecord,
} from "./kernel/helpers.js";
import { KernelUserInput } from "./kernel/user-input.js";
import type { SilentKernel } from "./silent-kernel.js";

export type {
  ForkConsolidationHandler,
  ForkConsolidationTriggerInput,
  SilentKernelOptions,
} from "./kernel/contracts.js";

/**
 * 全局唯一权威写者。
 *
 * 所有会改变 EventLog / MindState 的公开入口都进入同一个 session 串行队列。
 * 这不是为了限制 Worker 并行度（Worker 仍在队列外并行执行），而是给“用户新输入、
 * Worker 回执、实际播报对账”建立确定顺序，防止 CAS 重试把较新的用户意图覆盖掉。
 *
 * 进程内运行态（不落盘，重启即清空）：
 * - sessionTails：每个 session 的串行队列尾，负责排队与清理；
 * - activeActions：仍在执行的 action，是“可取消集合”与 inflightActions 的来源；
 * - settledActions：已取消/已终结 action 的墓碑，用于挡住迟到回执；
 * - issuedActionIds：历次签发过的 actionId，防止模型跨 Turn 复用 id；
 * - turnUserText：turnId → 用户原文缓存，供 BOT_SPOKE 对账时取回原文。
 * 会话历史与事实状态以 EventLog / MindStateStore 为准，不在这里保存。
 */
export class DefaultSilentKernel extends KernelUserInput implements SilentKernel {
  public constructor(options: SilentKernelOptions) {
    super(options);
  }

  public handleWorkerUpdate(
    sessionId: string,
    update: WorkerStepUpdate,
  ): Promise<MindState | null> {
    return this.serialize(sessionId, async () => {
      // 取消墓碑与终态去重是内核的最后一道防线。即便某个第三方 MCP 完全忽略
      // AbortSignal，旧任务晚到的 DONE 也无法污染新一轮 verifiedFacts/pendingSparks。
      if (this.settledActions.has(update.actionId)) return null;

      await this.append({
        type: "WORKER_UPDATE",
        eventId: this.createId(),
        sessionId,
        timestamp: this.now().toISOString(),
        actionId: update.actionId,
        capId: update.capId,
        status: update.status,
        summary: update.summary,
        ...(update.errorCode === undefined ? {} : { errorCode: update.errorCode }),
      });
      if (update.status === "CANCELLED") {
        this.activeActions.get(sessionId)?.delete(update.actionId);
        this.settledActions.add(update.actionId);
        return null;
      }

      const isTerminal = update.status === "DONE" || update.status === "FAILED";
      if (isTerminal) {
        this.activeActions.get(sessionId)?.delete(update.actionId);
        this.settledActions.add(update.actionId);
      }

      const spec = this.registry.getSpec(update.capId);
      const projector = this.registry.getProjector(update.capId);
      const artifactUrl =
        typeof update.rawPayload?.["artifactUrl"] === "string"
          ? update.rawPayload["artifactUrl"]
          : undefined;
      const projectedFacts = projector.projectToFacts(update);
      const spark =
        spec.projectionRule.targetSlot === "pending_sparks"
          ? projector.projectToSpark(update, artifactUrl)
          : null;

      // 环形覆盖：长网页/多步检索会把旧事实越堆越多，直接拉高下一轮 Talker 的
      // Prefill 耗时。保留条数按能力配置（默认 5），50 只是防御性硬上限。
      const retention = Math.min(
        50,
        spec.projectionRule.maxFactsRetained ?? DEFAULT_MAX_FACTS_RETAINED,
      );
      const mindState = await this.mindStates.update(sessionId, (current) => {
        let verifiedFacts = current.verifiedFacts;
        let pendingSparks = current.pendingSparks;
        if (update.status === "FAILED") {
          verifiedFacts = deduplicate([
            ...verifiedFacts,
            `能力 ${update.capId} 执行失败：${clipFact(update.summary)}`,
          ]).slice(-retention);
        } else if (spec.projectionRule.targetSlot === "verified_facts") {
          verifiedFacts = deduplicate([...verifiedFacts, ...projectedFacts.facts]).slice(
            -retention,
          );
        }
        if (spark !== null && update.status !== "FAILED") {
          pendingSparks = [
            ...pendingSparks.filter((item) => item.sparkId !== spark.sparkId),
            spark,
          ].slice(-retention);
        }
        return {
          ...current,
          verifiedFacts,
          pendingSparks,
          passthroughSlots: {
            ...current.passthroughSlots,
            ...projectedFacts.passthroughSlots,
            ...(update.errorCode === undefined ? {} : { slot_errorCode: update.errorCode }),
          },
        };
      });

      await this.sink.onMindStateUpdated({
        sessionId,
        mindState,
        triggerReason: update.status === "STEP_CLUE" ? "WORKER_CLUE" : "WORKER_DONE",
        ...(isTerminal ? { completedActionId: update.actionId } : {}),
      });
      return mindState;
    });
  }

  public handleBotSpoke(params: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly actualSpokenText: string;
    readonly wasInterrupted: boolean;
    readonly consumedSparkIds: readonly string[];
  }): Promise<void> {
    return this.serialize(params.sessionId, async () => {
      const consumed = new Set(params.consumedSparkIds);
      // 产物地址必须在消费 Spark 之前提取：一旦 pendingSparks 被清空，刷新页面或
      // 重启服务后的历史气泡就再也拿不到图片。固化进事件后 EventLog 自包含。
      const artifactUrls =
        consumed.size === 0
          ? []
          : collectArtifactUrls(
              await this.mindStates.get(params.sessionId),
              params.consumedSparkIds,
            );
      // 只接收 ChannelGateway 确认的实际文本。Talker 的 raw draft 从不调用此入口，
      // 语音 barge-in 时此处拿到的是截断后的 actualSpokenText，保证记忆与事实源一致。
      const botSpokeSeqId = await this.append({
        type: "BOT_SPOKE",
        eventId: this.createId(),
        sessionId: params.sessionId,
        timestamp: this.now().toISOString(),
        turnId: params.turnId,
        actualSpokenText: params.actualSpokenText,
        wasInterrupted: params.wasInterrupted,
        consumedSparkIds: params.consumedSparkIds,
        ...(artifactUrls.length === 0 ? {} : { artifactUrls }),
      });
      if (consumed.size > 0) {
        await this.mindStates.update(params.sessionId, (current) => ({
          ...current,
          pendingSparks: current.pendingSparks.filter((spark) => !consumed.has(spark.sparkId)),
        }));
      }

      const userText = await this.findUserText(params.sessionId, params.turnId);
      const useForkStrategy =
        this.consolidationStrategy === "talker_cache_safe_fork" &&
        this.onForkConsolidate !== undefined;

      // V2.2 前台 Epoch 窗口记账：先尾部追加本轮，再按纯物理 Cost Gate / 硬天花板评估是否发起翻页。
      let initiatedFlip: InFlightEpochFlip | undefined;
      if (this.epochController !== undefined) {
        this.epochController.recordCommittedTurn({
          sessionId: params.sessionId,
          turnId: params.turnId,
          userText,
          assistantText: params.actualSpokenText,
          committedSeq: botSpokeSeqId,
        });
        initiatedFlip = this.epochController.beginFlipIfEligible(params.sessionId);
      }

      // V2.2 趁热触发同模型 Cache-Safe Fork 整理：
      // - 未挂载 epochController 时，每轮 BOT_SPOKE 落账后立即异步触发；
      // - 挂载 epochController 时，仅在发起翻页瞬间趁热触发，确认落盘新画布后再提交水位线裁切，失败则 Fail-Closed。
      if (useForkStrategy) {
        const shouldRunFork = this.epochController === undefined || initiatedFlip !== undefined;
        if (shouldRunFork) {
          if (this.consolidationSignal?.aborted ?? false) {
            if (initiatedFlip !== undefined) {
              this.epochController?.abortFlip(params.sessionId, initiatedFlip.flipWatermarkTurnId);
            }
          } else {
            const latestMindState = await this.mindStates.get(params.sessionId);
            const flipToCommit = initiatedFlip;
            void this.runForkConsolidation({
              sessionId: params.sessionId,
              turnId: params.turnId,
              botSpokeSeqId,
              userText,
              actualBotSpokenText: params.actualSpokenText,
              mindState: latestMindState,
              ...(flipToCommit !== undefined
                ? {
                    flipWatermarkTurnId: flipToCommit.flipWatermarkTurnId,
                    flipTriggerReason: flipToCommit.triggerReason,
                  }
                : {}),
              ...(this.consolidationSignal !== undefined
                ? { signal: this.consolidationSignal }
                : {}),
            });
          }
        }
      }

      // 长期记忆提取属于事后侧车，不阻塞下一拍。其补丁写入自己的 emotionalState
      // 命名空间，侧车不能修改 verifiedFacts、pendingSparks 等内核权威字段。
      // 当启用 talker_cache_safe_fork 时仅跳过 memory 侧车的重复整理，其余侧车（如 emotion）照常运行。
      let memorySidecarHandlesFlip = false;
      for (const sidecar of this.registry.listSidecars()) {
        if (useForkStrategy && sidecar.sidecarId === "memory") {
          continue;
        }
        const ownsEpochFlip =
          !useForkStrategy && initiatedFlip !== undefined && sidecar.sidecarId === "memory";
        if (ownsEpochFlip) {
          memorySidecarHandlesFlip = true;
        }
        const flipToCommit = ownsEpochFlip ? initiatedFlip : undefined;
        void sidecar
          .onTurnCommitted({
            sessionId: params.sessionId,
            userText,
            actualBotSpokenText: params.actualSpokenText,
          })
          .then(async (patch) => {
            if (Object.keys(patch).length > 0) {
              const v2Projection = extractV2Projection(patch);
              await this.mindStates.update(params.sessionId, (current) => ({
                ...current,
                ...(v2Projection === undefined
                  ? {}
                  : {
                      priorityDirectives: v2Projection.priorityDirectives,
                      ...(v2Projection.workingCanvas !== undefined
                        ? { workingCanvas: v2Projection.workingCanvas }
                        : {}),
                      pragmaticTelemetry: v2Projection.pragmaticTelemetry,
                    }),
                emotionalState: {
                  ...current.emotionalState,
                  [sidecar.sidecarId]: this.sidecarNamespacePatch(sidecar.sidecarId, patch),
                },
              }));
            }
            if (flipToCommit !== undefined) {
              const mem = isRecord(patch["memory"]) ? patch["memory"] : undefined;
              const outcome =
                typeof mem?.["canvasOutcome"] === "string" ? mem["canvasOutcome"] : "applied";
              const persistedOk = outcome === "applied" || outcome === "intentionalNoOp";
              if (persistedOk) {
                this.epochController?.commitFlip(
                  params.sessionId,
                  flipToCommit.flipWatermarkTurnId,
                );
              } else {
                this.epochController?.abortFlip(params.sessionId, flipToCommit.flipWatermarkTurnId);
              }
            }
          })
          .catch((error: unknown) => {
            if (flipToCommit !== undefined) {
              this.epochController?.abortFlip(params.sessionId, flipToCommit.flipWatermarkTurnId);
            }
            this.onBackgroundError(error);
          });
      }

      // 若 sidecar_async 模式下未注册 memory 侧车但发起了翻页，直接提交窗口翻页以免锁死 inFlightFlip。
      if (!useForkStrategy && initiatedFlip !== undefined && !memorySidecarHandlesFlip) {
        this.epochController?.commitFlip(params.sessionId, initiatedFlip.flipWatermarkTurnId);
      }
    });
  }

  public handleExternalTrigger(params: {
    readonly sessionId: string;
    readonly source: string;
    readonly payload: Readonly<Record<string, unknown>>;
  }): Promise<void> {
    return this.serialize(params.sessionId, async () => {
      await this.append({
        type: "PROACTIVE_TRIGGER",
        eventId: this.createId(),
        sessionId: params.sessionId,
        timestamp: this.now().toISOString(),
        source: params.source,
        payload: params.payload,
      });
      const urgency = SparkUrgencySchema.catch("IDLE_PUSH").parse(params.payload["urgency"]);
      const artifactUrl =
        typeof params.payload["artifactUrl"] === "string"
          ? params.payload["artifactUrl"]
          : undefined;
      const spark: SparkItem = {
        sparkId:
          typeof params.payload["sparkId"] === "string"
            ? params.payload["sparkId"]
            : `spark:${this.createId()}`,
        capId: params.source,
        summary:
          typeof params.payload["summary"] === "string"
            ? params.payload["summary"]
            : JSON.stringify(params.payload),
        urgency,
        createdAt: this.now().toISOString(),
        ...(artifactUrl === undefined ? {} : { artifactUrl }),
      };
      const mindState = await this.mindStates.update(params.sessionId, (current) => ({
        ...current,
        pendingSparks: [
          ...current.pendingSparks.filter((item) => item.sparkId !== spark.sparkId),
          spark,
        ],
      }));
      await this.sink.onMindStateUpdated({
        sessionId: params.sessionId,
        mindState,
        triggerReason: "PROACTIVE",
      });
    });
  }

  /**
   * 外部显式触发一次无条件 Epoch 翻页（例如跨夜长静默边界）。
   * 复用与正常翻页完全一致的并发水位线与 Fail-Closed 保护。
   */
  public async triggerExternalEpochFlip(sessionId: string): Promise<boolean> {
    if (this.epochController === undefined) {
      return false;
    }
    const flip = this.epochController.beginFlipIfEligible(sessionId, {
      forceExternalTrigger: true,
    });
    if (flip === undefined) {
      return false;
    }
    const useForkStrategy =
      this.consolidationStrategy === "talker_cache_safe_fork" &&
      this.onForkConsolidate !== undefined;
    if (!useForkStrategy) {
      const committed = this.epochController.commitFlip(sessionId, flip.flipWatermarkTurnId);
      return committed.committed;
    }
    const latestMindState = await this.mindStates.get(sessionId);
    const turns = this.epochController.getCommittedTurns(sessionId);
    const lastTurn = turns.at(-1);
    return await this.runForkConsolidation({
      sessionId,
      turnId: flip.flipWatermarkTurnId,
      botSpokeSeqId: lastTurn?.committedSeq ?? 0,
      userText: lastTurn?.userText ?? "",
      actualBotSpokenText: lastTurn?.assistantText ?? "",
      mindState: latestMindState,
      flipWatermarkTurnId: flip.flipWatermarkTurnId,
      flipTriggerReason: flip.triggerReason,
      ...(this.consolidationSignal !== undefined ? { signal: this.consolidationSignal } : {}),
    });
  }

  /**
   * 执行单次异步 Fork 整理，并在带水位线时严格落实 Fail-Closed 提交/回滚契约。
   */
  private async runForkConsolidation(input: ForkConsolidationTriggerInput): Promise<boolean> {
    if (this.onForkConsolidate === undefined) {
      if (input.flipWatermarkTurnId !== undefined) {
        this.epochController?.abortFlip(input.sessionId, input.flipWatermarkTurnId);
      }
      return false;
    }
    try {
      const patch = await this.onForkConsolidate(input);
      const forkOk = patch === undefined || patch["forkOk"] !== false;
      if (!forkOk || (this.consolidationSignal?.aborted ?? false)) {
        if (input.flipWatermarkTurnId !== undefined) {
          this.epochController?.abortFlip(input.sessionId, input.flipWatermarkTurnId);
        }
        return false;
      }
      if (patch !== undefined && Object.keys(patch).length > 0) {
        const v2Projection = extractV2Projection(patch);
        if (v2Projection !== undefined) {
          await this.mindStates.update(input.sessionId, (current) => ({
            ...current,
            priorityDirectives: v2Projection.priorityDirectives,
            ...(v2Projection.workingCanvas !== undefined
              ? { workingCanvas: v2Projection.workingCanvas }
              : {}),
            pragmaticTelemetry: v2Projection.pragmaticTelemetry,
          }));
        }
      }
      if (input.flipWatermarkTurnId !== undefined) {
        this.epochController?.commitFlip(input.sessionId, input.flipWatermarkTurnId);
      }
      return true;
    } catch (error) {
      if (input.flipWatermarkTurnId !== undefined) {
        this.epochController?.abortFlip(input.sessionId, input.flipWatermarkTurnId);
      }
      this.onBackgroundError(error);
      return false;
    }
  }

  /**
   * 兼容两类侧车返回值：{ memory: patch } / { emotionalState: { emotion: patch } }
   * 以及直接的 patch 对象。最终都只写自己的 emotionalState[sidecarId]，既避免
   * memory.memory 之类的重复嵌套，也确保侧车无法覆盖其他命名空间或事实字段。
   */
  private sidecarNamespacePatch(
    sidecarId: string,
    patch: Readonly<Record<string, unknown>>,
  ): unknown {
    const direct = patch[sidecarId];
    if (isRecord(direct)) return direct;
    const emotionalState = patch["emotionalState"];
    if (isRecord(emotionalState)) {
      const namespaced = emotionalState[sidecarId];
      if (isRecord(namespaced)) return namespaced;
    }
    return patch;
  }
}
