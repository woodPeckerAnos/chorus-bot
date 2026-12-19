import type { DomainEvent, MindState, StanceFrame } from "@chorus-bot/contracts";
import type { ScenarioRun, TraceEvent } from "../trace.js";

export interface DomainRecord {
  readonly event: DomainEvent;
  readonly trace: TraceEvent | undefined;
  readonly index: number;
  readonly tMs: number;
}

export interface TalkerRecord {
  readonly index: number;
  readonly turnId: string | undefined;
  readonly stance: StanceFrame;
  readonly mindState: MindState;
}

export interface BotOutput {
  readonly turnId: string | undefined;
  readonly utteranceId: string | undefined;
  text: string;
  readonly index: number;
  interrupted: boolean;
  linkedDomain: boolean;
}

export function collectTalkers(timeline: readonly TraceEvent[]): TalkerRecord[] {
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

export function collectBotOutputs(
  timeline: readonly TraceEvent[],
  domainRecords: readonly DomainRecord[],
): BotOutput[] {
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
    const existing = outputs.find(
      (output) =>
        !output.linkedDomain &&
        output.turnId === event.turnId &&
        output.text === event.actualSpokenText,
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

export function latestTalker(
  talkers: readonly TalkerRecord[],
  output: BotOutput,
): TalkerRecord | undefined {
  let latest: TalkerRecord | undefined;
  for (const talker of talkers) {
    if (talker.index > output.index || talker.turnId !== output.turnId) continue;
    if (latest === undefined || talker.index > latest.index) latest = talker;
  }
  return latest;
}

export function indexInputs(timeline: readonly TraceEvent[]): ReadonlyMap<string, TraceEvent> {
  const inputs = new Map<string, TraceEvent>();
  for (const event of timeline) {
    if (event.type === "INPUT_STARTED" && event.turnId !== undefined && !inputs.has(event.turnId)) {
      inputs.set(event.turnId, event);
    }
  }
  return inputs;
}

export function indexInitialStances(
  timeline: readonly TraceEvent[],
): ReadonlyMap<
  string,
  { readonly event: TraceEvent; readonly stance: StanceFrame; readonly index: number }
> {
  const stances = new Map<string, { event: TraceEvent; stance: StanceFrame; index: number }>();
  for (const [index, event] of timeline.entries()) {
    if (event.type !== "STANCE_READY" || event.turnId === undefined || stances.has(event.turnId))
      continue;
    const stance = stancePayload(event);
    if (stance !== undefined) stances.set(event.turnId, { event, stance, index });
  }
  return stances;
}

export function indexActionTurns(
  run: ScenarioRun,
  domainRecords: readonly DomainRecord[],
  initialStances: ReadonlyMap<
    string,
    { readonly event: TraceEvent; readonly stance: StanceFrame; readonly index: number }
  >,
): ReadonlyMap<string, string> {
  const actionTurns = new Map<string, string>();
  for (const [turnId, initial] of initialStances) {
    for (const action of initial.stance.inflightActions) {
      if (!actionTurns.has(action.actionId)) actionTurns.set(action.actionId, turnId);
    }
  }
  for (const record of domainRecords) {
    if (record.event.type === "STANCE_ISSUED") {
      for (const actionId of record.event.spawnedActionIds)
        actionTurns.set(actionId, record.event.turnId);
    } else if (record.event.type === "WORKER_UPDATE" && record.trace?.turnId !== undefined) {
      actionTurns.set(record.event.actionId, record.trace.turnId);
    }
  }
  for (const event of run.timeline) {
    if (
      event.actionId !== undefined &&
      event.turnId !== undefined &&
      event.type === "WORKER_STARTED"
    ) {
      actionTurns.set(event.actionId, event.turnId);
    }
  }
  return actionTurns;
}

export function workerTurn(
  record: DomainRecord,
  actionTurns: ReadonlyMap<string, string>,
): string | undefined {
  if (record.event.type !== "WORKER_UPDATE") return undefined;
  return record.trace?.turnId ?? actionTurns.get(record.event.actionId);
}

export function orderedDomainRecords(run: ScenarioRun): DomainRecord[] {
  const records: DomainRecord[] = [];
  for (const [index, trace] of run.timeline.entries()) {
    if (trace.type !== "DOMAIN_EVENT") continue;
    const event = domainEventPayload(trace);
    if (event !== undefined) records.push({ event, trace, index, tMs: trace.tMs });
  }
  if (records.length > 0) return records;

  const baseWallTime = Date.parse(run.timeline[0]?.wallTime ?? run.startedAt);
  return [...run.domainEvents]
    .sort(
      (left, right) =>
        (left.seqId ?? 0) - (right.seqId ?? 0) || left.timestamp.localeCompare(right.timestamp),
    )
    .map((event, index) => ({
      event,
      trace: undefined,
      index: run.timeline.length + index,
      tMs: Number.isFinite(baseWallTime) ? Date.parse(event.timestamp) - baseWallTime : index,
    }));
}

export function stancePayload(event: TraceEvent): StanceFrame | undefined {
  const stance = event.payload?.["stance"];
  if (
    !isRecord(stance) ||
    typeof stance["posture"] !== "string" ||
    typeof stance["stateVersion"] !== "number"
  ) {
    return undefined;
  }
  return stance as unknown as StanceFrame;
}

export function mindStatePayload(event: TraceEvent): MindState | undefined {
  const mindState = event.payload?.["mindState"];
  if (
    !isRecord(mindState) ||
    typeof mindState["stateVersion"] !== "number" ||
    !Array.isArray(mindState["pendingSparks"])
  ) {
    return undefined;
  }
  return mindState as unknown as MindState;
}

export function domainEventPayload(event: TraceEvent): DomainEvent | undefined {
  const domainEvent = event.payload?.["event"];
  if (!isRecord(domainEvent) || typeof domainEvent["type"] !== "string") return undefined;
  return domainEvent as unknown as DomainEvent;
}

export function textPayload(event: TraceEvent, key: string): string | undefined {
  const value = event.payload?.[key];
  return typeof value === "string" ? value : undefined;
}

export function hasRememberedTrue(patch: unknown): boolean {
  if (!isRecord(patch) || !isRecord(patch["memory"])) return false;
  return patch["memory"]["remembered"] === true;
}

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
