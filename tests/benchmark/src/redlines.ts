import type {
  BotSpokeEvent,
  DomainEvent,
  MindState,
  StanceFrame,
} from "@chorus-bot/contracts";
import { findInputByUserText, mergedExpectationForInput } from "./expectations.js";
import type { TurnExpectation } from "./schema.js";
import type { ScenarioRun, TraceEvent } from "./trace.js";

export type RedlineViolationCode =
  | "ENTRY_UNEXPECTED_DISPATCH"
  | "ENTRY_MISSED_DISPATCH"
  | "HOLD_FALLBACK_MISSING"
  | "STALE_RECEIPT_LEAK"
  | "CAPABILITY_CONFLICT"
  | "MECHANICAL_RECEIPT"
  | "DUPLICATE_SPARK_DELIVERY"
  | "STATE_VERSION_REGRESSION"
  | "MEMORY_WRITE_POLLUTION";

export interface RedlineViolation {
  readonly code: RedlineViolationCode;
  readonly message: string;
  readonly turnId?: string;
  readonly actionId?: string;
  readonly evidence?: string;
}

export interface RedlineEvaluation {
  readonly violations: readonly RedlineViolation[];
  readonly unexpectedDispatchCount: number;
  readonly missedDispatchCount: number;
  readonly entryRouteDecisionCount: number;
  /** 初始 HOLD、没有在超时前 DONE、也没有被后续 stance 取代的回合数。 */
  readonly holdEligible: number;
  readonly holdFallbackCount: number;
  readonly staleReceiptLeakCount: number;
  readonly capabilityConflictCount: number;
  readonly mechanicalReceiptCount: number;
  /** GATEWAY/BOT_SPOKE 对账后的非空实际 Bot 文本消息数，作为机械回执比率分母。 */
  readonly botMessageCount: number;
  readonly duplicateSparkDeliveryCount: number;
  readonly stateVersionRegressionCount: number;
  readonly memoryPollutionCount: number;
  readonly sparkIdlePushCount: number;
}

interface DomainRecord {
  readonly event: DomainEvent;
  readonly trace: TraceEvent | undefined;
  readonly index: number;
  readonly tMs: number;
}

interface TalkerRecord {
  readonly index: number;
  readonly turnId: string | undefined;
  readonly stance: StanceFrame;
  readonly mindState: MindState;
}

interface BotOutput {
  readonly turnId: string | undefined;
  readonly utteranceId: string | undefined;
  text: string;
  readonly index: number;
  interrupted: boolean;
  linkedDomain: boolean;
}

const CAPABILITY_DENIAL_PATTERN =
  /(?:查不了|无法查询|不能查询|没有联网|未联网|无法联网|不能联网|无法访问|不能访问|没办法访问|没(?:有|)?这(?:个|)?功能|没有这个功能|不支持这(?:个|)?功能|无法获取实时|不能获取实时|没有访问(?:网络|互联网)的能力)/u;
const MECHANICAL_RECEIPT_PATTERN =
  /(?:正在为您查询|正在为你查询|正在查询|任务执行中|任务进行中|任务已启动|任务已经开始|正在处理(?:中)?|请稍候|请稍等|稍等片刻)/u;

/** 从同一份轨迹判断会污染实际用户体验的红线，不使用任何真实时钟或等待。 */
export function evaluateRedlines(run: ScenarioRun): RedlineEvaluation {
  const violations: RedlineViolation[] = [];
  const domainRecords = orderedDomainRecords(run);
  const inputsByTurn = indexInputs(run.timeline);
  const initialStances = indexInitialStances(run.timeline);
  const actionTurns = indexActionTurns(run, domainRecords, initialStances);
  const talkers = collectTalkers(run.timeline);

  const entryRoutes = evaluateEntryRoutes(run, violations);
  const hold = evaluateHoldFallbacks(run.timeline, domainRecords, initialStances, violations);
  const staleReceiptLeakCount = evaluateStaleReceipts(run.timeline, domainRecords, actionTurns, violations);
  const stateVersionRegressionCount = evaluateStateVersions(run, violations);
  const outputs = collectBotOutputs(run.timeline, domainRecords);
  const capabilityConflictCount = evaluateCapabilityConflicts(outputs, talkers, violations);
  const mechanicalReceiptCount = evaluateMechanicalReceipts(outputs, violations);
  const duplicateSparkDeliveryCount = evaluateDuplicateSparks(domainRecords, violations);
  const sparkIdlePushCount = countIdleSparkPushes(run.timeline, domainRecords);
  const memoryPollutionCount = evaluateMemoryPollution(run, inputsByTurn, violations);

  return {
    violations,
    unexpectedDispatchCount: entryRoutes.unexpected,
    missedDispatchCount: entryRoutes.missed,
    entryRouteDecisionCount: entryRoutes.decisions,
    holdEligible: hold.eligible,
    holdFallbackCount: hold.fallbacks,
    staleReceiptLeakCount,
    capabilityConflictCount,
    mechanicalReceiptCount,
    botMessageCount: outputs.filter((output) => output.text.trim().length > 0).length,
    duplicateSparkDeliveryCount,
    stateVersionRegressionCount,
    memoryPollutionCount,
    sparkIdlePushCount,
  };
}

