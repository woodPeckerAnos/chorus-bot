import type { StanceFrame } from "@chorus-bot/contracts";
import { findInputByUserText, mergedExpectationForInput } from "../expectations.js";
import type { RatioMetric } from "./types.js";
import { domainEventPayload, ratioMetric } from "./primitives.js";
import type { TurnExpectation } from "../schema.js";
import type { ScenarioRun, TraceEvent } from "../trace.js";

/**
 * 姿态（DIRECT/HOLD/BRIDGE）与打断/取消控制信号的正交评估（docs/PREEMPT_SEMANTICS.md）。
 * 三者独立计数：姿态准确率绝不含打断/取消信号，打断/取消也绝不为姿态让分。
 * expectedInterrupt/expectedCancel 缺省的回合不参与对应指标，不产生虚假的满分分母。
 */
export function evaluateControlAccuracy(
  run: ScenarioRun,
  labeledTurns: ReadonlyMap<string, TurnExpectation>,
  stances: ReadonlyMap<string, { readonly stance: StanceFrame }>,
  registered: ReadonlySet<string> | undefined,
): {
  readonly posture: RatioMetric;
  readonly interrupt: RatioMetric;
  readonly cancel: RatioMetric;
  readonly skipped: number;
} {
  const cancelledTurns = new Set<string>();
  for (const event of run.timeline) {
    if (event.type !== "DOMAIN_EVENT") continue;
    const domainEvent = domainEventPayload(event);
    if (domainEvent?.type === "STANCE_ISSUED" && domainEvent.cancelledActionIds.length > 0) {
      cancelledTurns.add(domainEvent.turnId);
    }
  }
  for (const domainEvent of run.domainEvents) {
    if (domainEvent.type === "STANCE_ISSUED" && domainEvent.cancelledActionIds.length > 0) {
      cancelledTurns.add(domainEvent.turnId);
    }
  }

  let postureHits = 0;
  let postureTotal = 0;
  let interruptHits = 0;
  let interruptTotal = 0;
  let cancelHits = 0;
  let cancelTotal = 0;
  let skipped = 0;
  for (const [turnId, expectation] of labeledTurns) {
    if (expectation.handling !== "HANDLE" || expectation.posture === undefined) continue;
    // 标签要求的能力本次没有登记时，模型无从满足；算成错误会不公平，跳过并单独计数。
    if (
      registered !== undefined &&
      (expectation.capabilityIds ?? []).some((capId) => !registered.has(capId))
    ) {
      skipped += 1;
      continue;
    }
    postureTotal += 1;
    const stance = stances.get(turnId)?.stance;
    if (stance?.posture === expectation.posture) postureHits += 1;
    if (expectation.expectedInterrupt !== undefined) {
      interruptTotal += 1;
      if ((stance?.interruptCurrentSpeech === true) === expectation.expectedInterrupt)
        interruptHits += 1;
    }
    if (expectation.expectedCancel !== undefined) {
      cancelTotal += 1;
      if (cancelledTurns.has(turnId) === expectation.expectedCancel) cancelHits += 1;
    }
  }
  return {
    posture: ratioMetric(postureHits, postureTotal, "没有带 HANDLE/posture 标签的 live 输入样本"),
    interrupt: ratioMetric(
      interruptHits,
      interruptTotal,
      "没有标注 expectedInterrupt 的 live 输入样本",
    ),
    cancel: ratioMetric(cancelHits, cancelTotal, "没有标注 expectedCancel 的 live 输入样本"),
    skipped,
  };
}

/** 本次运行登记的能力；轨迹里没有记录时返回 undefined（不做跳过）。 */
export function registeredCapabilities(run: ScenarioRun): ReadonlySet<string> | undefined {
  const event = run.timeline.find((item) => item.type === "CAPABILITIES");
  const capIds = event?.payload?.["capIds"];
  if (!Array.isArray(capIds)) return undefined;
  return new Set(capIds.filter((capId): capId is string => typeof capId === "string"));
}

