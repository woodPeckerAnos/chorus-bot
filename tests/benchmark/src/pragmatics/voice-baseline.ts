/**
 * 零 LLM 语用健康度基线模块入口。
 *
 * 导出句子切分、报告分析、SQLite 数据加载、cue 列表读取和 Markdown 格式化等能力。
 * 类型、文本规范化、cue 匹配、输入加载和 Markdown 输出分别位于
 * `./voice-baseline/` 下的 `types.ts`、`text.ts`、`cues.ts`、`inputs.ts`、`format.ts`。
 */
import { matchesCue, normalizeCueDefinitions } from "./voice-baseline/cues.js";
import {
  FOURTEEN_DAYS_MS,
  KUCHIGUSE_MIN_EFFECTIVE_CHARS,
  ONE_DAY_MS,
  SEVEN_DAYS_MS,
  THREE_DAYS_MS,
  THREE_HOURS_MS,
  computeMedian,
  effectiveCharLength,
  isShortGreeting,
  normalizeForExactCompare,
  roundMetric,
  splitSentences,
} from "./voice-baseline/text.js";
import type {
  CueBaselineStats,
  VoiceBaselineInput,
  VoiceBaselineReport,
  VoiceBaselineTurnEvent,
} from "./voice-baseline/types.js";

/**
 * 零 LLM 确定性语用健康度基线统计器（`voice_baseline`）。
 *
 * 四项核心指标：
 * 1. `lit`（顺接）vs `un`（主动端出）：命中线索词时回溯同会话紧邻前 2 条用户发言；
 * 2. 坏重复（3 小时内连续 `un` 叠用率 / 每百条 Bot 回复）；
 * 3. 好重逢（>72 小时跨期自然 `un` 唤回率 / 每百条 Bot 回复 + 间隔中位数与 3h/1d/3d/7d/14d 累积分布）；
 * 4. 首尾句口癖（Kuchiguse）7 日滑动窗口整句重复率（豁免短寒暄与有效字数 < 7 的短句）。
 */
