import { createHash } from "node:crypto";
import type { Posture } from "@chorus-bot/contracts";
import { validateScenario, type BenchmarkScenario, type ToolExpectation, type TurnExpectation, type WorkerProfile } from "./schema.js";

export type ReviewVerdict = "confirmed" | "changed";

/** 人工复核结果。confirmed 只标记已看过；changed 给出需要覆盖的字段。 */
export interface ReviewOverride {
  readonly scenarioId: string;
  readonly messageId: string;
  readonly verdict: ReviewVerdict;
  readonly reviewer?: string;
  readonly posture?: Posture;
  /** 正交控制信号覆盖（docs/PREEMPT_SEMANTICS.md）；只在 change 时填写。 */
  readonly expectedInterrupt?: boolean;
  readonly expectedCancel?: boolean;
  readonly tool?: ToolExpectation;
  readonly capabilityIds?: readonly string[];
  readonly workerProfile?: WorkerProfile;
  readonly expectMemory?: boolean;
  readonly remember?: boolean;
  readonly note?: string;
  /** 复核时看到的消息正文指纹；当前正文不一致时该结论作废，必须重新确认。 */
  readonly textSha256?: string;
}

export interface ReviewApplication {
  readonly scenarios: readonly BenchmarkScenario[];
  readonly warnings: readonly string[];
  /** 正文已变化而未应用的复核记录数。 */
  readonly staleCount: number;
}

export const ALLOWED_REVIEW_CAPABILITIES = ["realtime_search", "creative_image_gen", "doc_convert"] as const;
const POSTURES: readonly Posture[] = ["DIRECT", "HOLD", "BRIDGE"];
const TOOLS: readonly ToolExpectation[] = ["REQUIRED", "FORBIDDEN", "OPTIONAL"];
const PROFILES: readonly WorkerProfile[] = ["FAST", "MEDIUM", "LONG", "TIMEOUT"];

export const REVIEW_HEADERS = [
  "场景ID", "类别", "消息ID", "序号", "优先级", "复核原因",
  "当前姿态", "当前工具", "当前能力", "当前延迟档", "当前记忆召回", "当前写入记忆",
  "需重新确认", "上次结论", "上次新值",
  "复核结论", "新姿态", "新工具", "新能力", "新延迟档", "新记忆召回", "新写入记忆",
  "复核人", "备注", "引用正文", "用户原文", "上一条Bot回复",
] as const;

const QUOTE_LINE_LIMIT = 700;
const TEXT_LIMIT = 700;
const CONTEXT_LIMIT = 200;
const NEW_VALUE_COLUMNS = ["新姿态", "新工具", "新能力", "新延迟档", "新记忆召回", "新写入记忆"] as const;

export interface ReviewRow {
  readonly scenarioId: string;
  readonly category: string;
  readonly messageId: string;
  readonly index: number;
  readonly priority: "高" | "低";
  readonly reason: string;
  readonly current: TurnExpectation;
  readonly stale: boolean;
  readonly previousVerdict: string;
  readonly previousNewValues: string;
  readonly verdict: string;
  readonly posture: string;
  readonly tool: string;
  readonly capabilities: string;
  readonly workerProfile: string;
  readonly expectMemory: string;
  readonly remember: string;
  readonly reviewer: string;
  readonly note: string;
  readonly quotedText: string;
  readonly userText: string;
  readonly previousBotText: string;
}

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
  const overrideByKey = new Map(overrides.map((item) => [`${item.scenarioId}\u0000${item.messageId}`, item]));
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
      const stale = override?.textSha256 !== undefined && override.textSha256 !== messageTextHash(message.text);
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
        stale && override !== undefined ? (override.verdict === "confirmed" ? "confirm" : "change") : "",
        stale ? previousNewValues : "",
        override === undefined || stale ? "" : override.verdict === "confirmed" ? "confirm" : "change",
        stale ? "" : override?.posture ?? "",
        stale ? "" : override?.tool ?? "",
        stale ? "" : override?.capabilityIds?.join(";") ?? "",
        stale ? "" : override?.workerProfile ?? "",
        stale || override?.expectMemory === undefined ? "" : String(override.expectMemory),
        stale || override?.remember === undefined ? "" : String(override.remember),
        stale ? "" : override?.reviewer ?? "",
        stale ? "" : override?.note ?? "",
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
  const cell = (row: readonly string[], name: string): string => (row[column.get(name) ?? -1] ?? "").trim();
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
      ...(expectMemory === "true" || expectMemory === "false" ? { expectMemory: expectMemory === "true" } : {}),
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

