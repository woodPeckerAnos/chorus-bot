import { existsSync, readFileSync } from "node:fs";
import type { ModelPricingEntry, ModelPricingTable } from "../types.js";

/**
 * 默认模型单价参考表（每百万 Token 美元单价）。
 * 可通过 `--pricing <pricing.json>` 覆盖或扩展，确保账单透明可审计。
 */
export const DEFAULT_PRICING_TABLE: ModelPricingTable = Object.freeze({
  "deepseek-flash": { inputPerMillionUsd: 0.14, outputPerMillionUsd: 0.28 },
  "deepseek-chat": { inputPerMillionUsd: 0.27, outputPerMillionUsd: 1.1 },
  "deepseek-v3": { inputPerMillionUsd: 0.27, outputPerMillionUsd: 1.1 },
  "gpt-4o-mini": { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 },
  "gpt-4o": { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10.0 },
  "text-embedding-3-small": { inputPerMillionUsd: 0.02, outputPerMillionUsd: 0 },
  "doubao-embedding-vision-251215": { inputPerMillionUsd: 0.07, outputPerMillionUsd: 0 },
  "doubao-embedding": { inputPerMillionUsd: 0.07, outputPerMillionUsd: 0 },
  default: { inputPerMillionUsd: 0.2, outputPerMillionUsd: 0.6 },
});

/** 零依赖保守 Token 估算（仅在响应未返回精确 usage 时兜底使用）。 */
export function estimateTokensFromText(text: string): number {
  if (text.length === 0) return 0;
  let units = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    // ASCII 约 4 字符 ≈ 1 token，非 ASCII（CJK）约 1 字符 ≈ 1 token。
    units += cp <= 0x7f ? 1 : 4;
  }
  return Math.max(1, Math.ceil(units / 4));
}

export function computePercentile(values: readonly number[], percentile: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((percentile / 100) * sorted.length) - 1;
  const clamped = Math.max(0, Math.min(sorted.length - 1, rank));
  return Math.round((sorted[clamped] ?? 0) * 100) / 100;
}

export function loadPricingTable(pricingPath?: string): ModelPricingTable {
  if (pricingPath === undefined || pricingPath.trim().length === 0) {
    return DEFAULT_PRICING_TABLE;
  }
  if (!existsSync(pricingPath)) {
    throw new Error(`未找到 pricing 配置文件: ${pricingPath}`);
  }
  const raw = JSON.parse(readFileSync(pricingPath, "utf8")) as Record<string, unknown>;
  const merged: Record<string, ModelPricingEntry> = { ...DEFAULT_PRICING_TABLE };
  for (const [model, entry] of Object.entries(raw)) {
    if (
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as Record<string, unknown>)["inputPerMillionUsd"] === "number"
    ) {
      const rec = entry as Record<string, unknown>;
      merged[model] = {
        inputPerMillionUsd: Number(rec["inputPerMillionUsd"]),
        outputPerMillionUsd:
          typeof rec["outputPerMillionUsd"] === "number" ? Number(rec["outputPerMillionUsd"]) : 0,
      };
    }
  }
  return Object.freeze(merged);
}

export function lookupModelPricing(model: string, table: ModelPricingTable): ModelPricingEntry {
  const exact = table[model];
  if (exact !== undefined) return exact;
  const lower = model.toLowerCase();
  for (const [key, entry] of Object.entries(table)) {
    if (key !== "default" && lower.includes(key.toLowerCase())) {
      return entry;
    }
  }
  return table["default"] ?? DEFAULT_PRICING_TABLE["default"]!;
}

export function calculateUsdCost(
  promptTokens: number,
  completionTokens: number,
  model: string,
  table: ModelPricingTable,
): number {
  const price = lookupModelPricing(model, table);
  return (
    (promptTokens / 1_000_000) * price.inputPerMillionUsd +
    (completionTokens / 1_000_000) * price.outputPerMillionUsd
  );
}
