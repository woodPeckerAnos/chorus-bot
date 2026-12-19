import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseGoldenJsonl, type BenchmarkScenario } from "./schema.js";
import { applyReviewOverrides, parseReviewedJsonl, type ReviewOverride } from "./review.js";

export const DEFAULT_GOLDEN_PATH = fileURLToPath(
  new URL("../golden/golden.jsonl", import.meta.url),
);
export const DEFAULT_REVIEWED_PATH = fileURLToPath(
  new URL("../golden/reviewed.jsonl", import.meta.url),
);
export const DEFAULT_REVIEW_SHEET_PATH = fileURLToPath(
  new URL("../golden/review-sheet.csv", import.meta.url),
);

export interface GoldenSet {
  readonly scenarios: readonly BenchmarkScenario[];
  readonly overrides: readonly ReviewOverride[];
  /** 覆盖应用过程中的告警，例如失效的复核记录或不会生效的 HOLD 标签。 */
  readonly warnings: readonly string[];
  /** 因正文变化而未应用的复核记录数；这些行在复核表里会被标成“需重新确认”。 */
  readonly staleCount: number;
  readonly reviewedExists: boolean;
}

/**
 * 读取黄金集并应用人工复核覆盖。golden.jsonl 始终可由 prepare 确定性重建，
 * 人工结论单独存放在 reviewed.jsonl，因此重新抽样后失效的记录会被报告而不是静默丢失。
 */
export async function loadGoldenSet(
  options: { readonly goldenPath?: string; readonly reviewedPath?: string } = {},
): Promise<GoldenSet> {
  const goldenPath = options.goldenPath ?? DEFAULT_GOLDEN_PATH;
  const reviewedPath = options.reviewedPath ?? DEFAULT_REVIEWED_PATH;
  const scenarios = parseGoldenJsonl(await readFile(goldenPath, "utf8"));
  let reviewedText: string | undefined;
  try {
    reviewedText = await readFile(reviewedPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (reviewedText === undefined) {
    return { scenarios, overrides: [], warnings: [], staleCount: 0, reviewedExists: false };
  }
  const parsed = parseReviewedJsonl(reviewedText);
  if (parsed.problems.length > 0) {
    throw new Error(`reviewed.jsonl 存在问题：\n${parsed.problems.join("\n")}`);
  }
  const applied = applyReviewOverrides(scenarios, parsed.overrides);
  return {
    scenarios: applied.scenarios,
    overrides: parsed.overrides,
    warnings: applied.warnings,
    staleCount: applied.staleCount,
    reviewedExists: true,
  };
}

export function countReviewedLabels(scenarios: readonly BenchmarkScenario[]): {
  readonly reviewed: number;
  readonly total: number;
} {
  let reviewed = 0;
  let total = 0;
  for (const scenario of scenarios) {
    if (scenario.provenance !== "qqbot-dsh") continue;
    for (const expectation of scenario.expectations) {
      total += 1;
      if (expectation.reviewed === true) reviewed += 1;
    }
  }
  return { reviewed, total };
}
