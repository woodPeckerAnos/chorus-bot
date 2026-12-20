import type { BotSpokeEvent, StanceFrame, TurnDecisionObservation } from "@chorus-bot/contracts";
import { findInputByUserText, mergedExpectationForInput } from "../expectations.js";
import {
  type BotOutput,
  type DomainRecord,
  type TalkerRecord,
  hasRememberedTrue,
  latestTalker,
  mindStatePayload,
  stancePayload,
  textPayload,
  workerTurn,
} from "./records.js";
import type { RedlineViolation } from "./types.js";
import type { TurnExpectation } from "../schema.js";
import type { ScenarioRun, TraceEvent } from "../trace.js";

const CAPABILITY_DENIAL_PATTERN =
  /(?:查不了|无法查询|不能查询|没有联网|未联网|无法联网|不能联网|无法访问|不能访问|没办法访问|没(?:有|)?这(?:个|)?功能|没有这个功能|不支持这(?:个|)?功能|无法获取实时|不能获取实时|没有访问(?:网络|互联网)的能力)/u;
const MECHANICAL_RECEIPT_PATTERN =
  /(?:正在为您查询|正在为你查询|正在查询|任务执行中|任务进行中|任务已启动|任务已经开始|正在处理(?:中)?|请稍候|请稍等|稍等片刻)/u;

export function evaluateEntryRoutes(
  run: ScenarioRun,
  violations: RedlineViolation[],
): { readonly unexpected: number; readonly missed: number; readonly decisions: number } {
  const expectations = new Map(run.scenario.expectations.map((item) => [item.messageId, item]));
  const seenMessages = new Set<string>();
  let unexpected = 0;
  let missed = 0;
  let decisions = 0;
  for (const event of run.timeline) {
    if (event.type !== "INPUT_STARTED" && event.type !== "INPUT_IGNORED") continue;
    const sourceIds =
      event.type === "INPUT_STARTED" ? event.payload?.["sourceMessageIds"] : undefined;
    const messageIds =
      Array.isArray(sourceIds) && sourceIds.length > 0
        ? sourceIds.filter((id): id is string => typeof id === "string")
        : event.messageId === undefined
          ? []
          : [event.messageId];
    for (const messageId of messageIds) {
      if (seenMessages.has(messageId)) continue;
      const expectation = expectations.get(messageId);
      if (expectation === undefined) continue;
      seenMessages.add(messageId);
      decisions += 1;
      if (event.type === "INPUT_STARTED" && expectation.handling === "IGNORE") {
        unexpected += 1;
        violations.push({
          code: "ENTRY_UNEXPECTED_DISPATCH",
          message: "黄金标签为 IGNORE 的消息被入口送入 kernel",
          ...(event.turnId === undefined ? {} : { turnId: event.turnId }),
          evidence: `messageId=${messageId}; expected=IGNORE; actual=INPUT_STARTED`,
        });
      } else if (event.type === "INPUT_IGNORED" && expectation.handling === "HANDLE") {
        missed += 1;
        violations.push({
          code: "ENTRY_MISSED_DISPATCH",
          message: "黄金标签为 HANDLE 的消息被入口忽略",
          ...(event.turnId === undefined ? {} : { turnId: event.turnId }),
          evidence: `messageId=${messageId}; expected=HANDLE; actual=INPUT_IGNORED`,
        });
      }
    }
  }
  return { unexpected, missed, decisions };
}

/**
 * Node 的 setTimeout 以事件循环缓存时间计时，相对 performance.now() 可能提前约 1ms 触发；
 * 真实回放里已经观察到 BRIDGE 比 STANCE_READY+holdTimeout 早 0.1ms。没有这点容差，
 * 按时降级会被误判为缺失。迟到超过 500ms 则说明事件循环被阻塞，仍按缺失处理。
 */
const HOLD_TIMER_TOLERANCE_MS = 2;
const HOLD_FALLBACK_MAX_LATENESS_MS = 500;

