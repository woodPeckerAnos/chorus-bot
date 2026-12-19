import type { Posture } from "@chorus-bot/contracts";

export const BENCHMARK_SCHEMA_VERSION = 1 as const;

export const BENCHMARK_CATEGORIES = [
  "burst",
  "intent",
  "preempt",
  "memory",
  "idle",
  "noise",
] as const;
export type BenchmarkCategory = (typeof BENCHMARK_CATEGORIES)[number];

export type MessageKind = "text" | "image" | "sticker" | "reply" | "mixed" | "system";
export type SenderRole = "target" | "bot" | "other";
export type MessageAddress = "private" | "bot_mentioned" | "group_unaddressed";
export type ToolExpectation = "REQUIRED" | "FORBIDDEN" | "OPTIONAL";
export type WorkerProfile = "FAST" | "MEDIUM" | "LONG" | "TIMEOUT";

/** 一条匿名化 QQ 原始消息。timestamp 保留原值，deltaMs 与前一条消息相邻计算。 */
export interface BenchmarkMessage {
  readonly id: string;
  readonly timestamp: string;
  readonly deltaMs: number;
  readonly senderId: string;
  readonly senderRole: SenderRole;
  readonly kind: MessageKind;
  readonly text: string;
  readonly address: MessageAddress;
  readonly replyToId?: string;
}

/** 黄金标签。真实日志可先 heuristic 预标注，作为 live 路由基准前仍需人工复核。 */
export interface TurnExpectation {
  readonly messageId: string;
  readonly handling: "HANDLE" | "IGNORE";
  readonly posture?: Posture;
  /**
   * 正交控制信号标签（docs/PREEMPT_SEMANTICS.md）：
   * expectedInterrupt 对应 interruptCurrentSpeech；expectedCancel 对应是否应产生
   * 有效 actionsToCancel。缺省（undefined）表示该回合不评估对应信号，绝不默认放水。
   */
  readonly expectedInterrupt?: boolean;
  readonly expectedCancel?: boolean;
  readonly tool: ToolExpectation;
  readonly capabilityIds?: readonly string[];
  readonly workerProfile?: WorkerProfile;
  readonly expectMemory?: boolean;
  readonly remember?: boolean;
  readonly note?: string;
  /** 人工复核标记；reviewed.jsonl 的覆盖应用后为 true。 */
  readonly reviewed?: boolean;
  readonly reviewer?: string;
}

export interface MemorySeed {
  readonly userText: string;
  readonly actualBotSpokenText: string;
}

export interface BenchmarkScenario {
  readonly schemaVersion: typeof BENCHMARK_SCHEMA_VERSION;
  readonly scenarioId: string;
  readonly category: BenchmarkCategory;
  readonly provenance: "qqbot-dsh" | "synthetic";
  readonly sessionId: string;
  readonly description: string;
  readonly messages: readonly BenchmarkMessage[];
  readonly expectations: readonly TurnExpectation[];
  readonly memorySeed?: readonly MemorySeed[];
  /** 最后一条消息后额外静默时长；用于主动 Spark/冷场场景。 */
  readonly tailIdleMs?: number;
  /** controlled Worker 使用的 manifest；缺省与 default 完全等价。 */
  readonly controlledManifest?: "default" | "hold";
  /** 强制 controlled Worker 的执行延迟，覆盖 planner 给出的 delayMs。 */
  readonly controlledWorkerDelayMs?: number;
  /** 匿名化源定位信息，不包含 QQ 号、群号或容器密钥。 */
  readonly sourceRefs?: readonly string[];
}

export interface GoldenSetStats {
  readonly scenarios: number;
  readonly messages: number;
  readonly byCategory: Readonly<Record<BenchmarkCategory, number>>;
  readonly byProvenance: Readonly<Record<"qqbot-dsh" | "synthetic", number>>;
}

export function parseGoldenJsonl(text: string): readonly BenchmarkScenario[] {
  const scenarios: BenchmarkScenario[] = [];
  const ids = new Set<string>();
  for (const [index, line] of text.split(/\r?\n/u).entries()) {
    if (line.trim().length === 0) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (error) {
      throw new Error(`golden.jsonl 第 ${index + 1} 行不是有效 JSON`, { cause: error });
    }
    const scenario = validateScenario(value, `第 ${index + 1} 行`);
    if (ids.has(scenario.scenarioId)) throw new Error(`重复 scenarioId: ${scenario.scenarioId}`);
    ids.add(scenario.scenarioId);
    scenarios.push(scenario);
  }
  if (scenarios.length === 0) throw new Error("黄金集为空");
  return scenarios;
}

