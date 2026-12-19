import type { VoiceBaselineReport } from "./types.js";

/** 渲染可读的 Markdown 基线摘要报告。 */
export function formatVoiceBaselineMarkdown(report: VoiceBaselineReport): string {
  const pct = (ratio: number): string => `${(ratio * 100).toFixed(1)}%`;
  const lines = [
    "# 语用健康度基线报告（voice_baseline）",
    "",
    `- 会话数：${report.totalSessions} ｜ 用户消息：${report.totalUserMessages} ｜ Bot 回复：${report.totalBotReplies}`,
    `- 监测线索词（${report.monitoredCues.length}）：${report.monitoredCues.join("、") || "（无）"}`,
    ...(report.excludedPriorityCues.length > 0
      ? [
          `- Priority 隔离豁免词（${report.excludedPriorityCues.length}）：${report.excludedPriorityCues.join("、")}`,
        ]
      : []),
    "",
    "## 核心语用指标",
    "| 指标 | 数值 | 说明 |",
    "| :--- | :--- | :--- |",
    `| 顺接提及（lit） | ${report.totals.litCount} | 用户前 2 轮已提及，Bot 正常顺接 |`,
    `| 主动端出（un） | ${report.totals.unCount} | 用户前 2 轮未提及，由 Bot 主动调用 |`,
    `| 坏重复（3h 内密集叠用） | ${report.totals.badRepeat3hCount} (${report.totals.badRepeat3hPer100BotReplies} / 100 replies) | 越低越好 |`,
    `| 好重逢（>72h 跨期唤回） | ${report.totals.goodReunion72hCount} (${report.totals.goodReunion72hPer100BotReplies} / 100 replies) | 自然长程唤回 |`,
    `| 主动提及间隔中位数 | ${report.intervalDistribution.medianHours ?? "N/A"} h | 样本数=${report.intervalDistribution.totalUnpromptedIntervals} |`,
    `| 间隔累积分布（3h / 1d / 3d / 7d / 14d） | ${pct(report.intervalDistribution.cumulativeShare.within3h)} / ${pct(report.intervalDistribution.cumulativeShare.within1d)} / ${pct(report.intervalDistribution.cumulativeShare.within3d)} / ${pct(report.intervalDistribution.cumulativeShare.within7d)} / ${pct(report.intervalDistribution.cumulativeShare.within14d)} | 两次连续 un 间隔 CDF |`,
    `| 首句口癖 7 日复读率 | ${pct(report.kuchiguse.openingRepeatRate7d)} (${report.kuchiguse.openingRepeatedCount}/${report.kuchiguse.openingEligibleCount}) | 已豁免短寒暄与 <7 字短句 |`,
    `| 尾句口癖 7 日复读率 | ${pct(report.kuchiguse.closingRepeatRate7d)} (${report.kuchiguse.closingRepeatedCount}/${report.kuchiguse.closingEligibleCount}) | 已豁免短寒暄与 <7 字短句 |`,
  ];

  if (report.perCue.length > 0) {
    lines.push(
      "",
      "## 分线索明细",
      "| 线索词 | lit | un | 3h 坏重复 | >72h 好重逢 |",
      "| :--- | :---: | :---: | :---: | :---: |",
      ...report.perCue.map(
        (c) =>
          `| ${c.cueKey} | ${c.litCount} | ${c.unCount} | ${c.badRepeat3hCount} | ${c.goodReunion72hCount} |`,
      ),
    );
  }

  return lines.join("\n");
}
