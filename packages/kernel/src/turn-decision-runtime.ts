import type {
  GateDecision,
  TurnDecisionInput,
  TurnReentryEvent,
  WorkDirective,
} from "@chorus-bot/contracts";
import {
  normalizeRecallQuery,
  queuePendingTurnEvent,
  recallQueryHash,
  type TurnCoordinatorPorts,
  type TurnRuntime,
} from "./turn-coordinator-types.js";

/** 每次重入都重新构造不可变快照；activeWorkers/事实不会随异步等待被原地改写。 */
export function buildTurnDecisionInput(
  turn: TurnRuntime,
  event: TurnReentryEvent,
  signal: AbortSignal,
  now: () => number,
  ports: TurnCoordinatorPorts,
): TurnDecisionInput {
  const atMs = now();
  const allowedWorkKinds: WorkDirective["kind"][] = [];
  const workAllowed = !turn.wallExpired && turn.reentryCount <= turn.limits.maxReentries;
  if (
    workAllowed &&
    ports.memoryRecallAvailable() &&
    !turn.recallExhausted &&
    turn.recallHopCount < turn.limits.maxRecallHops
  ) {
    allowedWorkKinds.push("MEMORY_RECALL");
  }
  if (workAllowed) allowedWorkKinds.push("SPAWN_WORKER");
  return {
    event,
    turnContext: {
      userMessage: turn.userMessage,
      recentHistory: turn.recentHistory,
      spokenInThisTurn: turn.spokenInThisTurn.map((item) => ({ ...item })),
      ...(turn.hasMediaInput ? { hasMediaInput: true } : {}),
      ...(turn.ambientNotes.length > 0 ? { ambientNotes: [...turn.ambientNotes] } : {}),
    },
    mindState: { verifiedFacts: [...turn.facts.values()].map((fact) => ({ ...fact })) },
    meter: {
      elapsedSinceUserMs: Math.max(0, atMs - turn.startedAtMs),
      elapsedSinceLastSpeechMs:
        turn.lastSpeechAtMs === undefined ? null : Math.max(0, atMs - turn.lastSpeechAtMs),
      reentryCount: turn.reentryCount,
      maxReentries: turn.limits.maxReentries,
      recallHopCount: turn.recallHopCount,
      maxRecallHops: turn.limits.maxRecallHops,
      ackCount: turn.ackCount,
      utterCount: turn.utterCount,
      maxUtterances: turn.limits.maxUtterances,
      activeWorkers: [...turn.activeWorkers.values()].map((worker) => ({
        workerId: worker.request.workerId,
        kind: worker.request.kind,
        querySummary: worker.request.querySummary,
        runningForMs: Math.max(0, atMs - worker.startedAtMs),
      })),
      mindVersion: turn.mindVersion,
      lastSpokenMindVersion: turn.lastSpokenMindVersion,
      unspokenFactIds: [...turn.facts.values()]
        .filter((fact) => fact.mindVersion > turn.lastSpokenMindVersion)
        .map((fact) => fact.factId),
      triedRecallQueries: [...turn.triedRecallQueries],
      recallExhausted: turn.recallExhausted,
    },
    constraints: {
      allowedWorkKinds,
      allowedCapabilities: ports.allowedCapabilities(),
    },
    signal,
  };
}

/**
 * 最终确定性权限层：即使 Gate 自身校验失效，也不能越过内核配额与白名单。
 * 同一决策中的多个 MEMORY_RECALL 指令合并为一个 wave，避免多消耗重入/跳数。
 */
export function sanitizeTurnDecision(
  turn: TurnRuntime,
  input: TurnDecisionInput,
  decision: GateDecision,
): GateDecision {
  const work: WorkDirective[] = [];
  const allowedKinds = new Set(input.constraints.allowedWorkKinds);
  const allowedCapabilities = new Set(input.constraints.allowedCapabilities);
  let sawMemory = false;
  const waveQueries: string[] = [];
  const waveHashes = new Set<string>();
  for (const directive of decision.work) {
    if (!allowedKinds.has(directive.kind)) continue;
    if (directive.kind === "SPAWN_WORKER") {
      if (allowedCapabilities.has(directive.capability)) work.push(directive);
      continue;
    }
    sawMemory = true;
    for (const rawQuery of directive.queries) {
      const query = normalizeRecallQuery(rawQuery);
      const hash = recallQueryHash(query);
      if (query.length === 0 || turn.seenQueryHashes.has(hash) || waveHashes.has(hash)) continue;
      waveHashes.add(hash);
      waveQueries.push(query);
    }
  }
  const memoryDirective: WorkDirective | undefined =
    waveQueries.length > 0 ? { kind: "MEMORY_RECALL", queries: waveQueries } : undefined;
  if (sawMemory && memoryDirective === undefined) {
    turn.recallExhausted = true;
    // 重复查询被剥离后必须让 Gate 以 recallExhausted=true 再看一次，而非假死。
    queuePendingTurnEvent(turn, input.event);
  }
  if (memoryDirective !== undefined) work.unshift(memoryDirective);

  let speech = decision.speech;
  if (speech.kind === "ACK" && turn.ackCount >= turn.limits.maxAcks) speech = { kind: "SILENT" };
  if (speech.kind === "UTTER") {
    const known = new Set(turn.facts.keys());
    const requiredFactIds = [...new Set(speech.requiredFactIds)].filter((id) => known.has(id));
    if (turn.utterCount >= turn.limits.maxUtterances) {
      speech = { kind: "SILENT" };
    } else {
      const mode = turn.utterCount === 0 ? "initial" : "delta_update";
      speech =
        mode === "delta_update" && requiredFactIds.length === 0
          ? { kind: "SILENT" }
          : { kind: "UTTER", mode, requiredFactIds };
    }
  }

  // 纯媒体输入防静默吞噬硬不变量：
  // 当用户本轮发送了显式 media 部件（图片/音频/视频）且尚未发出任何正式回复（utterCount === 0），
  // 若此时已无待派发工作、无在途 Worker 且无待处理重入（继续保持 SILENT 将直接导致 utterCount=0 结算），
  // 确定性升级为 UTTER(initial)，确保至少进入 Talker 给出自然确认、解读或引导追问。
  if (
    turn.hasMediaInput &&
    speech.kind === "SILENT" &&
    work.length === 0 &&
    turn.activeWorkers.size === 0 &&
    !turn.pendingReentry &&
    !turn.speechInFlight &&
    !turn.wallExpired &&
    turn.utterCount === 0 &&
    turn.utterCount < turn.limits.maxUtterances
  ) {
    const unspoken = [...turn.facts.values()]
      .filter((fact) => fact.mindVersion > turn.lastSpokenMindVersion)
      .map((fact) => fact.factId);
    speech = {
      kind: "UTTER",
      mode: "initial",
      requiredFactIds: unspoken,
    };
  }
  return { speech, work, rationale: decision.rationale };
}