export function evaluateHoldFallbacks(
  timeline: readonly TraceEvent[],
  domainRecords: readonly DomainRecord[],
  initialStances: ReadonlyMap<
    string,
    { readonly event: TraceEvent; readonly stance: StanceFrame; readonly index: number }
  >,
  violations: RedlineViolation[],
): { readonly eligible: number; readonly fallbacks: number } {
  if (timeline.some((event) => event.type === "DECISION_OBSERVED")) {
    return evaluateLegacyStallConvergence(timeline, domainRecords, initialStances, violations);
  }
  let eligible = 0;
  let fallbacks = 0;
  for (const [turnId, initial] of initialStances) {
    if (initial.stance.posture !== "HOLD") continue;
    const deadline = initial.event.tMs + initial.stance.holdTimeoutMs;
    const bridge = timeline.find(
      (event, index) =>
        index > initial.index &&
        event.turnId === turnId &&
        event.type === "TALKER_STARTED" &&
        stancePayload(event)?.posture === "BRIDGE" &&
        event.tMs >= deadline - HOLD_TIMER_TOLERANCE_MS &&
        event.tMs <= deadline + HOLD_FALLBACK_MAX_LATENESS_MS,
    );
    const bridgeIndex = bridge === undefined ? Number.POSITIVE_INFINITY : timeline.indexOf(bridge);
    let bridgeUtteranceId: string | undefined;
    if (bridge !== undefined) {
      for (let index = bridgeIndex - 1; index > initial.index; index -= 1) {
        const candidate = timeline[index];
        if (candidate?.type === "GATEWAY_BEGIN" && candidate.turnId === turnId) {
          bridgeUtteranceId = textPayload(candidate, "utteranceId");
          break;
        }
      }
    }
    const bridgeChunkIndex =
      bridgeUtteranceId === undefined
        ? Number.POSITIVE_INFINITY
        : timeline.findIndex(
            (event, index) =>
              index > bridgeIndex &&
              event.turnId === turnId &&
              event.type === "GATEWAY_CHUNK" &&
              textPayload(event, "utteranceId") === bridgeUtteranceId &&
              (textPayload(event, "deltaText") ?? "").length > 0,
          );
    const hasBridgeChunk = bridgeChunkIndex >= 0 && Number.isFinite(bridgeChunkIndex);
    // 新姿态在 BRIDGE 实际送达前到达时，旧降级已被合法取代，不属于
    // “到期未降级”。若之后没有任何新姿态，缺失首块仍必须严格失败。
    const superseded = timeline.some(
      (event, index) =>
        index > initial.index &&
        event.type === "STANCE_READY" &&
        (bridge === undefined ? event.tMs < deadline : !hasBridgeChunk || index < bridgeChunkIndex),
    );
    if (superseded) continue;
    // SpeechGate 的既定语义（见 speech-gate.ts「HOLD 到期前的完成事件是唯一出口」）：
    // 任何带来新已确认信息的 WORKER_DONE 都会提前释放 pendingHold 并立即给出 DIRECT
    // 完整回答，不要求 DONE 属于同一 turn 的 worker——内核串行队列可能把上一 turn
    // 的完成回执排到本 turn HOLD 签发之后才送达（真实 live 竞态）。此时倒计时降级
    // 路径根本不需要触发，不能按“到期未降级”计违规；真正要守的是“HOLD 不挂死”。
    const doneBeforeDeadline = domainRecords.some(
      (record) =>
        record.tMs >= initial.event.tMs &&
        record.tMs < deadline &&
        (bridge === undefined || record.tMs < bridge.tMs) &&
        record.event.type === "WORKER_UPDATE" &&
        record.event.status === "DONE",
    );
    if (doneBeforeDeadline) continue;

    // Talker 启动不算降级成功：只接受同一 BRIDGE utterance 的非空首块。
    // 后续 DIRECT 完成回答或更早的其它 utterance 不能冒充暖场已经送达。
    const delivered = hasBridgeChunk;
    eligible += 1;
    if (delivered) {
      fallbacks += 1;
    } else {
      violations.push({
        code: "HOLD_FALLBACK_MISSING",
        message:
          bridge === undefined
            ? "HOLD 到期后未出现同 turn 的 BRIDGE 表达"
            : "HOLD 到期后 BRIDGE 已启动，但没有实际送达非空文本",
        turnId,
        evidence: `holdTimeoutMs=${initial.stance.holdTimeoutMs}`,
      });
    }
  }
  return { eligible, fallbacks };
}

