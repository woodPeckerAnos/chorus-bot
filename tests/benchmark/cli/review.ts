#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  DEFAULT_GOLDEN_PATH,
  DEFAULT_REVIEWED_PATH,
  DEFAULT_REVIEW_SHEET_PATH,
  loadGoldenSet,
} from "../src/golden-set.js";
import {
  applyReviewOverrides,
  buildReviewSheet,
  messageTextHash,
  parseReviewedJsonl,
  parseReviewSheet,
  reviewRowsToOverrides,
  serializeReviewedJsonl,
  type ReviewOverride,
} from "../src/review.js";
import { parseGoldenJsonl } from "../src/schema.js";

const rawArgs = process.argv.slice(2);
const options = parseArgs({
  args: rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs,
  options: {
    apply: { type: "boolean", default: false },
    sheet: { type: "string" },
    golden: { type: "string" },
    reviewed: { type: "string" },
  },
  strict: true,
  allowPositionals: false,
}).values;

const goldenPath = options.golden ?? DEFAULT_GOLDEN_PATH;
const reviewedPath = options.reviewed ?? DEFAULT_REVIEWED_PATH;
const sheetPath = options.sheet ?? DEFAULT_REVIEW_SHEET_PATH;

if (!options.apply) {
  const golden = await loadGoldenSet({ goldenPath, reviewedPath });
  const csv = buildReviewSheet(golden.scenarios, golden.overrides);
  await writeFile(sheetPath, csv, "utf8");
  const rows = parseReviewSheet(csv);
  process.stdout.write(
    `${JSON.stringify({
      sheet: sheetPath,
      rows: rows.length,
      highPriority: rows.filter((row) => row.priority === "高").length,
      alreadyReviewed: rows.filter((row) => row.verdict.length > 0).length,
      needsReconfirmation: rows.filter((row) => row.stale).length,
      instructions:
        "复核结论是对“当前*”列的重新判断：confirm=当前标签正确，change=改当前标签并填新*列，keep=沿用上次结论；“需重新确认=是”的行必须重新填",
    })}\n`,
  );
  for (const warning of golden.warnings) process.stderr.write(`warning: ${warning}\n`);
} else {
  const rows = parseReviewSheet(await readFile(sheetPath, "utf8"));
  // keep 需要上次结论；reviewed.jsonl 不存在时 keep 行会报错而不是静默变成未复核。
  let previousOverrides: ReturnType<typeof parseReviewedJsonl>["overrides"] = [];
  try {
    previousOverrides = parseReviewedJsonl(await readFile(reviewedPath, "utf8")).overrides;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const converted = reviewRowsToOverrides(rows, previousOverrides);
  for (const warning of converted.warnings) process.stderr.write(`warning: ${warning}\n`);
  if (converted.problems.length > 0) {
    process.stderr.write(
      `复核表存在问题，未写入：\n${converted.problems.map((item) => `  - ${item}`).join("\n")}\n`,
    );
    process.exitCode = 1;
  } else {
    // 先在原始预标注上应用并校验，确认没有非法标签后再落盘。
    const base = parseGoldenJsonl(await readFile(goldenPath, "utf8"));
    const textByKey = new Map<string, string>();
    for (const scenario of base) {
      for (const message of scenario.messages)
        textByKey.set(`${scenario.scenarioId}\u0000${message.id}`, message.text);
    }
    const overrides: ReviewOverride[] = converted.overrides.map((override) => {
      const text = textByKey.get(`${override.scenarioId}\u0000${override.messageId}`);
      return text === undefined ? override : { ...override, textSha256: messageTextHash(text) };
    });
    const applied = applyReviewOverrides(base, overrides);
    await writeFile(reviewedPath, serializeReviewedJsonl(overrides), "utf8");
    process.stdout.write(
      `${JSON.stringify({
        reviewed: reviewedPath,
        confirmed: overrides.filter((item) => item.verdict === "confirmed").length,
        changed: overrides.filter((item) => item.verdict === "changed").length,
        unreviewed: converted.unreviewedCount,
        warnings: applied.warnings,
      })}\n`,
    );
    for (const warning of applied.warnings) process.stderr.write(`warning: ${warning}\n`);
  }
}