export function validateScenario(value: unknown, location = "scenario"): BenchmarkScenario {
  const record = object(value, location);
  if (record["schemaVersion"] !== BENCHMARK_SCHEMA_VERSION) {
    throw new Error(`${location}: schemaVersion 必须为 ${BENCHMARK_SCHEMA_VERSION}`);
  }
  const scenarioId = string(record["scenarioId"], `${location}.scenarioId`);
  const category = enumValue(record["category"], BENCHMARK_CATEGORIES, `${location}.category`);
  const provenance = enumValue(
    record["provenance"],
    ["qqbot-dsh", "synthetic"] as const,
    `${location}.provenance`,
  );
  const messages = array(record["messages"], `${location}.messages`).map((item, index) =>
    validateMessage(item, `${location}.messages[${index}]`),
  );
  if (messages.length < 2 || messages.length > 30) {
    throw new Error(
      `${location}.messages: 每段需保留 2 至 30 条原始消息（目标用户回合建议 5 至 15）`,
    );
  }
  const messageIds = new Set<string>();
  let previousTimestamp: number | undefined;
  for (const message of messages) {
    if (messageIds.has(message.id)) throw new Error(`${location}: 重复 message id ${message.id}`);
    messageIds.add(message.id);
    const timestamp = Date.parse(message.timestamp);
    if (previousTimestamp !== undefined) {
      const actualDelta = timestamp - previousTimestamp;
      if (actualDelta < 0) throw new Error(`${location}: 消息时间戳必须单调递增`);
      if (message.deltaMs !== actualDelta) {
        throw new Error(
          `${location}.${message.id}: deltaMs=${message.deltaMs}，实际为 ${actualDelta}`,
        );
      }
    } else if (message.deltaMs !== 0) {
      throw new Error(`${location}.${message.id}: 首条消息 deltaMs 必须为 0`);
    }
    previousTimestamp = timestamp;
  }
  const expectations = array(record["expectations"], `${location}.expectations`).map(
    (item, index) => validateExpectation(item, `${location}.expectations[${index}]`),
  );
  const expectationIds = new Set<string>();
  for (const expectation of expectations) {
    if (!messageIds.has(expectation.messageId)) {
      throw new Error(`${location}: 标签指向不存在的 message ${expectation.messageId}`);
    }
    if (expectationIds.has(expectation.messageId)) {
      throw new Error(`${location}: message ${expectation.messageId} 有重复标签`);
    }
    expectationIds.add(expectation.messageId);
  }
  for (const message of messages) {
    if (message.senderRole === "target" && !expectationIds.has(message.id)) {
      throw new Error(`${location}: 目标用户消息 ${message.id} 缺少标签`);
    }
  }
  const memorySeed =
    record["memorySeed"] === undefined
      ? undefined
      : array(record["memorySeed"], `${location}.memorySeed`).map((item, index) => {
          const seed = object(item, `${location}.memorySeed[${index}]`);
          return {
            userText: string(seed["userText"], `${location}.memorySeed[${index}].userText`),
            actualBotSpokenText: string(
              seed["actualBotSpokenText"],
              `${location}.memorySeed[${index}].actualBotSpokenText`,
            ),
          };
        });
  const tailIdleMs = optionalNonNegativeNumber(record["tailIdleMs"], `${location}.tailIdleMs`);
  const controlledManifest =
    record["controlledManifest"] === undefined
      ? undefined
      : enumValue(
          record["controlledManifest"],
          ["default", "hold"] as const,
          `${location}.controlledManifest`,
        );
  const controlledWorkerDelayMs = optionalNonNegativeNumber(
    record["controlledWorkerDelayMs"],
    `${location}.controlledWorkerDelayMs`,
  );
  const sourceRefs =
    record["sourceRefs"] === undefined
      ? undefined
      : array(record["sourceRefs"], `${location}.sourceRefs`).map((item, index) =>
          string(item, `${location}.sourceRefs[${index}]`),
        );
  return {
    schemaVersion: BENCHMARK_SCHEMA_VERSION,
    scenarioId,
    category,
    provenance,
    sessionId: string(record["sessionId"], `${location}.sessionId`),
    description: string(record["description"], `${location}.description`),
    messages,
    expectations,
    ...(memorySeed === undefined ? {} : { memorySeed }),
    ...(tailIdleMs === undefined ? {} : { tailIdleMs }),
    ...(controlledManifest === undefined ? {} : { controlledManifest }),
    ...(controlledWorkerDelayMs === undefined ? {} : { controlledWorkerDelayMs }),
    ...(sourceRefs === undefined ? {} : { sourceRefs }),
  };
}

export function goldenSetStats(scenarios: readonly BenchmarkScenario[]): GoldenSetStats {
  const byCategory = Object.fromEntries(
    BENCHMARK_CATEGORIES.map((category) => [category, 0]),
  ) as Record<BenchmarkCategory, number>;
  const byProvenance = { "qqbot-dsh": 0, synthetic: 0 };
  let messages = 0;
  for (const scenario of scenarios) {
    byCategory[scenario.category] += 1;
    byProvenance[scenario.provenance] += 1;
    messages += scenario.messages.length;
  }
  return { scenarios: scenarios.length, messages, byCategory, byProvenance };
}

