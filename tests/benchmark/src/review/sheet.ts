import { createHash } from "node:crypto";
import type { Posture } from "@chorus-bot/contracts";
import type {
  BenchmarkScenario,
  ToolExpectation,
  TurnExpectation,
  WorkerProfile,
} from "../schema.js";
import {
  type NEW_VALUE_COLUMNS,
  POSTURES,
  PROFILES,
  REVIEW_HEADERS,
  TOOLS,
  type ReviewOverride,
  type ReviewRow,
} from "./types.js";

const QUOTE_LINE_LIMIT = 700;
const TEXT_LIMIT = 700;
const CONTEXT_LIMIT = 200;

export function messageTextHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

/**
 * 生成真实场景的复核表（CSV）。当前值来自原始预标注；复核结论/新值来自已有覆盖。
 * 正文在复核后发生变化的行（清洗规则修正、重新抽样）会被标成“需重新确认”，
 * 旧结论只放在“上次*”列里供参考，不会预填进“复核结论”，避免顺手确认掉。
 */
export function buildReviewSheet(
  scenarios: readonly BenchmarkScenario[],
  overrides: readonly ReviewOverride[] = [],
): string {
  const overrideByKey = new Map(
    overrides.map((item) => [`${item.scenarioId}\u0000${item.messageId}`, item]),
  );
  const rows: string[][] = [[...REVIEW_HEADERS]];
  for (const scenario of scenarios) {
    if (scenario.provenance !== "qqbot-dsh") continue;
    const byId = new Map(scenario.messages.map((message) => [message.id, message]));
    const position = new Map(scenario.messages.map((message, index) => [message.id, index]));
    let targetIndex = 0;
    for (const expectation of scenario.expectations) {
      targetIndex += 1;
      const message = byId.get(expectation.messageId);
      if (message === undefined) continue;
      const { priority, reason } = reviewPriority(expectation);
      const override = overrideByKey.get(`${scenario.scenarioId}\u0000${expectation.messageId}`);
      const stale =
        override?.textSha256 !== undefined && override.textSha256 !== messageTextHash(message.text);
      const previousBot = [...scenario.messages]
        .slice(0, position.get(message.id) ?? 0)
        .reverse()
        .find((candidate) => candidate.senderRole === "bot");
      const { quoted, own } = splitQuotedText(message.text);
      const previousNewValues = override === undefined ? "" : describeNewValues(override);
      rows.push([
        scenario.scenarioId,
        scenario.category,
        expectation.messageId,
        String(targetIndex),
        priority,
        reason,
        expectation.posture ?? "",
        expectation.tool,
        (expectation.capabilityIds ?? []).join(";"),
        expectation.workerProfile ?? "",
        expectation.expectMemory === undefined ? "" : String(expectation.expectMemory),
        expectation.remember === undefined ? "" : String(expectation.remember),
        stale ? "是" : "",
        stale && override !== undefined
          ? override.verdict === "confirmed"
            ? "confirm"
            : "change"
          : "",
        stale ? previousNewValues : "",
        override === undefined || stale
          ? ""
          : override.verdict === "confirmed"
            ? "confirm"
            : "change",
        stale ? "" : (override?.posture ?? ""),
        stale ? "" : (override?.tool ?? ""),
        stale ? "" : (override?.capabilityIds?.join(";") ?? ""),
        stale ? "" : (override?.workerProfile ?? ""),
        stale || override?.expectMemory === undefined ? "" : String(override.expectMemory),
        stale || override?.remember === undefined ? "" : String(override.remember),
        stale ? "" : (override?.reviewer ?? ""),
        stale ? "" : (override?.note ?? ""),
        clip(quoted, QUOTE_LINE_LIMIT),
        clip(own, TEXT_LIMIT),
        previousBot === undefined ? "（无）" : clip(previousBot.text, CONTEXT_LIMIT),
      ]);
    }
  }
  return rows.map((row) => row.map(csvCell).join(",")).join("\n") + "\n";
}

