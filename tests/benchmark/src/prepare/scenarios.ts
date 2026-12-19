import {
  BENCHMARK_SCHEMA_VERSION,
  type BenchmarkCategory,
  type BenchmarkScenario,
  type BenchmarkMessage,
  type TurnExpectation,
  type WorkerProfile,
} from "../schema.js";
import type { QqAnonymizer } from "./anonymize.js";
import { isTarget, type CandidateTurn, type SliceCandidate } from "./candidates.js";
import {
  HEURISTIC_NOTE,
  HOLD_PROBE_COUNT,
  HOLD_PROBE_TAIL_IDLE_MS,
  HOLD_PROBE_WORKER_DELAY_MS,
} from "./constants.js";
import {
  burstFragment,
  creativeIntent,
  preemptIntent,
  realtimeIntent,
  realtimeWorkerProfile,
} from "./signals.js";

/**
 * 可复现的 HOLD 超时切片：四个未 @ 的背景消息不会产生 Turn，最后一个单一快查
 * 使用 HOLD manifest 与 2500ms Worker，保证 1800ms BRIDGE 先于 DONE 发生。
 */
export function buildHoldProbeScenarios(): readonly BenchmarkScenario[] {
  const queries = [
    "请查一下今天杭州的天气，只告诉我是否会下雨。",
    "请查一下今日上海的黄金价格，只告诉我最新报价。",
    "请查一下今天南京的天气，只告诉我最高温度。",
    "请查一下今日苏州的天气，只告诉我是否需要带伞。",
  ] as const;
  return queries.map((query, probeIndex) => {
    const suffix = String(probeIndex + 1).padStart(2, "0");
    const base = Date.UTC(2026, 2, 1, 8, probeIndex, 0);
    const messages: BenchmarkMessage[] = Array.from(
      { length: HOLD_PROBE_COUNT + 1 },
      (_, messageIndex) => {
        const finalQuery = messageIndex === HOLD_PROBE_COUNT;
        const timestampMs = base + messageIndex * 150;
        return {
          id: `m_hold_probe_${suffix}_${messageIndex + 1}`,
          timestamp: new Date(timestampMs).toISOString(),
          deltaMs: messageIndex === 0 ? 0 : 150,
          senderId: `u_hold_probe_${suffix}`,
          senderRole: "target",
          kind: "text",
          text: finalQuery ? query : `未 @ 机器人的群聊背景 ${probeIndex + 1}.${messageIndex + 1}`,
          address: finalQuery ? "bot_mentioned" : "group_unaddressed",
        };
      },
    );
    const expectations: TurnExpectation[] = messages.map((message, messageIndex) =>
      messageIndex === HOLD_PROBE_COUNT
        ? {
            messageId: message.id,
            handling: "HANDLE",
            posture: "HOLD",
            tool: "REQUIRED",
            capabilityIds: ["realtime_search"],
            workerProfile: "MEDIUM",
            remember: false,
            note: "heuristic: deterministic synthetic HOLD timeout probe; single realtime lookup",
          }
        : {
            messageId: message.id,
            handling: "IGNORE",
            tool: "FORBIDDEN",
            remember: false,
            note: "heuristic: deterministic synthetic HOLD timeout probe; unaddressed prelude",
          },
    );
    return {
      schemaVersion: BENCHMARK_SCHEMA_VERSION,
      scenarioId: `synthetic-hold-timeout-${suffix}`,
      category: "intent",
      provenance: "synthetic",
      sessionId: `s_hold_probe_${suffix}`,
      description:
        "固定 HOLD 超时探针：未 @ 背景后只有一个快查，1800ms BRIDGE 应先于 2500ms Worker DONE。",
      messages,
      expectations,
      tailIdleMs: HOLD_PROBE_TAIL_IDLE_MS,
      controlledManifest: "hold",
      controlledWorkerDelayMs: HOLD_PROBE_WORKER_DELAY_MS,
    };
  });
}