export interface ReviewConversion {
  readonly overrides: readonly ReviewOverride[];
  readonly problems: readonly string[];
  readonly warnings: readonly string[];
  readonly unreviewedCount: number;
}

/**
 * 把填好的复核表转成覆盖项；未填“复核结论”的行视为未复核，不产生覆盖。
 * 复核结论是对“当前*”列（系统预标注）的重新判断：
 * - confirm：当前标签正确；
 * - change：当前标签需要改，填写新*列；
 * - keep：沿用上次结论（需传入 previousOverrides），用于正文变化后仍然认同上次判断的行。
 */
export function reviewRowsToOverrides(
  rows: readonly ReviewRow[],
  previousOverrides: readonly ReviewOverride[] = [],
): ReviewConversion {
  const overrides: ReviewOverride[] = [];
  const problems: string[] = [];
  const warnings: string[] = [];
  const previousByKey = new Map(previousOverrides.map((item) => [`${item.scenarioId}\u0000${item.messageId}`, item]));
  let unreviewedCount = 0;
  for (const row of rows) {
    const where = `${row.scenarioId}/${row.messageId}`;
    if (row.verdict.length === 0) {
      unreviewedCount += 1;
      continue;
    }
    if (row.verdict !== "confirm" && row.verdict !== "change" && row.verdict !== "keep") {
      problems.push(`${where}: 复核结论必须是 confirm、change 或 keep，实际为 ${row.verdict}`);
      continue;
    }
    const reviewer = row.reviewer.length > 0 ? row.reviewer : undefined;
    const filledNewValues = NEW_VALUE_COLUMNS.some((name) => row[nameToField(name)].length > 0);
    if (row.verdict === "keep") {
      const previous = previousByKey.get(`${row.scenarioId}\u0000${row.messageId}`);
      if (previous === undefined) {
        problems.push(`${where}: keep 行没有可沿用的上次结论`);
        continue;
      }
      if (filledNewValues) {
        problems.push(`${where}: keep 行不应填写新值；需要修改请用 change`);
        continue;
      }
      // 指纹由调用方按当前正文重新计算，这里只沿用判断本身。
      const { textSha256: _previousHash, ...rest } = previous;
      overrides.push({
        ...rest,
        ...(reviewer === undefined ? {} : { reviewer }),
        ...(row.note.length === 0 ? {} : { note: row.note }),
      });
      continue;
    }
    if (row.verdict === "confirm" && !newValuesDiffer(row)) {
      if (filledNewValues) warnings.push(`${where}: confirm 行的新值与当前标签相同，已忽略`);
      overrides.push({
        scenarioId: row.scenarioId,
        messageId: row.messageId,
        verdict: "confirmed",
        ...(reviewer === undefined ? {} : { reviewer }),
        ...(row.note.length === 0 ? {} : { note: row.note }),
      });
      continue;
    }
    if (row.verdict === "confirm") {
      // 表格里勾了 confirm 却填了不同的新值：按 change 处理并明确告知，避免静默丢改动。
      warnings.push(`${where}: confirm 行填写了与当前标签不同的新值，已按 change 处理`);
    }
    const posture = row.posture.length === 0 ? undefined : enumValue(row.posture, POSTURES, where, "新姿态", problems);
    const tool = row.tool.length === 0 ? undefined : enumValue(row.tool, TOOLS, where, "新工具", problems);
    const workerProfile = row.workerProfile.length === 0
      ? undefined
      : enumValue(row.workerProfile, PROFILES, where, "新延迟档", problems);
    const expectMemory = row.expectMemory.length === 0
      ? undefined
      : booleanValue(row.expectMemory, where, "新记忆召回", problems);
    const remember = row.remember.length === 0
      ? undefined
      : booleanValue(row.remember, where, "新写入记忆", problems);
    const override: ReviewOverride = {
      scenarioId: row.scenarioId,
      messageId: row.messageId,
      verdict: "changed",
      ...(reviewer === undefined ? {} : { reviewer }),
      ...(posture === undefined ? {} : { posture }),
      ...(tool === undefined ? {} : { tool }),
      ...(row.capabilities.length === 0 ? {} : { capabilityIds: splitCapabilities(row.capabilities) }),
      ...(workerProfile === undefined ? {} : { workerProfile }),
      ...(expectMemory === undefined ? {} : { expectMemory }),
      ...(remember === undefined ? {} : { remember }),
      ...(row.note.length === 0 ? {} : { note: row.note }),
    };
    const changed = override.posture !== undefined || override.tool !== undefined
      || override.capabilityIds !== undefined || override.workerProfile !== undefined
      || override.expectMemory !== undefined || override.remember !== undefined;
    if (!changed) {
      problems.push(`${where}: change 行没有填写任何新值`);
      continue;
    }
    for (const capability of override.capabilityIds ?? []) {
      if (!ALLOWED_REVIEW_CAPABILITIES.includes(capability as typeof ALLOWED_REVIEW_CAPABILITIES[number])) {
        problems.push(`${where}: 未登记的能力 ${capability}`);
      }
    }
    overrides.push(override);
  }
  return { overrides, problems, warnings, unreviewedCount };
}