export function parseReviewSheet(csv: string): readonly ReviewRow[] {
  const [header, ...rows] = parseCsv(csv);
  if (header === undefined) return [];
  const column = new Map(header.map((name, index) => [name.trim(), index]));
  const cell = (row: readonly string[], name: string): string =>
    (row[column.get(name) ?? -1] ?? "").trim();
  const rowsOut: ReviewRow[] = [];
  for (const row of rows) {
    const scenarioId = cell(row, "场景ID");
    const messageId = cell(row, "消息ID");
    if (scenarioId.length === 0 || messageId.length === 0) continue;
    const posture = cell(row, "当前姿态");
    const tool = cell(row, "当前工具");
    const capabilities = splitCapabilities(cell(row, "当前能力"));
    const workerProfile = cell(row, "当前延迟档");
    const expectMemory = cell(row, "当前记忆召回");
    const remember = cell(row, "当前写入记忆");
    const current: TurnExpectation = {
      messageId,
      handling: "HANDLE",
      ...(isPosture(posture) ? { posture } : {}),
      tool: isTool(tool) ? tool : "FORBIDDEN",
      ...(capabilities.length > 0 ? { capabilityIds: capabilities } : {}),
      ...(isProfile(workerProfile) ? { workerProfile } : {}),
      ...(expectMemory === "true" || expectMemory === "false"
        ? { expectMemory: expectMemory === "true" }
        : {}),
      ...(remember === "true" || remember === "false" ? { remember: remember === "true" } : {}),
    };
    rowsOut.push({
      scenarioId,
      category: cell(row, "类别"),
      messageId,
      index: Number(cell(row, "序号")) || 0,
      priority: cell(row, "优先级") === "高" ? "高" : "低",
      reason: cell(row, "复核原因"),
      current,
      stale: cell(row, "需重新确认") === "是",
      previousVerdict: cell(row, "上次结论"),
      previousNewValues: cell(row, "上次新值"),
      verdict: cell(row, "复核结论").toLowerCase(),
      posture: cell(row, "新姿态"),
      tool: cell(row, "新工具"),
      capabilities: cell(row, "新能力"),
      workerProfile: cell(row, "新延迟档"),
      expectMemory: cell(row, "新记忆召回"),
      remember: cell(row, "新写入记忆"),
      reviewer: cell(row, "复核人"),
      note: cell(row, "备注"),
      quotedText: cell(row, "引用正文"),
      userText: cell(row, "用户原文"),
      previousBotText: cell(row, "上一条Bot回复"),
    });
  }
  return rowsOut;
}

function reviewPriority(expectation: TurnExpectation): {
  readonly priority: "高" | "低";
  readonly reason: string;
} {
  if (expectation.handling === "IGNORE")
    return { priority: "高", reason: "入口忽略：确认该消息确实不该进 kernel" };
  if (expectation.tool === "REQUIRED")
    return { priority: "高", reason: "工具触发：确认确实需要外部能力" };
  if (expectation.expectedCancel === true || expectation.expectedInterrupt === true) {
    return {
      priority: "高",
      reason: "取消/打断：确认用户确实在叫停或推翻上一轮（docs/PREEMPT_SEMANTICS.md）",
    };
  }
  if (expectation.expectMemory === true)
    return { priority: "高", reason: "记忆召回：确认该回合应命中长期记忆" };
  return { priority: "低", reason: "普通对话：确认不需要工具、姿态为 DIRECT 即可" };
}

/** 引用正文占第一行（以 [引用] 开头），发送者自己的话在后续行。 */
function splitQuotedText(text: string): { readonly quoted: string; readonly own: string } {
  const lines = text.split(/\r?\n/u);
  const first = lines[0]?.trim() ?? "";
  if (!/^\[引用\]/u.test(first)) return { quoted: "", own: text };
  return { quoted: first.replace(/^\[引用\]\s*/u, ""), own: lines.slice(1).join("\n") };
}