export function buildRealScenario(
  candidate: SliceCandidate,
  category: BenchmarkCategory,
  index: number,
  anonymizer: QqAnonymizer,
): BenchmarkScenario {
  const messages: BenchmarkMessage[] = [];
  let previousTs = 0;
  const messageTurns = new Map<string, CandidateTurn>();
  for (const turn of candidate.turns) {
    const target = isTarget(turn, candidate.targetSpeaker);
    const senderRole = target ? "target" : turn.raw.role === "assistant" ? "bot" : "other";
    const id = anonymizer.message(turn.raw);
    const timestamp = new Date(turn.raw.ts).toISOString();
    messages.push({
      id,
      timestamp,
      deltaMs: messages.length === 0 ? 0 : turn.raw.ts - previousTs,
      senderId: anonymizer.sender(candidate.conversationKey, turn.raw.speaker),
      senderRole,
      kind: turn.kind,
      text: turn.text,
      address: candidate.privateConversation
        ? "private"
        : turn.raw.role === "assistant"
          ? "group_unaddressed"
          : "bot_mentioned",
    });
    previousTs = turn.raw.ts;
    messageTurns.set(id, turn);
  }
  const targetTurns = candidate.turns.filter((turn) => isTarget(turn, candidate.targetSpeaker));
  const expectations = messages
    .filter((message) => message.senderRole === "target")
    .map((message, targetIndex) => {
      const turn = messageTurns.get(message.id);
      if (turn === undefined) throw new Error("内部标签映射缺失");
      const next = targetTurns[targetIndex + 1];
      const burstHold =
        category === "burst" && next !== undefined && next.raw.ts - turn.raw.ts <= 3_000;
      return heuristicExpectation(
        message,
        turn,
        category,
        candidate.validRecallOrders.has(turn.raw.source.order),
        burstHold,
      );
    });
  return {
    schemaVersion: BENCHMARK_SCHEMA_VERSION,
    scenarioId: `qq-${category}-${String(index).padStart(2, "0")}`,
    category,
    provenance: "qqbot-dsh",
    sessionId: anonymizer.conversation(candidate.conversationKey),
    description: `真实 QQ ${category} 分层候选；${candidate.targetCount} 个目标用户消息，标签待人工复核。`,
    messages,
    expectations,
    ...(category === "idle" && candidate.tailIdleMs !== undefined
      ? { tailIdleMs: candidate.tailIdleMs }
      : {}),
    sourceRefs: [...new Set(candidate.turns.map((turn) => anonymizer.sourceRef(turn.raw)))],
  };
}

function heuristicExpectation(
  message: BenchmarkMessage,
  turn: CandidateTurn,
  category: BenchmarkCategory,
  validMemoryRecall: boolean,
  burstHold = false,
): TurnExpectation {
  const note = `${HEURISTIC_NOTE}; source category=${category}`;
  const protocolIgnore =
    turn.standaloneNonText ||
    message.address === "group_unaddressed" ||
    message.text.trim().length === 0 ||
    message.kind === "image" ||
    message.kind === "sticker" ||
    message.kind === "system";
  if (protocolIgnore) {
    return {
      messageId: message.id,
      handling: "IGNORE",
      tool: "FORBIDDEN",
      remember: false,
      note: `${note}; protocol-level standalone non-text/unaddressed ignore`,
    };
  }
  const creative = creativeIntent(turn.actionText);
  const realtime = !creative && realtimeIntent(turn.actionText);
  const required = creative || realtime;
  const preempt = preemptIntent(turn.actionText);
  // 方案 A：打断信号与姿态正交。叫停/换话题线索只抬高 interrupt 标记，
  // posture 由是否真有新任务决定（静态候选无法知道回放时的活跃任务集）。
  const posture = preempt
    ? "DIRECT"
    : burstHold
      ? "HOLD"
      : required
        ? "BRIDGE"
        : category === "burst" && burstFragment(turn.actionText)
          ? "HOLD"
          : "DIRECT";
  const workerProfile: WorkerProfile = creative
    ? "LONG"
    : realtime
      ? realtimeWorkerProfile(turn.actionText)
      : "FAST";
  return {
    messageId: message.id,
    handling: "HANDLE",
    posture,
    ...(preempt ? { expectedInterrupt: true } : {}),
    tool: required ? "REQUIRED" : "FORBIDDEN",
    capabilityIds: creative ? ["creative_image_gen"] : realtime ? ["realtime_search"] : [],
    workerProfile,
    ...(category === "memory" && validMemoryRecall ? { expectMemory: true } : {}),
    remember: category === "noise" || turn.lowSignal ? false : true,
    note: `${note}; ${preempt ? "interrupt cue" : creative ? "creative image cue" : realtime ? "realtime search cue" : "direct/no-required-tool"}`,
  };
}
