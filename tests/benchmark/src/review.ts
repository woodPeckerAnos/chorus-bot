/**
 * Benchmark 人工复核模块入口。
 *
 * 导出复核表构建/解析、复核结果 JSONL 与应用覆盖值等流程。类型/表头常量位于
 * `./review/types.ts`，CSV 解析、值格式化与复核表字段辅助位于 `./review/sheet.ts`。
 */
import { validateScenario, type BenchmarkScenario, type TurnExpectation } from "./schema.js";
import {
  ALLOWED_REVIEW_CAPABILITIES,
  NEW_VALUE_COLUMNS,
  POSTURES,
  PROFILES,
  TOOLS,
  type ReviewApplication,
  type ReviewConversion,
  type ReviewOverride,
  type ReviewRow,
} from "./review/types.js";
import {
  booleanValue,
  enumValue,
  messageTextHash,
  nameToField,
  newValuesDiffer,
  splitCapabilities,
} from "./review/sheet.js";

export {
  ALLOWED_REVIEW_CAPABILITIES,
  REVIEW_HEADERS,
  type ReviewApplication,
  type ReviewConversion,
  type ReviewOverride,
  type ReviewRow,
  type ReviewVerdict,
} from "./review/types.js";
export {
  buildReviewSheet,
  messageTextHash,
  parseCsv,
  parseReviewSheet,
} from "./review/sheet.js";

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
  const previousByKey = new Map(
    previousOverrides.map((item) => [`${item.scenarioId}\u0000${item.messageId}`, item]),
  );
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
    const posture =
      row.posture.length === 0
        ? undefined
        : enumValue(row.posture, POSTURES, where, "新姿态", problems);
    const tool =
      row.tool.length === 0 ? undefined : enumValue(row.tool, TOOLS, where, "新工具", problems);
    const workerProfile =
      row.workerProfile.length === 0
        ? undefined
        : enumValue(row.workerProfile, PROFILES, where, "新延迟档", problems);
    const expectMemory =
      row.expectMemory.length === 0
        ? undefined
        : booleanValue(row.expectMemory, where, "新记忆召回", problems);
    const remember =
      row.remember.length === 0
        ? undefined
        : booleanValue(row.remember, where, "新写入记忆", problems);
    const override: ReviewOverride = {
      scenarioId: row.scenarioId,
      messageId: row.messageId,
      verdict: "changed",
      ...(reviewer === undefined ? {} : { reviewer }),
      ...(posture === undefined ? {} : { posture }),
      ...(tool === undefined ? {} : { tool }),
      ...(row.capabilities.length === 0
        ? {}
        : { capabilityIds: splitCapabilities(row.capabilities) }),
      ...(workerProfile === undefined ? {} : { workerProfile }),
      ...(expectMemory === undefined ? {} : { expectMemory }),
      ...(remember === undefined ? {} : { remember }),
      ...(row.note.length === 0 ? {} : { note: row.note }),
    };
    const changed =
      override.posture !== undefined ||
      override.tool !== undefined ||
      override.capabilityIds !== undefined ||
      override.workerProfile !== undefined ||
      override.expectMemory !== undefined ||
      override.remember !== undefined;
    if (!changed) {
      problems.push(`${where}: change 行没有填写任何新值`);
      continue;
    }
    for (const capability of override.capabilityIds ?? []) {
      if (
        !ALLOWED_REVIEW_CAPABILITIES.includes(
          capability as (typeof ALLOWED_REVIEW_CAPABILITIES)[number],
        )
      ) {
        problems.push(`${where}: 未登记的能力 ${capability}`);
      }
    }
    overrides.push(override);
  }
  return { overrides, problems, warnings, unreviewedCount };
}

export function parseReviewedJsonl(text: string): {
  readonly overrides: readonly ReviewOverride[];
  readonly problems: readonly string[];
} {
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
  const sorted = [...overrides].sort(
    (left, right) =>
      left.scenarioId.localeCompare(right.scenarioId) ||
      left.messageId.localeCompare(right.messageId),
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
    if (byKey.has(key))
      warnings.push(`${override.scenarioId}/${override.messageId}: 重复的复核记录，以最后一条为准`);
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
        ...(override.expectedInterrupt === undefined
          ? {}
          : { expectedInterrupt: override.expectedInterrupt }),
        ...(override.expectedCancel === undefined
          ? {}
          : { expectedCancel: override.expectedCancel }),
        tool,
        // 能力只在 REQUIRED 时保留，避免留下与工具标签矛盾的能力引用。
        ...(tool === "REQUIRED" && capabilityIds !== undefined
          ? { capabilityIds: [...capabilityIds] }
          : {}),
        ...(override.workerProfile === undefined ? {} : { workerProfile: override.workerProfile }),
        ...(override.expectMemory === undefined ? {} : { expectMemory: override.expectMemory }),
        ...(override.remember === undefined ? {} : { remember: override.remember }),
      };
    });
    const changed = expectations.some(
      (expectation, index) => expectation !== scenario.expectations[index],
    );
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
        if ((expectation.capabilityIds ?? []).length === 0)
          throw new Error(`${where}: REQUIRED 必须指定能力`);
        if (expectation.workerProfile === undefined)
          throw new Error(`${where}: REQUIRED 必须指定受控延迟档`);
        for (const capability of expectation.capabilityIds ?? []) {
          if (
            !ALLOWED_REVIEW_CAPABILITIES.includes(
              capability as (typeof ALLOWED_REVIEW_CAPABILITIES)[number],
            )
          ) {
            throw new Error(`${where}: 未登记的能力 ${capability}`);
          }
        }
      }
    }
    return validateScenario(candidate, scenario.scenarioId);
  });
  for (const key of byKey.keys()) {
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
    warnings.push(
      `${unhashedCount} 条复核记录没有正文指纹，无法确认复核时看到的正文是否与当前一致`,
    );
  }
  return { scenarios: next, warnings, staleCount };
}