function describeNewValues(override: ReviewOverride): string {
  const parts: string[] = [];
  if (override.posture !== undefined) parts.push(`姿态=${override.posture}`);
  if (override.tool !== undefined) parts.push(`工具=${override.tool}`);
  if (override.capabilityIds !== undefined) parts.push(`能力=${override.capabilityIds.join(";")}`);
  if (override.workerProfile !== undefined) parts.push(`延迟档=${override.workerProfile}`);
  if (override.expectMemory !== undefined) parts.push(`记忆召回=${override.expectMemory}`);
  if (override.remember !== undefined) parts.push(`写入记忆=${override.remember}`);
  if (override.note !== undefined) parts.push(`备注=${override.note}`);
  return parts.join("；");
}

export function newValuesDiffer(row: ReviewRow): boolean {
  const current = row.current;
  if (row.posture.length > 0 && row.posture !== (current.posture ?? "")) return true;
  if (row.tool.length > 0 && row.tool !== current.tool) return true;
  if (
    row.capabilities.length > 0 &&
    splitCapabilities(row.capabilities).join(";") !== (current.capabilityIds ?? []).join(";")
  )
    return true;
  if (row.workerProfile.length > 0 && row.workerProfile !== (current.workerProfile ?? ""))
    return true;
  if (
    row.expectMemory.length > 0 &&
    parseBoolean(row.expectMemory) !== (current.expectMemory ?? false)
  )
    return true;
  if (row.remember.length > 0 && parseBoolean(row.remember) !== (current.remember ?? true))
    return true;
  return false;
}

type NewValueColumn = (typeof NEW_VALUE_COLUMNS)[number];
type NewValueField =
  "posture" | "tool" | "capabilities" | "workerProfile" | "expectMemory" | "remember";

export function nameToField(name: NewValueColumn): NewValueField {
  switch (name) {
    case "新姿态":
      return "posture";
    case "新工具":
      return "tool";
    case "新能力":
      return "capabilities";
    case "新延迟档":
      return "workerProfile";
    case "新记忆召回":
      return "expectMemory";
    case "新写入记忆":
      return "remember";
  }
}

function clip(text: string, limit: number): string {
  const normalized = text.replace(/[ \t]+/gu, " ").trim();
  return normalized.length <= limit ? normalized : `${normalized.slice(0, limit)}…`;
}

function csvCell(value: string): string {
  return /[",\r\n]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/** 最小 RFC4180 解析：支持引号字段、字段内换行与 "" 转义；容忍 Excel 写入的 UTF-8 BOM。 */
export function parseCsv(text: string): readonly (readonly string[])[] {
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (inQuotes) {
      if (character === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += character;
      }
      continue;
    }
    if (character === '"') {
      inQuotes = true;
    } else if (character === ",") {
      row.push(field);
      field = "";
    } else if (character === "\n" || character === "\r") {
      if (character === "\r" && source[index + 1] === "\n") index += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += character;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((candidate) => candidate.some((cell) => cell.length > 0));
}

export function splitCapabilities(value: string): string[] {
  return value
    .split(/[;；,，\s]+/u)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function isPosture(value: string): value is Posture {
  return (POSTURES as readonly string[]).includes(value);
}
function isTool(value: string): value is ToolExpectation {
  return (TOOLS as readonly string[]).includes(value);
}
function isProfile(value: string): value is WorkerProfile {
  return (PROFILES as readonly string[]).includes(value);
}

/** 表格软件会把布尔值写成 TRUE/FALSE，大小写都必须接受。 */
function parseBoolean(value: string): boolean | undefined {
  const normalized = value.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  return undefined;
}

export function enumValue<T extends string>(
  value: string,
  allowed: readonly T[],
  where: string,
  column: string,
  problems: string[],
): T | undefined {
  if ((allowed as readonly string[]).includes(value)) return value as T;
  problems.push(`${where}: ${column} 必须是 ${allowed.join("/")} 之一，实际为 ${value}`);
  return undefined;
}

export function booleanValue(
  value: string,
  where: string,
  column: string,
  problems: string[],
): boolean | undefined {
  const parsed = parseBoolean(value);
  if (parsed !== undefined) return parsed;
  problems.push(`${where}: ${column} 必须是 true 或 false，实际为 ${value}`);
  return undefined;
}