export function parseReviewedJsonl(text: string): { readonly overrides: readonly ReviewOverride[]; readonly problems: readonly string[] } {
  const overrides: ReviewOverride[] = [];
  const problems: string[] = [];
  for (const [index, line] of text.split(/\r?\n/u).entries()) {
    if (line.trim().length === 0) continue;
    try {
      const value = JSON.parse(line) as ReviewOverride;
      if (typeof value.scenarioId !== "string" || typeof value.messageId !== "string") {
        problems.push(`reviewed.jsonl 第 ${index + 1} 行缺少 scenarioId/messageId`);
        continue;
      }
      if (value.verdict !== "confirmed" && value.verdict !== "changed") {
        problems.push(`reviewed.jsonl 第 ${index + 1} 行 verdict 必须是 confirmed/changed`);
        continue;
      }
      overrides.push(value);
    } catch {
      problems.push(`reviewed.jsonl 第 ${index + 1} 行不是有效 JSON`);
    }
  }
  return { overrides, problems };
}

export function serializeReviewedJsonl(overrides: readonly ReviewOverride[]): string {
  const sorted = [...overrides].sort((left, right) =>
    left.scenarioId.localeCompare(right.scenarioId) || left.messageId.localeCompare(right.messageId)
  );
  return sorted.length === 0 ? "" : `${sorted.map((item) => JSON.stringify(item)).join("\n")}\n`;
}

/**
 * 把复核结果应用到黄金集。只覆盖填写的字段；HANDLE 回合必须保留 posture，
 * 工具/能力/延迟档之间的一致性在这里统一校验，问题只报告不静默修正。
 * 记录了正文指纹且与当前正文不一致的结论不会应用——它是在另一段文字上做出的判断。
 */
export function applyReviewOverrides(
  scenarios: readonly BenchmarkScenario[],
  overrides: readonly ReviewOverride[],
): ReviewApplication {
  const warnings: string[] = [];
  const byKey = new Map<string, ReviewOverride>();
  for (const override of overrides) {
    const key = `${override.scenarioId}\u0000${override.messageId}`;
    if (byKey.has(key)) warnings.push(`${override.scenarioId}/${override.messageId}: 重复的复核记录，以最后一条为准`);
    byKey.set(key, override);
  }
  const outcome = new Map<string, "applied" | "stale">();
  let staleCount = 0;
  let unhashedCount = 0;
  const next = scenarios.map((scenario) => {
    const expectations = scenario.expectations.map((expectation): TurnExpectation => {
      const override = byKey.get(`${scenario.scenarioId}\u0000${expectation.messageId}`);
      if (override === undefined) return expectation;
      const message = scenario.messages.find((candidate) => candidate.id === expectation.messageId);
      if (override.textSha256 === undefined) {
        unhashedCount += 1;
      } else if (message !== undefined && override.textSha256 !== messageTextHash(message.text)) {
        staleCount += 1;
        outcome.set(`${scenario.scenarioId}\u0000${expectation.messageId}`, "stale");
        return expectation;
      }
      outcome.set(`${scenario.scenarioId}\u0000${expectation.messageId}`, "applied");
      const { capabilityIds: _previousCapabilities, ...rest } = expectation;
      const tool = override.tool ?? expectation.tool;
      const capabilityIds = override.capabilityIds ?? expectation.capabilityIds;
      return {
        ...rest,
        reviewed: true,
        ...(override.reviewer === undefined ? {} : { reviewer: override.reviewer }),
        ...(override.note === undefined ? {} : { note: `human-reviewed: ${override.note}` }),
        ...(override.posture === undefined ? {} : { posture: override.posture }),
        ...(override.expectedInterrupt === undefined ? {} : { expectedInterrupt: override.expectedInterrupt }),
        ...(override.expectedCancel === undefined ? {} : { expectedCancel: override.expectedCancel }),
        tool,
        // 能力只在 REQUIRED 时保留，避免留下与工具标签矛盾的能力引用。
        ...(tool === "REQUIRED" && capabilityIds !== undefined ? { capabilityIds: [...capabilityIds] } : {}),
        ...(override.workerProfile === undefined ? {} : { workerProfile: override.workerProfile }),
        ...(override.expectMemory === undefined ? {} : { expectMemory: override.expectMemory }),
        ...(override.remember === undefined ? {} : { remember: override.remember }),
      };
    });
    const changed = expectations.some((expectation, index) => expectation !== scenario.expectations[index]);
    if (!changed) return scenario;
    const candidate: BenchmarkScenario = { ...scenario, expectations };
    for (const expectation of candidate.expectations) {
      const where = `${scenario.scenarioId}/${expectation.messageId}`;
      if (!expectation.reviewed) continue;
      if (expectation.handling === "HANDLE" && expectation.posture === undefined) {
        throw new Error(`${where}: HANDLE 回合必须有姿态`);
      }
      if (expectation.posture === "HOLD" && expectation.tool !== "REQUIRED") {
        warnings.push(`${where}: HOLD 但未要求工具，内核会确定性降级为 DIRECT，姿态标签不会生效`);
      }
      if (expectation.tool === "REQUIRED") {
        if ((expectation.capabilityIds ?? []).length === 0) throw new Error(`${where}: REQUIRED 必须指定能力`);
        if (expectation.workerProfile === undefined) throw new Error(`${where}: REQUIRED 必须指定受控延迟档`);
        for (const capability of expectation.capabilityIds ?? []) {
          if (!ALLOWED_REVIEW_CAPABILITIES.includes(capability as typeof ALLOWED_REVIEW_CAPABILITIES[number])) {
            throw new Error(`${where}: 未登记的能力 ${capability}`);
          }
        }
      }
    }
    return validateScenario(candidate, scenario.scenarioId);
  });
  for (const [key, override] of byKey) {
    const label = key.replace("\u0000", "/");
    const state = outcome.get(key);
    if (state === "applied") continue;
    if (state === "stale") {
      warnings.push(`${label}: 正文在复核后已变化，旧结论未应用，需要重新确认`);
    } else {
      warnings.push(`${label}: 黄金集中找不到该消息，复核记录已失效`);
    }
  }
  if (unhashedCount > 0) {
    warnings.push(`${unhashedCount} 条复核记录没有正文指纹，无法确认复核时看到的正文是否与当前一致`);
  }
  return { scenarios: next, warnings, staleCount };
}