export function evaluateToolMetrics(
  run: ScenarioRun,
  labeledTurns: ReadonlyMap<string, TurnExpectation>,
): {
  readonly forbidden: RatioMetric;
  readonly recall: RatioMetric;
  readonly precision: RatioMetric;
} {
  const spawnedTurns = new Set<string>();
  for (const event of run.timeline) {
    if (event.type === "WORKER_STARTED" && event.turnId !== undefined)
      spawnedTurns.add(event.turnId);
    if (event.type !== "DOMAIN_EVENT") continue;
    const domainEvent = domainEventPayload(event);
    if (domainEvent?.type === "STANCE_ISSUED" && domainEvent.spawnedActionIds.length > 0) {
      spawnedTurns.add(domainEvent.turnId);
    }
  }
  // 无 DOMAIN_EVENT 轨迹时仍支持只提供 domainEvents 的记录器。
  for (const domainEvent of run.domainEvents) {
    if (domainEvent.type === "STANCE_ISSUED" && domainEvent.spawnedActionIds.length > 0) {
      spawnedTurns.add(domainEvent.turnId);
    }
  }
  let falseTriggers = 0;
  let forbiddenCount = 0;
  let requiredHits = 0;
  let requiredCount = 0;
  for (const [turnId, expectation] of labeledTurns) {
    const spawned = spawnedTurns.has(turnId);
    if (expectation.tool === "FORBIDDEN") {
      forbiddenCount += 1;
      if (spawned) falseTriggers += 1;
    } else if (expectation.tool === "REQUIRED") {
      requiredCount += 1;
      if (spawned) requiredHits += 1;
    }
  }
  return {
    forbidden: ratioMetric(falseTriggers, forbiddenCount, "没有 tool=FORBIDDEN 的 live 输入样本"),
    recall: ratioMetric(requiredHits, requiredCount, "没有 tool=REQUIRED 的 live 输入样本"),
    precision: ratioMetric(
      requiredHits,
      requiredHits + falseTriggers,
      "没有带明确工具标签的 live 工具触发样本",
    ),
  };
}

export function evaluatePrefetch(
  run: ScenarioRun,
  inputs: ReadonlyMap<string, { readonly event: TraceEvent; readonly index: number }>,
  expectations: ReadonlyMap<string, TurnExpectation>,
): { readonly hitRate: RatioMetric; readonly durationsMs: readonly number[] } {
  const expectedSamples = new Set<string>();
  const sampleByTurn = new Map<string, string>();
  const sampleByMessage = new Map<string, string>();
  for (const [turnId, input] of inputs) {
    const merged = mergedExpectationForInput(input.event, expectations);
    if (merged?.expectMemory !== true) continue;
    const key =
      input.event.messageId === undefined ? `turn:${turnId}` : `message:${input.event.messageId}`;
    expectedSamples.add(key);
    sampleByTurn.set(turnId, key);
    for (const id of sourceMessageIds(input.event)) {
      if (expectations.get(id)?.expectMemory === true) sampleByMessage.set(id, key);
    }
    sampleByMessage.set(merged.messageId, key);
  }

  const hitSamples = new Set<string>();
  const durationsMs: number[] = [];
  for (const event of run.timeline) {
    if (event.type !== "PREFETCH_FINISHED") continue;
    const duration = event.payload?.["durationMs"];
    if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0)
      durationsMs.push(duration);

    let key =
      event.messageId !== undefined
        ? sampleByMessage.get(event.messageId)
        : event.turnId === undefined
          ? undefined
          : sampleByTurn.get(event.turnId);
    if (key === undefined) {
      // 聚合 Turn 的预取事件没有 messageId/turnId，只能按逻辑文本回溯到对应输入。
      const userText = event.payload?.["userText"];
      const input =
        typeof userText === "string" ? findInputByUserText(run.timeline, userText) : undefined;
      key = input?.turnId === undefined ? undefined : sampleByTurn.get(input.turnId);
    }
    if (
      key === undefined &&
      event.messageId !== undefined &&
      expectations.get(event.messageId)?.expectMemory === true
    ) {
      // harness 的 PREFETCH_FINISHED 常只有 messageId；即使输入映射缺失也保留该有效样本。
      key = `message:${event.messageId}`;
      expectedSamples.add(key);
      sampleByMessage.set(event.messageId, key);
    }
    if (key === undefined) continue;
    expectedSamples.add(key);
    const memories = event.payload?.["memories"];
    if (Array.isArray(memories) && memories.length > 0) hitSamples.add(key);
  }
  return {
    hitRate: ratioMetric(
      hitSamples.size,
      expectedSamples.size,
      "没有 expectMemory=true 的输入样本",
    ),
    durationsMs,
  };
}

function sourceMessageIds(input: TraceEvent): readonly string[] {
  const ids = input.payload?.["sourceMessageIds"];
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

export function observedLabeledTurns(
  timeline: readonly TraceEvent[],
  expectations: ReadonlyMap<string, TurnExpectation>,
): ReadonlyMap<string, TurnExpectation> {
  const turns = new Map<string, TurnExpectation>();
  for (const event of timeline) {
    if (event.type !== "INPUT_STARTED" || event.turnId === undefined) continue;
    const merged = mergedExpectationForInput(event, expectations);
    if (merged !== undefined) turns.set(event.turnId, merged);
  }
  return turns;
}
