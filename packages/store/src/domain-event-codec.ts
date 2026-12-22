import { InputEnvelopeSchema, type DomainEvent } from "@chorus-bot/contracts";

function invalid(reason: string): never {
  throw new TypeError(`Invalid domain event: ${reason}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(record: Record<string, unknown>, key: string): void {
  if (typeof record[key] !== "string") {
    invalid(`${key} must be a string`);
  }
}

function requireBoolean(record: Record<string, unknown>, key: string): void {
  if (typeof record[key] !== "boolean") {
    invalid(`${key} must be a boolean`);
  }
}

function requireStringArray(record: Record<string, unknown>, key: string): void {
  const value = record[key];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    invalid(`${key} must be a string array`);
  }
}

function requireNonnegativeNumber(record: Record<string, unknown>, key: string): void {
  if (typeof record[key] !== "number" || !Number.isFinite(record[key]) || record[key] < 0) {
    invalid(`${key} must be a non-negative finite number`);
  }
}

function requireOneOf(
  record: Record<string, unknown>,
  key: string,
  allowed: readonly string[],
): void {
  if (typeof record[key] !== "string" || !allowed.includes(record[key])) {
    invalid(`${key} has an unsupported value`);
  }
}

function validateBaseEvent(event: Record<string, unknown>): void {
  requireString(event, "eventId");
  requireString(event, "sessionId");
  requireString(event, "timestamp");

  if (
    event.seqId !== undefined &&
    (typeof event.seqId !== "number" || !Number.isSafeInteger(event.seqId) || event.seqId < 1)
  ) {
    invalid("seqId must be a positive safe integer when present");
  }
}

/**
 * 校验未知数据并深拷贝为 DomainEvent。
 * contracts 的事件是纯 interface，因此持久化边界必须自行做运行时校验。
 */
export function parseDomainEvent(value: unknown): DomainEvent {
  if (!isRecord(value)) {
    invalid("event must be an object");
  }
  validateBaseEvent(value);

  switch (value.type) {
    case "USER_SPOKE":
      requireString(value, "turnId");
      requireString(value, "text");
      requireOneOf(value, "modality", ["text", "voice"]);
      if (value.visibility !== undefined) {
        requireOneOf(value, "visibility", ["normal", "quarantined"]);
      }
      if (value.quarantineReason !== undefined) {
        requireString(value, "quarantineReason");
      }
      if (value.inputEnvelope !== undefined) {
        const parsed = InputEnvelopeSchema.safeParse(value.inputEnvelope);
        if (!parsed.success) {
          invalid(`inputEnvelope is invalid: ${parsed.error.message}`);
        }
      }
      break;
    case "BOT_SPOKE":
      requireString(value, "turnId");
      // 可选：历史已落盘事件可能没有 utteranceId；存在时必须为字符串，用于单气泡级隔离回放。
      if (value.utteranceId !== undefined) {
        requireString(value, "utteranceId");
      }
      requireString(value, "actualSpokenText");
      requireBoolean(value, "wasInterrupted");
      requireStringArray(value, "consumedSparkIds");
      // 可选：历史已落盘事件没有该字段，出现时必须是字符串数组。
      if (value.artifactUrls !== undefined) {
        requireStringArray(value, "artifactUrls");
      }
      if (value.speechKind !== undefined) {
        requireOneOf(value, "speechKind", ["ack", "utter"]);
      }
      if (value.mindVersion !== undefined) {
        requireNonnegativeNumber(value, "mindVersion");
      }
      if (value.visibility !== undefined) {
        requireOneOf(value, "visibility", ["normal", "quarantined"]);
      }
      if (value.quarantineReason !== undefined) {
        requireString(value, "quarantineReason");
      }
      break;
    case "STANCE_ISSUED":
      requireString(value, "turnId");
      requireOneOf(value, "posture", ["DIRECT", "HOLD", "BRIDGE"]);
      requireBoolean(value, "interruptCurrentSpeech");
      requireStringArray(value, "spawnedActionIds");
      requireStringArray(value, "cancelledActionIds");
      break;
    case "WORKER_UPDATE":
      requireString(value, "actionId");
      requireString(value, "capId");
      requireOneOf(value, "status", ["STEP_CLUE", "DONE", "FAILED", "CANCELLED"]);
      requireString(value, "summary");
      if (value.errorCode !== undefined) {
        requireString(value, "errorCode");
      }
      break;
    case "PROACTIVE_TRIGGER":
      requireString(value, "source");
      if (!isRecord(value.payload)) {
        invalid("payload must be an object");
      }
      break;
    case "PRESENCE_UPDATED":
      requireString(value, "turnId");
      requireOneOf(value, "state", ["recalling", "working", "idle"]);
      break;
    case "TURN_SETTLED":
      requireString(value, "turnId");
      requireOneOf(value, "reason", [
        "COMPLETED",
        "SUPERSEDED",
        "INTERRUPTED",
        "SHUTDOWN",
        "QUOTA_EXHAUSTED",
        "WALL_TIMEOUT",
      ]);
      requireNonnegativeNumber(value, "mindVersion");
      requireNonnegativeNumber(value, "lastSpokenMindVersion");
      requireNonnegativeNumber(value, "reentryCount");
      requireNonnegativeNumber(value, "recallHopCount");
      requireNonnegativeNumber(value, "utterCount");
      break;
    case "FAILURE_NOTICE":
      requireString(value, "turnId");
      requireOneOf(value, "code", [
        "INPUT_BLOCKED",
        "OUTPUT_BLOCKED",
        "UPSTREAM_TRANSIENT",
        "TOOL_OR_SCHEMA_FAIL",
      ]);
      requireBoolean(value, "retryable");
      requireString(value, "userHint");
      if (value.quarantinedNodeIds !== undefined) {
        requireStringArray(value, "quarantinedNodeIds");
      }
      break;
    default:
      invalid("type has an unsupported value");
  }

  return structuredClone(value) as unknown as DomainEvent;
}

/** 校验后序列化；BigInt、循环引用等非法 JSON 数据会在此被拒绝。 */
export function serializeDomainEvent(event: DomainEvent): string {
  return JSON.stringify(parseDomainEvent(event));
}

/** JSON.parse 之后再做完整领域事件校验，不能直接信任数据库内容。 */
export function deserializeDomainEvent(serialized: string): DomainEvent {
  return parseDomainEvent(JSON.parse(serialized) as unknown);
}
