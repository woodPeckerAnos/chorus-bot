import { createHash } from "node:crypto";
import {
  BENCHMARK_CATEGORIES,
  BENCHMARK_SCHEMA_VERSION,
  goldenSetStats,
  type BenchmarkCategory,
  type BenchmarkScenario,
} from "../schema.js";
import type { QqConversation, QqConversationTurn, QqSourceData } from "../qq-logs.js";
import { replayDelay } from "../timeline.js";
import type { SliceStats } from "./candidates.js";
import {
  HOLD_PROBE_TAIL_IDLE_MS,
  HOLD_PROBE_WORKER_DELAY_MS,
  type RealCapKey,
} from "./constants.js";
import { isPrivateConversation } from "./signals.js";

export function makeSelectionReport(
  sources: readonly QqSourceData[],
  conversations: readonly QqConversation[],
  scenarios: readonly BenchmarkScenario[],
  byCategory: Record<BenchmarkCategory, Record<"qqbot-dsh" | "synthetic", number>>,
  eligibleCounts: Record<string, number>,
  sliceStats: SliceStats,
  goldenJsonl: string,
  quotas: Readonly<Record<BenchmarkCategory, number>>,
  realCaps: Readonly<Partial<Record<RealCapKey, number>>>,
  intentStrata: Readonly<Record<string, number>>,
): Readonly<Record<string, unknown>> {
  const stats = goldenSetStats(scenarios);
  const realIntervals: number[] = [];
  const allIntervals: number[] = [];
  let wholeSecondUsers = 0;
  let subsecondUsers = 0;
  for (const scenario of scenarios) {
    const targets = scenario.messages.filter((message) => message.senderRole === "target");
    for (let index = 1; index < targets.length; index += 1) {
      const current = targets[index];
      const previous = targets[index - 1];
      if (current === undefined || previous === undefined) continue;
      const gap = Date.parse(current.timestamp) - Date.parse(previous.timestamp);
      allIntervals.push(gap);
      if (scenario.provenance === "qqbot-dsh") realIntervals.push(gap);
    }
    if (scenario.provenance === "qqbot-dsh") {
      for (const message of targets) {
        if (Date.parse(message.timestamp) % 1000 === 0) wholeSecondUsers += 1;
        else subsecondUsers += 1;
      }
    }
  }
  const totals = scenarios.reduce(
    (result, scenario) => ({
      targetMessages:
        result.targetMessages +
        scenario.messages.filter((message) => message.senderRole === "target").length,
      expectations: result.expectations + scenario.expectations.length,
    }),
    { targetMessages: 0, expectations: 0 },
  );
  const rawIntervals = rawTargetUserIntervals(conversations);
  const groupIntervals = rawTargetUserIntervals(
    conversations.filter((conversation) => !isPrivateConversation(conversation.key)),
  );
  const replayByCategory = Object.fromEntries(
    BENCHMARK_CATEGORIES.map((category) => [
      category,
      scenarios
        .filter((scenario) => scenario.category === category)
        .reduce((total, scenario) => total + scenarioReplayMs(scenario), 0),
    ]),
  );
  const replayTotal = Object.values(replayByCategory).reduce((total, value) => total + value, 0);
  const replayMax = Math.max(0, ...scenarios.map(scenarioReplayMs));
  const holdProbes = scenarios.filter((scenario) => scenario.controlledManifest === "hold");
  return {
    selectionVersion: 1,
    benchmarkSchemaVersion: BENCHMARK_SCHEMA_VERSION,
    goldenSha256: createHash("sha256").update(goldenJsonl).digest("hex"),
    targetDistribution: quotas,
    scenarios: stats.scenarios,
    messages: stats.messages,
    targetMessages: totals.targetMessages,
    expectations: totals.expectations,
    byCategory,
    byProvenance: stats.byProvenance,
    holdProbes: {
      count: holdProbes.length,
      controlledWorkerDelayMs: HOLD_PROBE_WORKER_DELAY_MS,
      holdFallbackMs: 1_800,
      tailIdleMs: HOLD_PROBE_TAIL_IDLE_MS,
      countedAsRealSamples: false,
      note: "配额外的确定性 synthetic 探针，不增加真实日志样本或真实间隔统计。",
    },
    sources: sources.map((source) => ({
      name: source.name,
      kind: source.kind,
      snapshotSha256: source.sha256,
      files: source.stats.files,
      bytes: source.stats.bytes,
      lines: source.stats.lines,
      validTurns: source.stats.validTurns,
      badLines: source.stats.badLines,
      emptyLines: source.stats.emptyLines,
      filteredRoles: source.stats.filteredRoles,
    })),
    originalTargetUserIntervalsMs: {
      realP50: percentile(realIntervals, 0.5),
      realP80: percentile(realIntervals, 0.8),
      allP50: percentile(allIntervals, 0.5),
      allP80: percentile(allIntervals, 0.8),
      sampleCountReal: realIntervals.length,
      scope: "selected golden scenarios only; use rawTargetUserIntervalsMs for debounce decisions",
    },
    rawTargetUserIntervalsMs: {
      allConversations: rawIntervals,
      groupConversationsOnly: groupIntervals,
      definition:
        "same conversation, same speaker, adjacent user turns after de-duplication; includes gaps across days",
      conclusion:
        "this source persists only bot-addressed turns, so it cannot validate a 600-1000ms input debounce window",
    },
    estimatedTimelineReplayMs: {
      total: replayTotal,
      maxScenario: replayMax,
      byCategory: replayByCategory,
      definition:
        "sum of replayDelay(deltaMs) plus replayDelay(tailIdleMs); excludes worker waits, quiescence and idle ticks",
    },
    sourceOverlap: {
      identicalTurnsAcrossSources: identicalTurnsAcrossSources(sources),
      definition: "turns sharing conversationKey/role/speaker/ts/text in more than one source",
    },
    realCaps,
    intentStrata: {
      ...intentStrata,
      note: "need = 至少一个目标回合带创作/实时检索线索；falsePositive = 只有领域词没有请求线索",
    },
    timestampPrecision: {
      storedUnit: "milliseconds",
      serializedAs:
        "ISO-8601 with original millisecond value; deltaMs recomputed after stable timestamp/line-order sort",
      oneBotUserSourcePrecision:
        "seconds: raw OneBot time is multiplied by 1000; millisecond serialization does not add precision",
      selectedRealTargetUsersAtWholeSeconds: wholeSecondUsers,
      selectedRealTargetUsersWithSubsecondValues: subsecondUsers,
    },
    candidateSelection: {
      ...sliceStats,
      eligibleByCategory: eligibleCounts,
      overlapPolicy: "no source line is reused across selected real scenarios",
      balancing:
        "per-category per-conversation cap increases only after balanced passes are exhausted",
    },
    labelStatus:
      "heuristic candidates; every expectation note is marked heuristic and requires human review",
    limitations: [
      "Conversation JSONL contains bot-related turns, not complete QQ group history; the passive observation window is not persisted.",
      "Sender pseudonyms derive from conversation plus display speaker because ConversationTurn omits stable user IDs; renamed users may split identities.",
      "OneBot user timestamps have second-level source precision although stored and serialized as milliseconds; assistant delivery timestamps may have real millisecond precision.",
      "Quoted bodies are kept with the author masked because the bot sees them in production; media inside quotes stays a placeholder because the export only carried file metadata.",
      "Speaker and quoted-author nicknames are masked (emoji variants included), but other third-party names mentioned inside message bodies are not detected automatically and need a manual pass.",
      "Synthetic scenarios supplement underrepresented strata and are never counted as qqbot-dsh provenance.",
      "Category quotas are benchmark design targets, not estimates of real-world prevalence; privacy and quality filters further distort prevalence.",
      "Automatic labels, especially interrupt/cancel cues and memory recall, remain candidates and require lead/human review before semantic acceptance.",
    ],
  };
}

