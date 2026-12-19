import { extractCueKeysFromCanvas } from "@chorus-bot/plugin-memory";
import type { VoiceBaselineInput, VoiceCueDefinition } from "./types.js";

export function normalizeCueDefinitions(input: VoiceBaselineInput): {
  readonly cues: readonly { readonly cueKey: string; readonly patterns: readonly string[] }[];
  readonly excludedPriorityCues: readonly string[];
} {
  // 收集 Priority 隔离区短语集合：若某个候选词仅来自画布自动抽取且与 Priority 规则高度重合，则豁免统计。
  const priorityRulesText = Object.values(input.priorityRulesBySession ?? {})
    .flat()
    .map((rule) => rule.trim().toLowerCase())
    .filter((rule) => rule.length > 0);

  const rawCues: VoiceCueDefinition[] = [];
  const explicitlyProvided = input.cues !== undefined && input.cues.length > 0;
  if (explicitlyProvided) {
    for (const item of input.cues) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed.length > 0) rawCues.push({ cueKey: trimmed });
      } else if (item.cueKey.trim().length > 0) {
        rawCues.push({
          cueKey: item.cueKey.trim(),
          ...(item.aliases !== undefined ? { aliases: item.aliases } : {}),
        });
      }
    }
  } else if (input.canvasMarkdownBySession !== undefined) {
    const dedup = new Set<string>();
    for (const markdown of Object.values(input.canvasMarkdownBySession)) {
      for (const key of extractCueKeysFromCanvas(markdown)) {
        dedup.add(key);
      }
    }
    for (const key of dedup) {
      rawCues.push({ cueKey: key });
    }
  }

  const normalized: { readonly cueKey: string; readonly patterns: readonly string[] }[] = [];
  const excludedPriorityCues: string[] = [];
  const seenKeys = new Set<string>();

  for (const def of rawCues) {
    const keyLower = def.cueKey.toLowerCase();
    if (seenKeys.has(keyLower)) continue;
    seenKeys.add(keyLower);

    // Priority 隔离区保护：若规则原文直接包含该词条（例如健康禁忌/系统护栏），
    // 不应将其误统计为“Bot 过度提及普通记忆线索”。
    const inPriorityZone = priorityRulesText.some(
      (rule) => rule.includes(keyLower) || keyLower.includes(rule),
    );
    if (inPriorityZone) {
      excludedPriorityCues.push(def.cueKey);
      continue;
    }

    const patterns = [
      ...new Set(
        [def.cueKey, ...(def.aliases ?? [])]
          .map((item) => item.trim().toLowerCase())
          .filter((item) => item.length > 0),
      ),
    ];
    if (patterns.length > 0) {
      normalized.push({ cueKey: def.cueKey, patterns });
    }
  }

  return { cues: normalized, excludedPriorityCues };
}

export function matchesCue(text: string, patterns: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return patterns.some((pattern) => lower.includes(pattern));
}