function reviewPriority(expectation: TurnExpectation): { readonly priority: "高" | "低"; readonly reason: string } {
  if (expectation.handling === "IGNORE") return { priority: "高", reason: "入口忽略：确认该消息确实不该进 kernel" };
  if (expectation.tool === "REQUIRED") return { priority: "高", reason: "工具触发：确认确实需要外部能力" };
  if (expectation.expectedCancel === true || expectation.expectedInterrupt === true) {
    return { priority: "高", reason: "取消/打断：确认用户确实在叫停或推翻上一轮（docs/PREEMPT_SEMANTICS.md）" };
  }
  if (expectation.expectMemory === true) return { priority: "高", reason: "记忆召回：确认该回合应命中长期记忆" };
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

function newValuesDiffer(row: ReviewRow): boolean {
  const current = row.current;
  if (row.posture.length > 0 && row.posture !== (current.posture ?? "")) return true;
  if (row.tool.length > 0 && row.tool !== current.tool) return true;
  if (row.capabilities.length > 0
    && splitCapabilities(row.capabilities).join(";") !== (current.capabilityIds ?? []).join(";")) return true;
  if (row.workerProfile.length > 0 && row.workerProfile !== (current.workerProfile ?? "")) return true;
  if (row.expectMemory.length > 0 && parseBoolean(row.expectMemory) !== (current.expectMemory ?? false)) return true;
  if (row.remember.length > 0 && parseBoolean(row.remember) !== (current.remember ?? true)) return true;
  return false;
}

type NewValueColumn = (typeof NEW_VALUE_COLUMNS)[number];
type NewValueField = "posture" | "tool" | "capabilities" | "workerProfile" | "expectMemory" | "remember";

function nameToField(name: NewValueColumn): NewValueField {
  switch (name) {
    case "新姿态": return "posture";
    case "新工具": return "tool";
    case "新能力": return "capabilities";
    case "新延迟档": return "workerProfile";
    case "新记忆召回": return "expectMemory";
    case "新写入记忆": return "remember";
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

function splitCapabilities(value: string): string[] {
  return value.split(/[;；,，\s]+/u).map((item) => item.trim()).filter((item) => item.length > 0);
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

function enumValue<T extends string>(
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

function booleanValue(value: string, where: string, column: string, problems: string[]): boolean | undefined {
  const parsed = parseBoolean(value);
  if (parsed !== undefined) return parsed;
  problems.push(`${where}: ${column} 必须是 true 或 false，实际为 ${value}`);
  return undefined;
}
