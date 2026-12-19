import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { RUN_ORDER, type RejudgeCacheEntry } from "./types.js";
import type { BenchmarkRunId, ConversationRunArtifact, LocomoBenchmarkReport } from "../types.js";

/** 读取已有评测目录下的 `raw/*.json` 工件与可选 `report.json` 元数据。 */
export function loadReportDirectoryArtifacts(reportDir: string): {
  readonly artifacts: readonly ConversationRunArtifact[];
  readonly existingReport?: LocomoBenchmarkReport;
  readonly availableRuns: readonly BenchmarkRunId[];
} {
  const rawDir = path.join(reportDir, "raw");
  if (!existsSync(rawDir)) {
    throw new Error(`评测目录缺少 raw/ 子目录: ${rawDir}`);
  }
  const files = readdirSync(rawDir)
    .filter((name) => name.endsWith(".json"))
    .sort((a, b) => a.localeCompare(b));
  if (files.length === 0) {
    throw new Error(`未在 ${rawDir} 找到任何 raw/*.json 工件。`);
  }

  const artifacts: ConversationRunArtifact[] = [];
  const runSet = new Set<BenchmarkRunId>();
  for (const file of files) {
    const parsed = JSON.parse(
      readFileSync(path.join(rawDir, file), "utf8"),
    ) as ConversationRunArtifact;
    if (parsed.runId === "0" || parsed.runId === "A" || parsed.runId === "B") {
      artifacts.push(parsed);
      runSet.add(parsed.runId);
    }
  }

  let existingReport: LocomoBenchmarkReport | undefined;
  const reportJsonPath = path.join(reportDir, "report.json");
  if (existsSync(reportJsonPath)) {
    existingReport = JSON.parse(readFileSync(reportJsonPath, "utf8")) as LocomoBenchmarkReport;
  }

  const availableRuns = RUN_ORDER.filter((id) => runSet.has(id));
  return {
    artifacts: Object.freeze(artifacts),
    ...(existingReport !== undefined ? { existingReport } : {}),
    availableRuns: Object.freeze(availableRuns),
  };
}

/** 构造缓存文件路径：按模型名与双裁判 Prompt 短哈希隔离，避免换模型或换 Prompt 时误复用旧缓存。 */
export function resolveRejudgeCachePath(
  reportDir: string,
  judgeModel: string,
  promptHashPrefix: string,
): string {
  const safeModel = judgeModel.replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(reportDir, "rejudge-cache", `${safeModel}.${promptHashPrefix}.jsonl`);
}

/** 从 JSONL 断点缓存文件加载已完成判定（容忍末尾不完整半行，防止中途崩溃导致缓存失效）。 */
export function loadRejudgeCache(cachePath: string): Map<string, RejudgeCacheEntry> {
  const cache = new Map<string, RejudgeCacheEntry>();
  if (!existsSync(cachePath)) return cache;
  const raw = readFileSync(cachePath, "utf8");
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const parsed = JSON.parse(trimmed) as RejudgeCacheEntry;
      if (
        typeof parsed.key === "string" &&
        (parsed.verdict === "CORRECT" || parsed.verdict === "WRONG")
      ) {
        cache.set(parsed.key, parsed);
      }
    } catch {
      // 忽略异常半行，继续恢复其余已完成记录。
    }
  }
  return cache;
}