export function analyzeVoiceBaseline(input: VoiceBaselineInput): VoiceBaselineReport {
  const { cues, excludedPriorityCues } = normalizeCueDefinitions(input);

  // 按会话分组，并严格按 timestampMs、seq 升序排列，保证滑窗确定性。
  const bySession = new Map<string, VoiceBaselineTurnEvent[]>();
  for (const event of input.events) {
    const list = bySession.get(event.sessionId) ?? [];
    list.push(event);
    bySession.set(event.sessionId, list);
  }
  for (const list of bySession.values()) {
    list.sort((a, b) => a.timestampMs - b.timestampMs || a.seq - b.seq);
  }

  let totalUserMessages = 0;
  let totalBotReplies = 0;

  const perCueMap = new Map<
    string,
    {
      litCount: number;
      unCount: number;
      badRepeat3hCount: number;
      goodReunion72hCount: number;
    }
  >();
  for (const cue of cues) {
    perCueMap.set(cue.cueKey, {
      litCount: 0,
      unCount: 0,
      badRepeat3hCount: 0,
      goodReunion72hCount: 0,
    });
  }

  const allUnIntervalMs: number[] = [];

  // 7 日首尾句口癖追踪（跨会话独立计算，避免不同会话互相污染；汇总全局重复率）
  let openingEligibleCount = 0;
  let openingRepeatedCount = 0;
  let closingEligibleCount = 0;
  let closingRepeatedCount = 0;
  const repeatedOpeningCounts = new Map<string, { display: string; count: number }>();
  const repeatedClosingCounts = new Map<string, { display: string; count: number }>();

  for (const events of bySession.values()) {
    const recentUserTexts: string[] = [];
    // 记录同一会话内每个 cueKey 上一次 Bot 主动端出（un）的时间戳
    const lastUnTsByCue = new Map<string, number>();
    // 7 日滑动窗口内已出现过的首句 / 尾句归一化文本 -> 最近一次出现时间戳数组
    const openingWindow = new Map<string, number[]>();
    const closingWindow = new Map<string, number[]>();

    for (const event of events) {
      if (event.role === "user") {
        totalUserMessages += 1;
        recentUserTexts.push(event.text);
        if (recentUserTexts.length > 2) {
          recentUserTexts.shift();
        }
        continue;
      }

      totalBotReplies += 1;

      // 指标 1/2/3：顺接 lit vs 主动端出 un、3h 坏重复、>72h 好重逢
      for (const cue of cues) {
        if (!matchesCue(event.text, cue.patterns)) continue;
        const stats = perCueMap.get(cue.cueKey)!;
        const userMentionedRecently = recentUserTexts.some((userText) =>
          matchesCue(userText, cue.patterns),
        );

        if (userMentionedRecently) {
          stats.litCount += 1;
          continue;
        }

        stats.unCount += 1;
        const prevUnTs = lastUnTsByCue.get(cue.cueKey);
        if (prevUnTs !== undefined) {
          const gapMs = Math.max(0, event.timestampMs - prevUnTs);
          allUnIntervalMs.push(gapMs);
          if (gapMs <= THREE_HOURS_MS) {
            stats.badRepeat3hCount += 1;
          } else if (gapMs > THREE_DAYS_MS) {
            stats.goodReunion72hCount += 1;
          }
        }
        lastUnTsByCue.set(cue.cueKey, event.timestampMs);
      }

      // 指标 4：首尾句口癖（Kuchiguse）7 日滑动窗口整句重复率
      const sentences = splitSentences(event.text);
      if (sentences.length > 0) {
        const opening = sentences[0]!;
        if (
          !isShortGreeting(opening) &&
          effectiveCharLength(opening) >= KUCHIGUSE_MIN_EFFECTIVE_CHARS
        ) {
          openingEligibleCount += 1;
          const key = normalizeForExactCompare(opening);
          const cutoff = event.timestampMs - SEVEN_DAYS_MS;
          const prior = (openingWindow.get(key) ?? []).filter((ts) => ts >= cutoff);
          if (prior.length > 0) {
            openingRepeatedCount += 1;
            const rec = repeatedOpeningCounts.get(key) ?? { display: opening, count: 1 };
            rec.count += 1;
            repeatedOpeningCounts.set(key, rec);
          }
          prior.push(event.timestampMs);
          openingWindow.set(key, prior);
        }

        const closing = sentences.at(-1)!;
        if (
          !isShortGreeting(closing) &&
          effectiveCharLength(closing) >= KUCHIGUSE_MIN_EFFECTIVE_CHARS
        ) {
          closingEligibleCount += 1;
          const key = normalizeForExactCompare(closing);
          const cutoff = event.timestampMs - SEVEN_DAYS_MS;
          const prior = (closingWindow.get(key) ?? []).filter((ts) => ts >= cutoff);
          if (prior.length > 0) {
            closingRepeatedCount += 1;
            const rec = repeatedClosingCounts.get(key) ?? { display: closing, count: 1 };
            rec.count += 1;
            repeatedClosingCounts.set(key, rec);
          }
          prior.push(event.timestampMs);
          closingWindow.set(key, prior);
        }
      }
    }
  }

  let totalLit = 0;
  let totalUn = 0;
  let totalBad3h = 0;
  let totalGood72h = 0;
  const perCue: CueBaselineStats[] = [];
  for (const [cueKey, stats] of perCueMap.entries()) {
    totalLit += stats.litCount;
    totalUn += stats.unCount;
    totalBad3h += stats.badRepeat3hCount;
    totalGood72h += stats.goodReunion72hCount;
    perCue.push(Object.freeze({ cueKey, ...stats }));
  }

  const per100 = (count: number): number =>
    totalBotReplies === 0 ? 0 : roundMetric((count / totalBotReplies) * 100, 2);

  const sortedHours = allUnIntervalMs.map((ms) => ms / (60 * 60 * 1_000)).sort((a, b) => a - b);
  const shareWithin = (limitMs: number): number => {
    if (allUnIntervalMs.length === 0) return 0;
    const hit = allUnIntervalMs.filter((ms) => ms <= limitMs).length;
    return roundMetric(hit / allUnIntervalMs.length, 4);
  };

  const topRepeated = (map: Map<string, { display: string; count: number }>) =>
    [...map.values()]
      .sort((a, b) => b.count - a.count || a.display.localeCompare(b.display))
      .slice(0, 5)
      .map((item) => Object.freeze({ sentence: item.display, count: item.count }));

  return Object.freeze({
    totalSessions: bySession.size,
    totalUserMessages,
    totalBotReplies,
    monitoredCues: Object.freeze(cues.map((c) => c.cueKey)),
    excludedPriorityCues: Object.freeze(excludedPriorityCues),
    totals: Object.freeze({
      litCount: totalLit,
      unCount: totalUn,
      badRepeat3hCount: totalBad3h,
      badRepeat3hPer100BotReplies: per100(totalBad3h),
      goodReunion72hCount: totalGood72h,
      goodReunion72hPer100BotReplies: per100(totalGood72h),
    }),
    intervalDistribution: Object.freeze({
      totalUnpromptedIntervals: allUnIntervalMs.length,
      medianHours: computeMedian(sortedHours),
      cumulativeShare: Object.freeze({
        within3h: shareWithin(THREE_HOURS_MS),
        within1d: shareWithin(ONE_DAY_MS),
        within3d: shareWithin(THREE_DAYS_MS),
        within7d: shareWithin(SEVEN_DAYS_MS),
        within14d: shareWithin(FOURTEEN_DAYS_MS),
      }),
    }),
    kuchiguse: Object.freeze({
      openingEligibleCount,
      openingRepeatedCount,
      openingRepeatRate7d:
        openingEligibleCount === 0
          ? 0
          : roundMetric(openingRepeatedCount / openingEligibleCount, 4),
      closingEligibleCount,
      closingRepeatedCount,
      closingRepeatRate7d:
        closingEligibleCount === 0
          ? 0
          : roundMetric(closingRepeatedCount / closingEligibleCount, 4),
      topRepeatedOpenings: Object.freeze(topRepeated(repeatedOpeningCounts)),
      topRepeatedClosings: Object.freeze(topRepeated(repeatedClosingCounts)),
    }),
    perCue: Object.freeze(perCue),
    ledgerEntriesObserved: input.pragmaticsLedger?.length ?? 0,
  });
}

export { formatVoiceBaselineMarkdown } from "./voice-baseline/format.js";
export { loadCueListFromJson, loadVoiceBaselineInputFromSqlite } from "./voice-baseline/inputs.js";
export { splitSentences } from "./voice-baseline/text.js";
export type {
  CueBaselineStats,
  CueIntervalDistribution,
  KuchiguseMetrics,
  PragmaticsLedgerSnapshot,
  VoiceBaselineInput,
  VoiceBaselineReport,
  VoiceBaselineTurnEvent,
  VoiceCueDefinition,
} from "./voice-baseline/types.js";