function validateMessage(value: unknown, location: string): BenchmarkMessage {
  const record = object(value, location);
  const timestamp = string(record["timestamp"], `${location}.timestamp`);
  if (!Number.isFinite(Date.parse(timestamp)))
    throw new Error(`${location}.timestamp 不是有效时间`);
  const base = {
    id: string(record["id"], `${location}.id`),
    timestamp,
    deltaMs: nonNegativeNumber(record["deltaMs"], `${location}.deltaMs`),
    senderId: string(record["senderId"], `${location}.senderId`),
    senderRole: enumValue(
      record["senderRole"],
      ["target", "bot", "other"] as const,
      `${location}.senderRole`,
    ),
    kind: enumValue(
      record["kind"],
      ["text", "image", "sticker", "reply", "mixed", "system"] as const,
      `${location}.kind`,
    ),
    text:
      typeof record["text"] === "string"
        ? record["text"]
        : (() => {
            throw new Error(`${location}.text 必须是字符串`);
          })(),
    address: enumValue(
      record["address"],
      ["private", "bot_mentioned", "group_unaddressed"] as const,
      `${location}.address`,
    ),
  };
  const replyToId = record["replyToId"];
  return replyToId === undefined
    ? base
    : { ...base, replyToId: string(replyToId, `${location}.replyToId`) };
}

function validateExpectation(value: unknown, location: string): TurnExpectation {
  const record = object(value, location);
  const handling = enumValue(
    record["handling"],
    ["HANDLE", "IGNORE"] as const,
    `${location}.handling`,
  );
  const tool = enumValue(
    record["tool"],
    ["REQUIRED", "FORBIDDEN", "OPTIONAL"] as const,
    `${location}.tool`,
  );
  const postureValue = record["posture"];
  const posture =
    postureValue === undefined
      ? undefined
      : enumValue(postureValue, ["DIRECT", "HOLD", "BRIDGE"] as const, `${location}.posture`);
  if (handling === "HANDLE" && posture === undefined)
    throw new Error(`${location}: HANDLE 必须标注 posture`);
  if (handling === "IGNORE" && posture !== undefined)
    throw new Error(`${location}: IGNORE 不得标注 posture`);
  if (handling === "IGNORE" && tool !== "FORBIDDEN")
    throw new Error(`${location}: IGNORE 的 tool 必须为 FORBIDDEN`);
  const expectedInterrupt = optionalBoolean(
    record["expectedInterrupt"],
    `${location}.expectedInterrupt`,
  );
  const expectedCancel = optionalBoolean(record["expectedCancel"], `${location}.expectedCancel`);
  if (handling === "IGNORE" && (expectedInterrupt !== undefined || expectedCancel !== undefined)) {
    throw new Error(`${location}: IGNORE 不得标注 expectedInterrupt/expectedCancel`);
  }
  const capabilityIds =
    record["capabilityIds"] === undefined
      ? undefined
      : array(record["capabilityIds"], `${location}.capabilityIds`).map((item, index) =>
          string(item, `${location}.capabilityIds[${index}]`),
        );
  const workerProfile =
    record["workerProfile"] === undefined
      ? undefined
      : enumValue(
          record["workerProfile"],
          ["FAST", "MEDIUM", "LONG", "TIMEOUT"] as const,
          `${location}.workerProfile`,
        );
  if (record["reviewed"] !== undefined && typeof record["reviewed"] !== "boolean") {
    throw new Error(`${location}.reviewed 必须是布尔值`);
  }
  return {
    messageId: string(record["messageId"], `${location}.messageId`),
    handling,
    ...(posture === undefined ? {} : { posture }),
    ...(expectedInterrupt === undefined ? {} : { expectedInterrupt }),
    ...(expectedCancel === undefined ? {} : { expectedCancel }),
    tool,
    ...(capabilityIds === undefined ? {} : { capabilityIds }),
    ...(workerProfile === undefined ? {} : { workerProfile }),
    ...(typeof record["expectMemory"] === "boolean"
      ? { expectMemory: record["expectMemory"] }
      : {}),
    ...(typeof record["remember"] === "boolean" ? { remember: record["remember"] } : {}),
    ...(typeof record["note"] === "string" ? { note: record["note"] } : {}),
    ...(typeof record["reviewed"] === "boolean" ? { reviewed: record["reviewed"] } : {}),
    ...(typeof record["reviewer"] === "string" ? { reviewer: record["reviewer"] } : {}),
  };
}

function object(value: unknown, location: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${location} 必须是对象`);
  return value as Record<string, unknown>;
}
function array(value: unknown, location: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${location} 必须是数组`);
  return value;
}
function string(value: unknown, location: string): string {
  if (typeof value !== "string" || value.length === 0)
    throw new Error(`${location} 必须是非空字符串`);
  return value;
}
function nonNegativeNumber(value: unknown, location: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new Error(`${location} 必须是非负有限数`);
  return value;
}
function optionalNonNegativeNumber(value: unknown, location: string): number | undefined {
  return value === undefined ? undefined : nonNegativeNumber(value, location);
}
function optionalBoolean(value: unknown, location: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`${location} 必须是布尔值`);
  return value;
}
function enumValue<const T extends readonly string[]>(
  value: unknown,
  allowed: T,
  location: string,
): T[number] {
  if (typeof value !== "string" || !allowed.includes(value))
    throw new Error(`${location} 必须是 ${allowed.join("/")} 之一`);
  return value as T[number];
}
