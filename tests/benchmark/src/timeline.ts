import type { Posture } from "@chorus-bot/contracts";
import type {
  BenchmarkMessage,
  BenchmarkScenario,
  TurnExpectation,
  WorkerProfile,
} from "./schema.js";

export interface ReplayItem {
  readonly kind: "HANDLE" | "IGNORE" | "CONTEXT";
  readonly offsetMs: number;
  readonly messages: readonly BenchmarkMessage[];
  readonly expectation?: TurnExpectation;
}

export const LONG_GAP_THRESHOLD_MS = 30_000;
export const COMPRESSED_GAP_MS = 20_000;

export function replayDelay(
  rawDeltaMs: number,
  longGapThresholdMs = LONG_GAP_THRESHOLD_MS,
  compressedGapMs = COMPRESSED_GAP_MS,
): number {
  if (rawDeltaMs < 0) throw new RangeError("rawDeltaMs 不能为负数");
  return rawDeltaMs > longGapThresholdMs ? compressedGapMs : rawDeltaMs;
}

/**
 * 默认一消息一 Turn。开启聚合时，仅合并相邻、同发送者、间隔不超窗口的 HANDLE
 * 消息；最后一个分片到达后再等待一个完整防抖窗，IGNORE/上下文消息会切断分组。
 */
export function buildReplayItems(
  scenario: BenchmarkScenario,
  coalesceMs: number,
): readonly ReplayItem[] {
  if (!Number.isFinite(coalesceMs) || coalesceMs < 0)
    throw new RangeError("coalesceMs 必须是非负有限数");
  const expectations = new Map(scenario.expectations.map((item) => [item.messageId, item]));
  const firstTimestamp = Date.parse(scenario.messages[0]?.timestamp ?? "");
  if (!Number.isFinite(firstTimestamp))
    throw new Error(`场景 ${scenario.scenarioId} 没有有效首条消息`);
  const original: ReplayItem[] = scenario.messages.map((message) => {
    const offsetMs = Date.parse(message.timestamp) - firstTimestamp;
    if (message.senderRole !== "target") return { kind: "CONTEXT", offsetMs, messages: [message] };
    const expectation = expectations.get(message.id);
    if (expectation === undefined) throw new Error(`消息 ${message.id} 缺少标签`);
    return {
      kind: shouldDispatchToKernel(message) ? "HANDLE" : "IGNORE",
      offsetMs,
      messages: [message],
      expectation,
    };
  });
  if (coalesceMs === 0) return original;

  const grouped: ReplayItem[] = [];
  for (const item of original) {
    const previous = grouped.at(-1);
    if (previous !== undefined && canCoalesce(previous, item, coalesceMs)) {
      const messages = [...previous.messages, ...item.messages];
      const merged = mergeTurnExpectations(
        [previous.expectation, item.expectation].filter(isExpectation),
      );
      grouped[grouped.length - 1] = {
        kind: "HANDLE",
        offsetMs: item.offsetMs + coalesceMs,
        messages,
        expectation: merged,
      };
    } else {
      grouped.push(
        item.kind === "HANDLE" ? { ...item, offsetMs: item.offsetMs + coalesceMs } : item,
      );
    }
  }
  return grouped
    .map((item, index) => ({ item, index }))
    .sort((left, right) => left.item.offsetMs - right.item.offsetMs || left.index - right.index)
    .map(({ item }) => item);
}

export function logicalTurnText(messages: readonly BenchmarkMessage[]): string {
  return messages
    .map((message) => message.text.trim())
    .filter((text) => text.length > 0)
    .join("\n");
}

const POSTURE_PRIORITY: Readonly<Record<Posture, number>> = { DIRECT: 1, HOLD: 2, BRIDGE: 3 };
const PROFILE_PRIORITY: Readonly<Record<WorkerProfile, number>> = {
  FAST: 1,
  MEDIUM: 2,
  LONG: 3,
  TIMEOUT: 4,
};

/**
 * 聚合后的逻辑 Turn 只有一个姿态/工具期望。规则固定如下，单分片时是恒等映射：
 * - posture 取最高优先级 BRIDGE > HOLD > DIRECT（长任务优先）；
 * - interrupt/cancel 是打断与取消的正交信号：任一分片为 true 即 true；
 * - tool 只要任一分片 REQUIRED 即 REQUIRED，能力取并集，延迟档取最慢；
 * - expectMemory 任一为 true 即 true；remember 只要任一分片有长期价值即 true。
 */