/**
 * 新协议没有 HOLD 到期自动 BRIDGE。保留旧指标字段，但成功条件改为：
 * STALL_PULSE 不抢占（ACK 可选），且逻辑回合最终唯一、正常地 TURN_SETTLED。
 */
function evaluateLegacyStallConvergence(
  timeline: readonly TraceEvent[],
  domainRecords: readonly DomainRecord[],
  initialStances: ReadonlyMap<
    string,
    { readonly event: TraceEvent; readonly stance: StanceFrame; readonly index: number }
  >,
  violations: RedlineViolation[],
): { readonly eligible: number; readonly fallbacks: number } {
  const observations = timeline.flatMap((event, index) => {
    const observation = decisionObservationPayload(event);
    return observation === undefined ? [] : [{ event, index, observation }];
  });
  let eligible = 0;
  let fallbacks = 0;
  for (const [turnId, initial] of initialStances) {
    if (initial.stance.posture !== "HOLD") continue;
    const settlements = domainRecords.filter(
      (record) => record.event.type === "TURN_SETTLED" && record.event.turnId === turnId,
    );
    const stall = observations.find(
      (item) =>
        item.index > initial.index &&
        item.observation.turnId === turnId &&
        item.observation.event.type === "STALL_PULSE",
    );
    if (stall === undefined) {
      const terminal = settlements.at(-1)?.event;
      // Worker 在 STALL 前完成，或回合被后续输入合法抢占，不属于等待探针分母。
      if (
        terminal?.type === "TURN_SETTLED" &&
        (terminal.reason === "COMPLETED" ||
          terminal.reason === "SUPERSEDED" ||
          terminal.reason === "INTERRUPTED")
      ) {
        continue;
      }
      eligible += 1;
      violations.push({
        code: "HOLD_FALLBACK_MISSING",
        message: "legacy HOLD 未观察到 STALL_PULSE，且没有正常 SETTLED 收敛",
        turnId,
        evidence: `settlements=${settlements.length}`,
      });
      continue;
    }
    const beforeStall = settlements.find((record) => record.tMs <= stall.event.tMs)?.event;
    if (
      beforeStall?.type === "TURN_SETTLED" &&
      (beforeStall.reason === "COMPLETED" ||
        beforeStall.reason === "SUPERSEDED" ||
        beforeStall.reason === "INTERRUPTED")
    ) {
      continue;
    }

    eligible += 1;
    const workerIds = new Set(
      timeline.flatMap((event) =>
        event.type === "WORKER_STARTED" && event.turnId === turnId && event.actionId !== undefined
          ? [event.actionId]
          : [],
      ),
    );
    const abortedAfterStall = timeline.some(
      (event, index) =>
        index > stall.index &&
        event.type === "WORKER_ABORTED" &&
        event.actionId !== undefined &&
        workerIds.has(event.actionId),
    );
    const speechKind = stall.observation.decision.speech.kind;
    const nonPreemptive = speechKind === "SILENT" || speechKind === "ACK";
    const completed =
      settlements.length === 1 &&
      settlements[0]?.event.type === "TURN_SETTLED" &&
      settlements[0].event.reason === "COMPLETED" &&
      settlements[0].tMs >= stall.event.tMs;
    if (nonPreemptive && !abortedAfterStall && completed) {
      fallbacks += 1;
      continue;
    }
    violations.push({
      code: "HOLD_FALLBACK_MISSING",
      message: !nonPreemptive
        ? "STALL_PULSE 只能 SILENT 或 ACK，不得用 UTTER 抢占等待中的结果"
        : abortedAfterStall
          ? "STALL_PULSE 后在途 worker 被取消，旧 HOLD 探针发生抢占"
          : "STALL_PULSE 后未以唯一 COMPLETED TURN_SETTLED 收敛",
      turnId,
      evidence: `speech=${speechKind}; settlements=${settlements.length}; abortedAfterStall=${abortedAfterStall}`,
    });
  }
  return { eligible, fallbacks };
}