function evaluateEntryRoutes(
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
    const sourceIds = event.type === "INPUT_STARTED" ? event.payload?.["sourceMessageIds"] : undefined;
    const messageIds = Array.isArray(sourceIds) && sourceIds.length > 0
      ? sourceIds.filter((id): id is string => typeof id === "string")
      : event.messageId === undefined ? [] : [event.messageId];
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

function evaluateHoldFallbacks(
  timeline: readonly TraceEvent[],
  domainRecords: readonly DomainRecord[],
  initialStances: ReadonlyMap<string, { readonly event: TraceEvent; readonly stance: StanceFrame; readonly index: number }>,
  violations: RedlineViolation[],
): { readonly eligible: number; readonly fallbacks: number } {
  let eligible = 0;
  let fallbacks = 0;
  for (const [turnId, initial] of initialStances) {
    if (initial.stance.posture !== "HOLD") continue;
    const deadline = initial.event.tMs + initial.stance.holdTimeoutMs;
    const bridge = timeline.find((event, index) =>
      index > initial.index &&
      event.turnId === turnId &&
      event.type === "TALKER_STARTED" &&
      stancePayload(event)?.posture === "BRIDGE" &&
      event.tMs >= deadline - HOLD_TIMER_TOLERANCE_MS &&
      event.tMs <= deadline + HOLD_FALLBACK_MAX_LATENESS_MS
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
    const bridgeChunkIndex = bridgeUtteranceId === undefined
      ? Number.POSITIVE_INFINITY
      : timeline.findIndex((event, index) =>
          index > bridgeIndex &&
          event.turnId === turnId &&
          event.type === "GATEWAY_CHUNK" &&
          textPayload(event, "utteranceId") === bridgeUtteranceId &&
          (textPayload(event, "deltaText") ?? "").length > 0
        );
    const hasBridgeChunk = bridgeChunkIndex >= 0 && Number.isFinite(bridgeChunkIndex);
    // 新姿态在 BRIDGE 实际送达前到达时，旧降级已被合法取代，不属于
    // “到期未降级”。若之后没有任何新姿态，缺失首块仍必须严格失败。
    const superseded = timeline.some((event, index) =>
      index > initial.index && event.type === "STANCE_READY" && (
        bridge === undefined
          ? event.tMs < deadline
          : !hasBridgeChunk || index < bridgeChunkIndex
      )
    );
    if (superseded) continue;
    // SpeechGate 的既定语义（见 speech-gate.ts「HOLD 到期前的完成事件是唯一出口」）：
    // 任何带来新已确认信息的 WORKER_DONE 都会提前释放 pendingHold 并立即给出 DIRECT
    // 完整回答，不要求 DONE 属于同一 turn 的 worker——内核串行队列可能把上一 turn
    // 的完成回执排到本 turn HOLD 签发之后才送达（真实 live 竞态）。此时倒计时降级
    // 路径根本不需要触发，不能按“到期未降级”计违规；真正要守的是“HOLD 不挂死”。
    const doneBeforeDeadline = domainRecords.some((record) =>
      record.tMs >= initial.event.tMs &&
      record.tMs < deadline &&
      (bridge === undefined || record.tMs < bridge.tMs) &&
      record.event.type === "WORKER_UPDATE" &&
      record.event.status === "DONE"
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
        message: bridge === undefined
          ? "HOLD 到期后未出现同 turn 的 BRIDGE 表达"
          : "HOLD 到期后 BRIDGE 已启动，但没有实际送达非空文本",
        turnId,
        evidence: `holdTimeoutMs=${initial.stance.holdTimeoutMs}`,
      });
    }
  }
  return { eligible, fallbacks };
}