export function mergeTurnExpectations(expectations: readonly TurnExpectation[]): TurnExpectation {
  const first = expectations[0];
  if (first === undefined) throw new Error("至少需要一个标签才能合并");
  if (expectations.length === 1) return first;
  const postures = expectations
    .map((item) => item.posture)
    .filter(isPosture)
    .sort((left, right) => POSTURE_PRIORITY[right] - POSTURE_PRIORITY[left]);
  const required = expectations.filter((item) => item.tool === "REQUIRED");
  const tool =
    required.length > 0
      ? "REQUIRED"
      : expectations.some((item) => item.tool === "OPTIONAL")
        ? "OPTIONAL"
        : "FORBIDDEN";
  const capabilityIds = [...new Set(required.flatMap((item) => item.capabilityIds ?? []))];
  const profileSource = required.length > 0 ? required : expectations;
  const profiles = profileSource
    .map((item) => item.workerProfile)
    .filter(isProfile)
    .sort((left, right) => PROFILE_PRIORITY[right] - PROFILE_PRIORITY[left]);
  const notes = [...new Set(expectations.map((item) => item.note).filter(isString))];
  return {
    messageId: first.messageId,
    handling: "HANDLE",
    ...(postures[0] === undefined ? {} : { posture: postures[0] }),
    // 正交信号在聚合时只做“任一为真”的并集；单分片恒等。
    ...(expectations.some((item) => item.expectedInterrupt !== undefined)
      ? { expectedInterrupt: expectations.some((item) => item.expectedInterrupt === true) }
      : {}),
    ...(expectations.some((item) => item.expectedCancel !== undefined)
      ? { expectedCancel: expectations.some((item) => item.expectedCancel === true) }
      : {}),
    tool,
    capabilityIds,
    ...(profiles[0] === undefined ? {} : { workerProfile: profiles[0] }),
    ...(expectations.some((item) => item.expectMemory === true) ? { expectMemory: true } : {}),
    remember: expectations.some((item) => item.remember !== false),
    note: `coalesced(${expectations.length}): ${notes.join(" | ")}`,
  };
}

function isExpectation(value: TurnExpectation | undefined): value is TurnExpectation {
  return value !== undefined;
}
function isPosture(value: Posture | undefined): value is Posture {
  return value !== undefined;
}
function isProfile(value: WorkerProfile | undefined): value is WorkerProfile {
  return value !== undefined;
}
function isString(value: string | undefined): value is string {
  return value !== undefined;
}

/**
 * Benchmark Gateway 的协议清洗不能读取黄金标签，否则是在用答案决定系统行为。
 * 只有引用、没有新文本的消息不派发：被引用/被转发的正文占第一行，不是用户自己的话。
 */
export function shouldDispatchToKernel(message: BenchmarkMessage): boolean {
  if (message.address === "group_unaddressed") return false;
  if (message.kind === "image" || message.kind === "sticker" || message.kind === "system")
    return false;
  const lines = message.text.split(/\r?\n/u);
  const ownText = /^\[(?:引用|转发消息)\]/u.test(lines[0]?.trim() ?? "")
    ? lines.slice(1).join("\n")
    : message.text;
  const actionableText = ownText
    .replace(/\[(?:引用|图片|表情|文件|视频|附件|语音|聊天记录|转发消息|卡片消息)\]/gu, "")
    .replace(/<\/?(?:转发内容|文件)>/gu, "")
    .trim();
  return actionableText.length > 0;
}

function canCoalesce(
  previous: ReplayItem | undefined,
  next: ReplayItem,
  coalesceMs: number,
): boolean {
  if (previous?.kind !== "HANDLE" || next.kind !== "HANDLE") return false;
  const previousMessage = previous.messages.at(-1);
  const nextMessage = next.messages[0];
  if (previousMessage === undefined || nextMessage === undefined) return false;
  const gapMs = Date.parse(nextMessage.timestamp) - Date.parse(previousMessage.timestamp);
  return previousMessage.senderId === nextMessage.senderId && gapMs >= 0 && gapMs <= coalesceMs;
}