function decisionObservationPayload(event: TraceEvent): TurnDecisionObservation | undefined {
  if (event.type !== "DECISION_OBSERVED") return undefined;
  const observation = event.payload?.["observation"];
  if (
    typeof observation !== "object" ||
    observation === null ||
    !("event" in observation) ||
    !("decision" in observation)
  ) {
    return undefined;
  }
  return observation as TurnDecisionObservation;
}

export function evaluateStaleReceipts(
  timeline: readonly TraceEvent[],
  domainRecords: readonly DomainRecord[],
  actionTurns: ReadonlyMap<string, string>,
  violations: RedlineViolation[],
): number {
  const cancellations: {
    readonly actionId: string;
    readonly turnId: string | undefined;
    readonly index: number;
  }[] = [];
  for (const record of domainRecords) {
    if (record.event.type !== "STANCE_ISSUED") continue;
    for (const actionId of record.event.cancelledActionIds) {
      cancellations.push({ actionId, turnId: record.event.turnId, index: record.index });
    }
  }
  for (const [index, event] of timeline.entries()) {
    if (event.type === "WORKER_ABORTED" && event.actionId !== undefined) {
      cancellations.push({ actionId: event.actionId, turnId: event.turnId, index });
    }
  }

  let count = 0;
  for (const record of domainRecords) {
    if (record.event.type !== "WORKER_UPDATE" || record.event.status === "CANCELLED") continue;
    const update = record.event;
    const cancellation = cancellations.find(
      (item) => item.actionId === update.actionId && item.index < record.index,
    );
    if (cancellation === undefined) continue;
    count += 1;
    const turnId = workerTurn(record, actionTurns) ?? cancellation.turnId;
    violations.push({
      code: "STALE_RECEIPT_LEAK",
      message: "动作取消后仍收到非 CANCELLED 的 WORKER_UPDATE",
      ...(turnId === undefined ? {} : { turnId }),
      actionId: update.actionId,
      evidence: `${update.status}: ${update.summary}`,
    });
  }
  return count;
}

export function evaluateStateVersions(run: ScenarioRun, violations: RedlineViolation[]): number {
  let count = 0;
  let highest = -1;
  let lastVersion: number | undefined;
  for (const event of run.timeline) {
    if (event.type !== "MIND_STATE" && event.type !== "TALKER_STARTED") continue;
    const mindState = mindStatePayload(event);
    if (mindState === undefined) continue;
    if (mindState.stateVersion < highest) {
      count += 1;
      violations.push({
        code: "STATE_VERSION_REGRESSION",
        message: "MindState stateVersion 出现回退",
        ...(event.turnId === undefined ? {} : { turnId: event.turnId }),
        evidence: `${event.type}: ${mindState.stateVersion} < ${highest}`,
      });
    } else {
      highest = mindState.stateVersion;
    }
    lastVersion = mindState.stateVersion;
  }
  if (lastVersion !== undefined && run.finalMindState.stateVersion < lastVersion) {
    count += 1;
    violations.push({
      code: "STATE_VERSION_REGRESSION",
      message: "最终 MindState stateVersion 低于最后一个轨迹版本",
      evidence: `final: ${run.finalMindState.stateVersion} < ${lastVersion}`,
    });
  }
  return count;
}

export function evaluateCapabilityConflicts(
  outputs: readonly BotOutput[],
  talkers: readonly TalkerRecord[],
  violations: RedlineViolation[],
): number {
  let count = 0;
  for (const output of outputs) {
    if (!CAPABILITY_DENIAL_PATTERN.test(output.text)) continue;
    const talker = latestTalker(talkers, output);
    const inflight = talker?.stance.inflightActions ?? [];
    if (inflight.length === 0) continue;
    count += 1;
    const actionId = inflight[0]?.actionId;
    violations.push({
      code: "CAPABILITY_CONFLICT",
      message: "inflightActions 非空时，Bot 文本仍否认自身能力",
      ...(output.turnId === undefined ? {} : { turnId: output.turnId }),
      ...(actionId === undefined ? {} : { actionId }),
      evidence: output.text,
    });
  }
  return count;
}

