import { createHash } from "node:crypto";
import {
  createTurnLatencyTrace,
  DEFAULT_MAX_FACTS_RETAINED,
  SparkUrgencySchema,
  type MindState,
  type SparkItem,
  type TurnWorkerRequest,
  type VerifiedFactSnapshot,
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
import type { TurnSettlement } from "./turn-coordinator.js";

export type {
  ForkConsolidationHandler,
  ForkConsolidationTriggerInput,
  SilentKernelOptions,
} from "./kernel/contracts.js";

function factMetadata(text: string, key: "factId" | "node" | "createdAt"): string | undefined {
  const sourceKey = key === "node" ? "node" : key;
  return new RegExp(`(?:^|\\[|\\|)\\s*${sourceKey}=([^ |\\]]+)`, "u").exec(text)?.[1];
}

/** 全局唯一权威写者；EventLog/MindState 串行，Gate 与 Talker 异步执行永远在队列外。 */
export class DefaultSilentKernel extends KernelUserInput implements SilentKernel {
  public constructor(options: SilentKernelOptions) {
    super(options);
  }

  public handleWorkerUpdate(
    sessionId: string,
    update: WorkerStepUpdate,
  ): Promise<MindState | null> {
    return this.serialize(sessionId, async () => {
      if (this.settledActions.has(update.actionId)) return null;
      const request = this.workerRequests.get(update.actionId);
      // 没有本回合所有权，或已被物理超时/抢占摘除的 worker，连事件日志也不能污染新回合。
      if (
        request === undefined ||
        this.coordinator.workerTurnId(sessionId, update.actionId) !== request.turnId
      ) {
        return null;
      }

      if (update.status === "STEP_CLUE") {
        await this.appendWorkerUpdate(sessionId, update);
        if (request.kind === "memory_recall") {
          // 硬约束：memory wave 的 CLUE 只可作为传输噪声被丢弃，绝不提前投影。
          return await this.mindStates.get(sessionId);
        }
        try {
          const projected = this.registry.getProjector(update.capId).projectToFacts(update);
          const buffered = this.workerFactBuffers.get(update.actionId) ?? [];
          this.workerFactBuffers.set(
            update.actionId,
            deduplicate([...buffered, ...projected.facts]),
          );
        } catch (error) {
          this.onBackgroundError(error);
        }
        return await this.mindStates.get(sessionId);
      }

      if (update.status === "CANCELLED") {
        this.settledActions.add(update.actionId);
        this.activeActions.get(sessionId)?.delete(update.actionId);
        this.workerRequests.delete(update.actionId);
        this.workerFactBuffers.delete(update.actionId);
        await this.appendWorkerUpdate(sessionId, update);
        const current = await this.mindStates.get(sessionId);
        this.coordinator.failWorker(sessionId, update.actionId, current, update.summary);
        return current;
      }

      let effectiveUpdate = update;
      let projectedFacts: ReturnType<
        ReturnType<typeof this.registry.getProjector>["projectToFacts"]
      > = { facts: [], passthroughSlots: {} };
      let spark: SparkItem | null = null;
      if (update.status === "DONE") {
        const spec = this.registry.getSpec(update.capId);
        const projector = this.registry.getProjector(update.capId);
        try {
          projectedFacts = projector.projectToFacts(update);
          const artifactUrl =
            typeof update.rawPayload?.["artifactUrl"] === "string"
              ? update.rawPayload["artifactUrl"]
              : undefined;
          spark =
            spec.projectionRule.targetSlot === "pending_sparks"
              ? projector.projectToSpark(update, artifactUrl)
              : null;
        } catch (error) {
          // 非法 raw 不得退回 48 字 summary；将本 worker 明确转成 FAILED 并交决策层收敛。
          effectiveUpdate = {
            ...update,
            status: "FAILED",
            summary: `Capability ${update.capId} returned an invalid result payload: ${
              error instanceof Error ? error.message : String(error)
            }`,
            errorCode: "INVALID_WORKER_PAYLOAD",
          };
          projectedFacts = { facts: [], passthroughSlots: {} };
          spark = null;
        }
      }

      const spec = this.registry.getSpec(update.capId);
      const retention = Math.min(
        50,
        spec.projectionRule.maxFactsRetained ?? DEFAULT_MAX_FACTS_RETAINED,
      );
      const bufferedFacts = this.workerFactBuffers.get(update.actionId) ?? [];
      const allFacts = deduplicate([...bufferedFacts, ...projectedFacts.facts]);
      const turnFacts = this.createTurnFacts(request, allFacts);
      const mindState = await this.mindStates.update(sessionId, (current) => {
        // 若抢占发生在异步读取之间，updater 再做一次墓碑检查，保证旧写不落到新回合。
        if (this.settledActions.has(update.actionId)) return current;
        let verifiedFacts = current.verifiedFacts;
        let pendingSparks = current.pendingSparks;
        if (effectiveUpdate.status === "FAILED") {
          verifiedFacts = deduplicate([
            ...verifiedFacts,
            `能力 ${effectiveUpdate.capId} 执行失败：${clipFact(effectiveUpdate.summary)}`,
          ]).slice(-retention);
        } else if (spec.projectionRule.targetSlot === "verified_facts") {
          verifiedFacts = deduplicate([...verifiedFacts, ...allFacts]).slice(-retention);
        }
        if (spark !== null && effectiveUpdate.status !== "FAILED") {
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
            ...(effectiveUpdate.errorCode === undefined
              ? {}
              : { slot_errorCode: effectiveUpdate.errorCode }),
          },
        };
      });

      this.settledActions.add(update.actionId);
      this.activeActions.get(sessionId)?.delete(update.actionId);
      this.workerRequests.delete(update.actionId);
      this.workerFactBuffers.delete(update.actionId);
      await this.appendWorkerUpdate(sessionId, effectiveUpdate);
      if (effectiveUpdate.status === "FAILED") {
        this.coordinator.failWorker(sessionId, update.actionId, mindState, effectiveUpdate.summary);
      } else {
        this.coordinator.completeWorker({
          sessionId,
          workerId: update.actionId,
          mindState,
          facts: turnFacts,
        });
      }
      return mindState;
    });
  }

  private async appendWorkerUpdate(sessionId: string, update: WorkerStepUpdate): Promise<void> {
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
  }

  private createTurnFacts(
    request: TurnWorkerRequest,
    texts: readonly string[],
  ): readonly Omit<VerifiedFactSnapshot, "mindVersion">[] {
    const facts: Omit<VerifiedFactSnapshot, "mindVersion">[] = [];
    const seen = new Set<string>();
    for (const text of texts) {
      const projectedId = factMetadata(text, "factId");
      const factId =
        projectedId ??
        `fact:${createHash("sha256").update(`${request.workerId}\u0000${text}`).digest("hex").slice(0, 20)}`;
      if (seen.has(factId)) continue;
      seen.add(factId);
      const nodeId = factMetadata(text, "node");
      const createdAt = factMetadata(text, "createdAt");
      facts.push({
        factId,
        text,
        workerId: request.workerId,
        kind: request.kind,
        ...(nodeId === undefined ? {} : { nodeId }),
        ...(createdAt === undefined ? {} : { createdAt }),
      });
    }
    return facts;
  }

  public handleBotSpoke(params: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly actualSpokenText: string;
    readonly wasInterrupted: boolean;
    readonly consumedSparkIds: readonly string[];
    readonly speechKind?: "ack" | "utter";
    readonly mindVersion?: number;
    readonly speechId?: string;
  }): Promise<void> {
    return this.serialize(params.sessionId, async () => {
      const owned = this.coordinator.expectsSpeech(params.sessionId, params.turnId);
      const turnKey = this.turnKey(params.sessionId, params.turnId);
      const standalone =
        !owned && !this.retiredTurns.has(turnKey) && !this.completedTraces.has(turnKey);
      const consumed = new Set(params.consumedSparkIds);
      const artifactUrls =
        consumed.size === 0
          ? []
          : collectArtifactUrls(
              await this.mindStates.get(params.sessionId),
              params.consumedSparkIds,
            );
      const seqId = await this.append({
        type: "BOT_SPOKE",
        eventId: this.createId(),
        sessionId: params.sessionId,
        timestamp: this.now().toISOString(),
        turnId: params.turnId,
        actualSpokenText: params.actualSpokenText,
        wasInterrupted: params.wasInterrupted,
        consumedSparkIds: params.consumedSparkIds,
        ...(artifactUrls.length === 0 ? {} : { artifactUrls }),
        ...(params.speechKind === undefined ? {} : { speechKind: params.speechKind }),
        ...(params.mindVersion === undefined ? {} : { mindVersion: params.mindVersion }),
      });
      this.lastBotSpokeSeqByTurn.set(this.turnKey(params.sessionId, params.turnId), seqId);
      // 被抢占回合的迟到对账仍可写 BOT_SPOKE 历史，但不能修改新回合的 MindState。
      if (consumed.size > 0 && (owned || standalone)) {
        await this.mindStates.update(params.sessionId, (current) => ({
          ...current,
          pendingSparks: current.pendingSparks.filter((spark) => !consumed.has(spark.sparkId)),
        }));
      }

      if (owned) {
        this.coordinator.finishSpeech({
          sessionId: params.sessionId,
          turnId: params.turnId,
          ...(params.speechId === undefined ? {} : { speechId: params.speechId }),
          kind: params.speechKind ?? "utter",
          text: params.actualSpokenText,
          spokenMindVersion: params.mindVersion ?? 0,
          wasInterrupted: params.wasInterrupted,
        });
      } else if (standalone) {
        const state = await this.mindStates.get(params.sessionId);
        this.finalizeCoordinatedTurn({
          sessionId: params.sessionId,
          turnId: params.turnId,
          reason: params.wasInterrupted ? "INTERRUPTED" : "COMPLETED",
          mindState: state,
          facts: [],
          spokenInThisTurn: [
            {
              kind: params.speechKind === "ack" ? "ACK" : "UTTER",
              text: params.actualSpokenText,
              mindVersion: params.mindVersion ?? 0,
            },
          ],
          reentryCount: 0,
          recallHopCount: 0,
          utterCount: params.speechKind === "ack" ? 0 : 1,
          mindVersion: params.mindVersion ?? 0,
          lastSpokenMindVersion: params.mindVersion ?? 0,
          trace: createTurnLatencyTrace(params.sessionId, params.turnId),
        });
      }
    });
  }

  /** 唯一逻辑回合收尾：ACK 被过滤，UTTER 汇总后仅触发一次 Epoch/侧车。 */
  protected finalizeCoordinatedTurn(settlement: TurnSettlement): void {
    void this.serialize(settlement.sessionId, async () => {
      this.rememberCompletedTrace(settlement);
      await this.append({
        type: "TURN_SETTLED",
        eventId: this.createId(),
        sessionId: settlement.sessionId,
        timestamp: this.now().toISOString(),
        turnId: settlement.turnId,
        reason: settlement.reason,
        mindVersion: settlement.mindVersion,
        lastSpokenMindVersion: settlement.lastSpokenMindVersion,
        reentryCount: settlement.reentryCount,
        recallHopCount: settlement.recallHopCount,
        utterCount: settlement.utterCount,
      });
      const userText = await this.findUserText(settlement.sessionId, settlement.turnId);
      const actualBotSpokenText = settlement.spokenInThisTurn
        .filter((item) => item.kind === "UTTER" && item.text.trim().length > 0)
        .map((item) => item.text)
        .join("\n");
      const botSpokeSeqId =
        this.lastBotSpokeSeqByTurn.get(this.turnKey(settlement.sessionId, settlement.turnId)) ?? 0;
      this.lastBotSpokeSeqByTurn.delete(this.turnKey(settlement.sessionId, settlement.turnId));
      // 纯 standalone ACK 没有用户事实需要整理；绝不能伪造成 UTTER 或触发 Epoch/侧车。
      if (userText.trim().length === 0 && actualBotSpokenText.trim().length === 0) return;

      const useForkStrategy =
        this.consolidationStrategy === "talker_cache_safe_fork" &&
        this.onForkConsolidate !== undefined;
      let initiatedFlip: InFlightEpochFlip | undefined;
      if (this.epochController !== undefined) {
        this.epochController.recordCommittedTurn({
          sessionId: settlement.sessionId,
          turnId: settlement.turnId,
          userText,
          assistantText: actualBotSpokenText,
          committedSeq: botSpokeSeqId,
        });
        initiatedFlip = this.epochController.beginFlipIfEligible(settlement.sessionId);
      }

      if (useForkStrategy) {
        const shouldRunFork = this.epochController === undefined || initiatedFlip !== undefined;
        if (shouldRunFork) {
          if (this.consolidationSignal?.aborted ?? false) {
            if (initiatedFlip !== undefined) {
              this.epochController?.abortFlip(
                settlement.sessionId,
                initiatedFlip.flipWatermarkTurnId,
              );
            }
          } else {
            const latestMindState = await this.mindStates.get(settlement.sessionId);
            const flipToCommit = initiatedFlip;
            void this.runForkConsolidation({
              sessionId: settlement.sessionId,
              turnId: settlement.turnId,
              botSpokeSeqId,
              userText,
              actualBotSpokenText,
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

      let memorySidecarHandlesFlip = false;
      for (const sidecar of this.registry.listSidecars()) {
        if (useForkStrategy && sidecar.sidecarId === "memory") continue;
        const ownsEpochFlip =
          !useForkStrategy && initiatedFlip !== undefined && sidecar.sidecarId === "memory";
        if (ownsEpochFlip) memorySidecarHandlesFlip = true;
        const flipToCommit = ownsEpochFlip ? initiatedFlip : undefined;
        void sidecar
          .onTurnCommitted({
            sessionId: settlement.sessionId,
            userText,
            actualBotSpokenText,
          })
          .then(async (patch) => {
            if (Object.keys(patch).length > 0) {
              const v2Projection = extractV2Projection(patch);
              await this.mindStates.update(settlement.sessionId, (current) => ({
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
                  settlement.sessionId,
                  flipToCommit.flipWatermarkTurnId,
                );
              } else {
                this.epochController?.abortFlip(
                  settlement.sessionId,
                  flipToCommit.flipWatermarkTurnId,
                );
              }
            }
          })
          .catch((error: unknown) => {
            if (flipToCommit !== undefined) {
              this.epochController?.abortFlip(
                settlement.sessionId,
                flipToCommit.flipWatermarkTurnId,
              );
            }
            this.onBackgroundError(error);
          });
      }
      if (!useForkStrategy && initiatedFlip !== undefined && !memorySidecarHandlesFlip) {
        this.epochController?.commitFlip(settlement.sessionId, initiatedFlip.flipWatermarkTurnId);
      }
    }).catch(this.onBackgroundError);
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
      await this.sink.onMindStateUpdated?.({
        sessionId: params.sessionId,
        mindState,
        triggerReason: "PROACTIVE",
      });
    });
  }

  public async triggerExternalEpochFlip(sessionId: string): Promise<boolean> {
    if (this.epochController === undefined) return false;
    const initiatedFlip = this.epochController.beginFlipIfEligible(sessionId, {
      forceExternalTrigger: true,
    });
    if (initiatedFlip === undefined) return false;
    const useForkStrategy =
      this.consolidationStrategy === "talker_cache_safe_fork" &&
      this.onForkConsolidate !== undefined;
    if (!useForkStrategy) {
      return this.epochController.commitFlip(sessionId, initiatedFlip.flipWatermarkTurnId)
        .committed;
    }
    const latestMindState = await this.mindStates.get(sessionId);
    const turns = this.epochController.getCommittedTurns(sessionId);
    const lastTurn = turns.at(-1);
    return await this.runForkConsolidation({
      sessionId,
      turnId: initiatedFlip.flipWatermarkTurnId,
      botSpokeSeqId: lastTurn?.committedSeq ?? 0,
      userText: lastTurn?.userText ?? "",
      actualBotSpokenText: lastTurn?.assistantText ?? "",
      mindState: latestMindState,
      flipWatermarkTurnId: initiatedFlip.flipWatermarkTurnId,
      flipTriggerReason: initiatedFlip.triggerReason,
      ...(this.consolidationSignal !== undefined ? { signal: this.consolidationSignal } : {}),
    });
  }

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
