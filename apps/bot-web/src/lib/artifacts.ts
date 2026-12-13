/**
 * 助手气泡的产物地址解析。
 *
 * 优先直接读取 `BOT_SPOKE.artifactUrls`：内核在消费 Spark 之前就把产物地址固化进
 * 事件，EventLog 因此自包含，刷新页面或服务重启后历史气泡不再丢图。只有旧历史
 * 事件（没有该字段）才回退到 `consumedSparkIds -> pendingSparks` 推导。
 */

export interface BotSpokeArtifactSource {
  /** 内核固化的产物地址（按消费顺序去重，只含安全白名单地址）。 */
  readonly artifactUrls?: readonly string[];
  readonly consumedSparkIds: readonly string[];
}

/** 旧路径：按消费顺序从本会话观察到的 Spark 登记表里回查第一个产物地址。 */
export function artifactForSparks(
  sparkIds: readonly string[],
  artifacts: Readonly<Record<string, string>>,
): string | undefined {
  for (const sparkId of sparkIds) {
    const url = artifacts[sparkId];
    if (url !== undefined) return url;
  }
  return undefined;
}

/**
 * 事件自带的 artifactUrls 优先；仅当字段缺省（历史已落盘事件）时回退推导。
 * 显式的空数组表示“本轮消费了 Spark 但没有产物”，不再回退。
 */
export function artifactUrlsForEvent(
  event: BotSpokeArtifactSource,
  sparkArtifactUrls: Readonly<Record<string, string>>,
): readonly string[] {
  if (event.artifactUrls !== undefined) return event.artifactUrls;
  const legacy = artifactForSparks(event.consumedSparkIds, sparkArtifactUrls);
  return legacy === undefined ? [] : [legacy];
}