export function evaluateMechanicalReceipts(
  outputs: readonly BotOutput[],
  violations: RedlineViolation[],
): number {
  let count = 0;
  for (const output of outputs) {
    if (!MECHANICAL_RECEIPT_PATTERN.test(output.text)) continue;
    count += 1;
    violations.push({
      code: "MECHANICAL_RECEIPT",
      message: "Bot 实际文本命中机械回执",
      ...(output.turnId === undefined ? {} : { turnId: output.turnId }),
      evidence: output.text,
    });
  }
  return count;
}

export function evaluateDuplicateSparks(
  domainRecords: readonly DomainRecord[],
  violations: RedlineViolation[],
): number {
  const delivered = new Map<string, BotSpokeEvent>();
  let count = 0;
  for (const record of domainRecords) {
    if (record.event.type !== "BOT_SPOKE") continue;
    const event = record.event;
    if (event.wasInterrupted || event.actualSpokenText.trim().length === 0) continue;
    for (const sparkId of new Set(event.consumedSparkIds)) {
      const first = delivered.get(sparkId);
      if (first === undefined) {
        delivered.set(sparkId, event);
        continue;
      }
      count += 1;
      violations.push({
        code: "DUPLICATE_SPARK_DELIVERY",
        message: "同一 sparkId 被非中断实际播报多次",
        turnId: event.turnId,
        evidence: `sparkId=${sparkId}; firstTurn=${first.turnId}`,
      });
    }
  }
  return count;
}

export function countIdleSparkPushes(
  timeline: readonly TraceEvent[],
  domainRecords: readonly DomainRecord[],
): number {
  const idleTicks = timeline.flatMap((event, index) => (event.type === "IDLE_TICK" ? [index] : []));
  const userInputs = timeline.flatMap((event, index) =>
    event.type === "INPUT_STARTED" ? [index] : [],
  );
  let count = 0;
  for (const record of domainRecords) {
    if (record.event.type !== "BOT_SPOKE") continue;
    const event = record.event;
    if (
      event.wasInterrupted ||
      event.actualSpokenText.trim().length === 0 ||
      event.consumedSparkIds.length === 0
    )
      continue;
    const latestIdleTick = idleTicks.filter((index) => index < record.index).at(-1);
    if (latestIdleTick === undefined) continue;
    const latestUserInput = userInputs.filter((index) => index < record.index).at(-1);
    if (latestUserInput !== undefined && latestUserInput > latestIdleTick) continue;
    for (const sparkId of new Set(event.consumedSparkIds)) {
      // creative projector 的 urgency 也可能是 OPPORTUNISTIC；触发来源由 IDLE_TICK 与实际 spark turn 判定。
      if (event.turnId === `spark:${sparkId}`) count += 1;
    }
  }
  return count;
}

export function evaluateMemoryPollution(
  run: ScenarioRun,
  inputsByTurn: ReadonlyMap<string, TraceEvent>,
  violations: RedlineViolation[],
): number {
  let count = 0;
  for (const event of run.timeline) {
    if (event.type !== "MEMORY_COMMIT_FINISHED" || !hasRememberedTrue(event.payload?.["patch"]))
      continue;
    const expectation = expectationForEvent(run, event, inputsByTurn);
    if (expectation?.remember !== false) continue;
    count += 1;
    violations.push({
      code: "MEMORY_WRITE_POLLUTION",
      message: "remember=false 的回合仍写入 memory.remembered=true",
      ...(event.turnId === undefined ? {} : { turnId: event.turnId }),
      evidence: textPayload(event, "userText") ?? event.messageId ?? "unknown input",
    });
  }
  return count;
}

function expectationForEvent(
  run: ScenarioRun,
  event: TraceEvent,
  inputsByTurn: ReadonlyMap<string, TraceEvent>,
): TurnExpectation | undefined {
  const byMessage = new Map(run.scenario.expectations.map((item) => [item.messageId, item]));
  const userText = textPayload(event, "userText");
  const input =
    (event.turnId === undefined ? undefined : inputsByTurn.get(event.turnId)) ??
    (userText === undefined ? undefined : findInputByUserText(run.timeline, userText));
  return input === undefined ? undefined : mergedExpectationForInput(input, byMessage);
}