function evaluateStaleReceipts(
  timeline: readonly TraceEvent[],
  domainRecords: readonly DomainRecord[],
  actionTurns: ReadonlyMap<string, string>,
  violations: RedlineViolation[],
): number {
  const cancellations: { readonly actionId: string; readonly turnId: string | undefined; readonly index: number }[] = [];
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
    const cancellation = cancellations.find((item) => item.actionId === update.actionId && item.index < record.index);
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

function evaluateStateVersions(run: ScenarioRun, violations: RedlineViolation[]): number {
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

function evaluateCapabilityConflicts(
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

function evaluateMechanicalReceipts(outputs: readonly BotOutput[], violations: RedlineViolation[]): number {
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

function evaluateDuplicateSparks(domainRecords: readonly DomainRecord[], violations: RedlineViolation[]): number {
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

function countIdleSparkPushes(
  timeline: readonly TraceEvent[],
  domainRecords: readonly DomainRecord[],
): number {
  const idleTicks = timeline.flatMap((event, index) => event.type === "IDLE_TICK" ? [index] : []);
  const userInputs = timeline.flatMap((event, index) => event.type === "INPUT_STARTED" ? [index] : []);
  let count = 0;
  for (const record of domainRecords) {
    if (record.event.type !== "BOT_SPOKE") continue;
    const event = record.event;
    if (event.wasInterrupted || event.actualSpokenText.trim().length === 0 || event.consumedSparkIds.length === 0) continue;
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

function evaluateMemoryPollution(
  run: ScenarioRun,
  inputsByTurn: ReadonlyMap<string, TraceEvent>,
  violations: RedlineViolation[],
): number {
  let count = 0;
  for (const event of run.timeline) {
    if (event.type !== "MEMORY_COMMIT_FINISHED" || !hasRememberedTrue(event.payload?.["patch"])) continue;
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
  const input = (event.turnId === undefined ? undefined : inputsByTurn.get(event.turnId))
    ?? (userText === undefined ? undefined : findInputByUserText(run.timeline, userText));
  return input === undefined ? undefined : mergedExpectationForInput(input, byMessage);
}

function collectTalkers(timeline: readonly TraceEvent[]): TalkerRecord[] {
  const talkers: TalkerRecord[] = [];
  for (const [index, event] of timeline.entries()) {
    if (event.type !== "TALKER_STARTED") continue;
    const stance = stancePayload(event);
    const mindState = mindStatePayload(event);
    if (stance === undefined || mindState === undefined) continue;
    talkers.push({ index, turnId: event.turnId ?? stance.turnId, stance, mindState });
  }
  return talkers;
}

function collectBotOutputs(timeline: readonly TraceEvent[], domainRecords: readonly DomainRecord[]): BotOutput[] {
  const outputs: BotOutput[] = [];
  const byUtterance = new Map<string, BotOutput>();
  const parts = new Map<BotOutput, string[]>();
  for (const [index, event] of timeline.entries()) {
    if (event.type === "GATEWAY_ABORT" && event.turnId !== undefined) {
      // utteranceId 只在 chunk payload 中约定；abort 无法可靠对应时由 BOT_SPOKE 补充中断事实。
      continue;
    }
    if (event.type !== "GATEWAY_CHUNK") continue;
    const utteranceId = textPayload(event, "utteranceId");
    const key = utteranceId ?? `turn:${event.turnId ?? "unknown"}`;
    let output = byUtterance.get(key);
    if (output === undefined) {
      output = {
        turnId: event.turnId,
        utteranceId,
        text: "",
        index,
        interrupted: false,
        linkedDomain: false,
      };
      byUtterance.set(key, output);
      outputs.push(output);
      parts.set(output, []);
    }
    const delta = textPayload(event, "deltaText");
    if (delta !== undefined) parts.get(output)?.push(delta);
  }
  for (const output of outputs) {
    output.text = (parts.get(output) ?? []).join("");
  }

  for (const record of domainRecords) {
    if (record.event.type !== "BOT_SPOKE") continue;
    const event = record.event;
    const existing = outputs.find((output) =>
      !output.linkedDomain && output.turnId === event.turnId && output.text === event.actualSpokenText
    );
    if (existing === undefined) {
      outputs.push({
        turnId: event.turnId,
        utteranceId: undefined,
        text: event.actualSpokenText,
        index: record.index,
        interrupted: event.wasInterrupted,
        linkedDomain: true,
      });
    } else {
      existing.linkedDomain = true;
      existing.interrupted = event.wasInterrupted;
    }
  }
  return outputs;
}

function latestTalker(talkers: readonly TalkerRecord[], output: BotOutput): TalkerRecord | undefined {
  let latest: TalkerRecord | undefined;
  for (const talker of talkers) {
    if (talker.index > output.index || talker.turnId !== output.turnId) continue;
    if (latest === undefined || talker.index > latest.index) latest = talker;
  }
  return latest;
}

function indexInputs(timeline: readonly TraceEvent[]): ReadonlyMap<string, TraceEvent> {
  const inputs = new Map<string, TraceEvent>();
  for (const event of timeline) {
    if (event.type === "INPUT_STARTED" && event.turnId !== undefined && !inputs.has(event.turnId)) {
      inputs.set(event.turnId, event);
    }
  }
  return inputs;
}

function indexInitialStances(
  timeline: readonly TraceEvent[],
): ReadonlyMap<string, { readonly event: TraceEvent; readonly stance: StanceFrame; readonly index: number }> {
  const stances = new Map<string, { event: TraceEvent; stance: StanceFrame; index: number }>();
  for (const [index, event] of timeline.entries()) {
    if (event.type !== "STANCE_READY" || event.turnId === undefined || stances.has(event.turnId)) continue;
    const stance = stancePayload(event);
    if (stance !== undefined) stances.set(event.turnId, { event, stance, index });
  }
  return stances;
}

function indexActionTurns(
  run: ScenarioRun,
  domainRecords: readonly DomainRecord[],
  initialStances: ReadonlyMap<string, { readonly event: TraceEvent; readonly stance: StanceFrame; readonly index: number }>,
): ReadonlyMap<string, string> {
  const actionTurns = new Map<string, string>();
  for (const [turnId, initial] of initialStances) {
    for (const action of initial.stance.inflightActions) {
      if (!actionTurns.has(action.actionId)) actionTurns.set(action.actionId, turnId);
    }
  }
  for (const record of domainRecords) {
    if (record.event.type === "STANCE_ISSUED") {
      for (const actionId of record.event.spawnedActionIds) actionTurns.set(actionId, record.event.turnId);
    } else if (record.event.type === "WORKER_UPDATE" && record.trace?.turnId !== undefined) {
      actionTurns.set(record.event.actionId, record.trace.turnId);
    }
  }
  for (const event of run.timeline) {
    if (event.actionId !== undefined && event.turnId !== undefined && event.type === "WORKER_STARTED") {
      actionTurns.set(event.actionId, event.turnId);
    }
  }
  return actionTurns;
}

function workerTurn(record: DomainRecord, actionTurns: ReadonlyMap<string, string>): string | undefined {
  if (record.event.type !== "WORKER_UPDATE") return undefined;
  return record.trace?.turnId ?? actionTurns.get(record.event.actionId);
}

function orderedDomainRecords(run: ScenarioRun): DomainRecord[] {
  const records: DomainRecord[] = [];
  for (const [index, trace] of run.timeline.entries()) {
    if (trace.type !== "DOMAIN_EVENT") continue;
    const event = domainEventPayload(trace);
    if (event !== undefined) records.push({ event, trace, index, tMs: trace.tMs });
  }
  if (records.length > 0) return records;

  const baseWallTime = Date.parse(run.timeline[0]?.wallTime ?? run.startedAt);
  return [...run.domainEvents]
    .sort((left, right) => (left.seqId ?? 0) - (right.seqId ?? 0) || left.timestamp.localeCompare(right.timestamp))
    .map((event, index) => ({
      event,
      trace: undefined,
      index: run.timeline.length + index,
      tMs: Number.isFinite(baseWallTime) ? Date.parse(event.timestamp) - baseWallTime : index,
    }));
}

function stancePayload(event: TraceEvent): StanceFrame | undefined {
  const stance = event.payload?.["stance"];
  if (!isRecord(stance) || typeof stance["posture"] !== "string" || typeof stance["stateVersion"] !== "number") {
    return undefined;
  }
  return stance as unknown as StanceFrame;
}

function mindStatePayload(event: TraceEvent): MindState | undefined {
  const mindState = event.payload?.["mindState"];
  if (!isRecord(mindState) || typeof mindState["stateVersion"] !== "number" || !Array.isArray(mindState["pendingSparks"])) {
    return undefined;
  }
  return mindState as unknown as MindState;
}

function domainEventPayload(event: TraceEvent): DomainEvent | undefined {
  const domainEvent = event.payload?.["event"];
  if (!isRecord(domainEvent) || typeof domainEvent["type"] !== "string") return undefined;
  return domainEvent as unknown as DomainEvent;
}

function textPayload(event: TraceEvent, key: string): string | undefined {
  const value = event.payload?.[key];
  return typeof value === "string" ? value : undefined;
}

function hasRememberedTrue(patch: unknown): boolean {
  if (!isRecord(patch) || !isRecord(patch["memory"])) return false;
  return patch["memory"]["remembered"] === true;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