function scenarioReplayMs(scenario: BenchmarkScenario): number {
  return (
    scenario.messages.reduce(
      (total, message, index) => (index === 0 ? total : total + replayDelay(message.deltaMs)),
      0,
    ) + replayDelay(scenario.tailIdleMs ?? 0)
  );
}

function turnIdentity(turn: QqConversationTurn): string {
  return [turn.conversationKey, turn.role, turn.speaker, turn.ts, turn.text].join("\u0000");
}

function identicalTurnsAcrossSources(sources: readonly QqSourceData[]): number {
  if (sources.length < 2) return 0;
  const [first, ...rest] = sources;
  if (first === undefined) return 0;
  const seen = new Set(first.turns.map(turnIdentity));
  let overlap = 0;
  for (const source of rest) {
    const identities = new Set(source.turns.map(turnIdentity));
    for (const id of identities) if (seen.has(id)) overlap += 1;
  }
  return overlap;
}

/** 全量原始日志中同发送者相邻用户消息的间隔分布；这是判断输入防抖窗的唯一有效口径。 */
function rawTargetUserIntervals(
  conversations: readonly QqConversation[],
): Readonly<Record<string, unknown>> {
  const gaps: number[] = [];
  let windowsWith2xLe3s = 0;
  let windowsWith2xLe10s = 0;
  for (const conversation of conversations) {
    const seen = new Set<string>();
    const bySpeaker = new Map<string, number[]>();
    for (const turn of conversation.turns) {
      const id = turnIdentity(turn);
      if (seen.has(id)) continue;
      seen.add(id);
      if (turn.role !== "user") continue;
      const stamps = bySpeaker.get(turn.speaker) ?? [];
      stamps.push(turn.ts);
      bySpeaker.set(turn.speaker, stamps);
    }
    for (const stamps of bySpeaker.values()) {
      stamps.sort((left, right) => left - right);
      const speakerGaps = stamps.slice(1).map((ts, index) => ts - (stamps[index] ?? ts));
      gaps.push(...speakerGaps);
      for (let start = 0; start + 4 < stamps.length; start += 1) {
        const window = speakerGaps.slice(start, start + 4);
        if (window.filter((gap) => gap <= 3_000).length >= 2) windowsWith2xLe3s += 1;
        if (window.filter((gap) => gap <= 10_000).length >= 2) windowsWith2xLe10s += 1;
      }
    }
  }
  return {
    sampleCount: gaps.length,
    p50: percentile(gaps, 0.5),
    p80: percentile(gaps, 0.8),
    p95: percentile(gaps, 0.95),
    le3sCount: gaps.filter((gap) => gap <= 3_000).length,
    le10sCount: gaps.filter((gap) => gap <= 10_000).length,
    gt30sCount: gaps.filter((gap) => gap > 30_000).length,
    fiveTurnWindowsWith2xLe3s: windowsWith2xLe3s,
    fiveTurnWindowsWith2xLe10s: windowsWith2xLe10s,
  };
}

export function percentile(values: readonly number[], probability: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const position = (sorted.length - 1) * probability;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const left = sorted[lower];
  const right = sorted[upper];
  if (left === undefined || right === undefined) return null;
  return left + (right - left) * (position - lower);
}
