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
  readonly tool?: ToolExpectation;
  readonly capabilityIds?: readonly string[];
  readonly workerProfile?: WorkerProfile;
  readonly expectMemory?: boolean;
  readonly remember?: boolean;
  readonly note?: string;
}

export interface ReviewApplication {
  readonly scenarios: readonly BenchmarkScenario[];
  readonly warnings: readonly string[];
}

export const ALLOWED_REVIEW_CAPABILITIES = ["realtime_search", "creative_image_gen"] as const;
const POSTURES: readonly Posture[] = ["DIRECT", "HOLD", "BRIDGE", "PREEMPT"];
const TOOLS: readonly ToolExpectation[] = ["REQUIRED", "FORBIDDEN", "OPTIONAL"];
const PROFILES: readonly WorkerProfile[] = ["FAST", "MEDIUM", "LONG", "TIMEOUT"];

export const REVIEW_HEADERS = [
  "场景ID", "类别", "消息ID", "序号", "优先级", "复核原因",
  "当前姿态", "当前工具", "当前能力", "当前延迟档", "当前记忆召回", "当前写入记忆",
  "复核结论", "新姿态", "新工具", "新能力", "新延迟档", "新记忆召回", "新写入记忆",
  "复核人", "备注", "用户原文", "上一条Bot回复",
] as const;

const TEXT_LIMIT = 600;
const CONTEXT_LIMIT = 160;

export interface ReviewRow {
  readonly scenarioId: string;
  readonly category: string;
  readonly messageId: string;
  readonly index: number;
  readonly priority: "高" | "低";
  readonly reason: string;
  readonly current: TurnExpectation;
  readonly verdict: string;
  readonly posture: string;
  readonly tool: string;
  readonly capabilities: string;
  readonly workerProfile: string;
  readonly expectMemory: string;
  readonly remember: string;
  readonly reviewer: string;
  readonly note: string;
  readonly userText: string;
  readonly previousBotText: string;
}

/** 生成真实场景的复核表（CSV）。当前值来自原始预标注，复核结论/新值来自已有覆盖。 */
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
      const previousBot = [...scenario.messages]
        .slice(0, position.get(message.id) ?? 0)
        .reverse()
        .find((candidate) => candidate.senderRole === "bot");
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
        override === undefined ? "" : override.verdict === "confirmed" ? "confirm" : "change",
        override?.posture ?? "",
        override?.tool ?? "",
        override?.capabilityIds?.join(";") ?? "",
        override?.workerProfile ?? "",
        override?.expectMemory === undefined ? "" : String(override.expectMemory),
        override?.remember === undefined ? "" : String(override.remember),
        override?.reviewer ?? "",
        override?.note ?? "",
        clip(message.text, TEXT_LIMIT),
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
      verdict: cell(row, "复核结论").toLowerCase(),
      posture: cell(row, "新姿态"),
      tool: cell(row, "新工具"),
      capabilities: cell(row, "新能力"),
      workerProfile: cell(row, "新延迟档"),
      expectMemory: cell(row, "新记忆召回"),
      remember: cell(row, "新写入记忆"),
      reviewer: cell(row, "复核人"),
      note: cell(row, "备注"),
      userText: cell(row, "用户原文"),
      previousBotText: cell(row, "上一条Bot回复"),
    });
  }
  return rowsOut;
}

export interface ReviewConversion {
  readonly overrides: readonly ReviewOverride[];
  readonly problems: readonly string[];
  readonly unreviewedCount: number;
}

/** 把填好的复核表转成覆盖项；未填“复核结论”的行视为未复核，不产生覆盖。 */
export function reviewRowsToOverrides(rows: readonly ReviewRow[]): ReviewConversion {
  const overrides: ReviewOverride[] = [];
  const problems: string[] = [];
  let unreviewedCount = 0;
  for (const row of rows) {
    const where = `${row.scenarioId}/${row.messageId}`;
    if (row.verdict.length === 0) {
      unreviewedCount += 1;
      continue;
    }
    if (row.verdict !== "confirm" && row.verdict !== "change") {
      problems.push(`${where}: 复核结论必须是 confirm 或 change，实际为 ${row.verdict}`);
      continue;
    }
    const reviewer = row.reviewer.length > 0 ? row.reviewer : undefined;
    if (row.verdict === "confirm") {
      const hasNewValues = [row.posture, row.tool, row.capabilities, row.workerProfile, row.expectMemory, row.remember]
        .some((value) => value.length > 0);
      if (hasNewValues) problems.push(`${where}: confirm 行不应填写新值；需要修改请用 change`);
      overrides.push({
        scenarioId: row.scenarioId,
        messageId: row.messageId,
        verdict: "confirmed",
        ...(reviewer === undefined ? {} : { reviewer }),
        ...(row.note.length === 0 ? {} : { note: row.note }),
      });
      continue;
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
  return { overrides, problems, unreviewedCount };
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
  const applied = new Set<string>();
  const next = scenarios.map((scenario) => {
    const expectations = scenario.expectations.map((expectation): TurnExpectation => {
      const override = byKey.get(`${scenario.scenarioId}\u0000${expectation.messageId}`);
      if (override === undefined) return expectation;
      applied.add(`${scenario.scenarioId}\u0000${expectation.messageId}`);
      const { capabilityIds: _previousCapabilities, ...rest } = expectation;
      const tool = override.tool ?? expectation.tool;
      const capabilityIds = override.capabilityIds ?? expectation.capabilityIds;
      return {
        ...rest,
        reviewed: true,
        ...(override.reviewer === undefined ? {} : { reviewer: override.reviewer }),
        ...(override.note === undefined ? {} : { note: `human-reviewed: ${override.note}` }),
        ...(override.posture === undefined ? {} : { posture: override.posture }),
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
  for (const key of byKey.keys()) {
    if (!applied.has(key)) warnings.push(`${key.replace("\u0000", "/")}: 黄金集中找不到该消息，复核记录已失效`);
  }
  return { scenarios: next, warnings };
}

function reviewPriority(expectation: TurnExpectation): { readonly priority: "高" | "低"; readonly reason: string } {
  if (expectation.handling === "IGNORE") return { priority: "高", reason: "入口忽略：确认该消息确实不该进 kernel" };
  if (expectation.tool === "REQUIRED") return { priority: "高", reason: "工具触发：确认确实需要外部能力" };
  if (expectation.posture === "PREEMPT") return { priority: "高", reason: "取消/改口：确认用户确实在推翻上一轮" };
  if (expectation.expectMemory === true) return { priority: "高", reason: "记忆召回：确认该回合应命中长期记忆" };
  return { priority: "低", reason: "普通对话：确认不需要工具、姿态为 DIRECT 即可" };
}

function clip(text: string, limit: number): string {
  const normalized = text.replace(/\s+/gu, " ").trim();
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
  if (value === "true") return true;
  if (value === "false") return false;
  problems.push(`${where}: ${column} 必须是 true 或 false，实际为 ${value}`);
  return undefined;
}
