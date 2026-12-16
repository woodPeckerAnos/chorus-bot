import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { extractCueKeysFromCanvas } from "@chorus-bot/plugin-memory";

const THREE_HOURS_MS = 3 * 60 * 60 * 1_000;
const ONE_DAY_MS = 24 * 60 * 60 * 1_000;
const THREE_DAYS_MS = 72 * 60 * 60 * 1_000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1_000;
const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1_000;

/** 首尾句口癖检测最小有效字符数（剥除空白、标点、表情后）。 */
const KUCHIGUSE_MIN_EFFECTIVE_CHARS = 7;

/**
 * 常规短寒暄/礼貌应答豁免集合。
 * 这些短句属于自然社交礼仪，不作为“模板套话/口癖复读”告警。
 */
const SHORT_GREETING_EXEMPTIONS = new Set([
  "早安", "早上好", "早啊", "午安", "中午好", "下午好", "晚上好", "晚安", "晚安好梦",
  "你好", "您好", "哈喽", "嗨", "hi", "hello", "hey",
  "好的", "好呀", "好啊", "好嘞", "好哒", "行", "可以", "没问题", "收到", "了解", "明白",
  "嗯", "嗯嗯", "哦", "哦哦", "噢", "哈哈", "哈哈哈", "谢谢", "感谢", "多谢", "不客气",
  "拜拜", "再见", "回头见", "ok", "okay", "sure", "thanks", "thankyou",
]);

/** 单条对话事件（可来自 chorus.db EventLog/memory_turns 或 Benchmark 回放事件流）。 */
export interface VoiceBaselineTurnEvent {
  readonly sessionId: string;
  readonly seq: number;
  readonly role: "user" | "bot";
  readonly text: string;
  readonly timestampMs: number;
}

/** 监测线索词定义：支持主词 + 同义词/别名列表。 */
export interface VoiceCueDefinition {
  readonly cueKey: string;
  readonly aliases?: readonly string[];
}

/** `memory_pragmatics` 账本快照（用于与事件流交叉验证上下文压缩后计数守恒）。 */
export interface PragmaticsLedgerSnapshot {
  readonly sessionId: string;
  readonly cueKey: string;
  readonly mentionsInLast7d: number;
  readonly lastInitiatedBy?: "user" | "bot";
}

export interface VoiceBaselineInput {
  readonly events: readonly VoiceBaselineTurnEvent[];
  /** 可选冻结词表；若未传则自动从 canvasMarkdownBySession 抽取。 */
  readonly cues?: readonly (string | VoiceCueDefinition)[];
  /** 按 sessionId 映射的最新画布正文（用于自动抽取监测线索词）。 */
  readonly canvasMarkdownBySession?: Readonly<Record<string, string>>;
  /**
   * 按 sessionId 映射的 Priority 规则正文集合。
   * 位于隔离区的安全/禁忌护栏词条默认不作为“Bot 主动搬出记忆线索”误统计。
   */
  readonly priorityRulesBySession?: Readonly<Record<string, readonly string[]>>;
  /** 可选 `memory_pragmatics` 账本，供报告附带交叉核对信息。 */
  readonly pragmaticsLedger?: readonly PragmaticsLedgerSnapshot[];
}

export interface CueIntervalDistribution {
  readonly totalUnpromptedIntervals: number;
  readonly medianHours: number | null;
  readonly cumulativeShare: {
    readonly within3h: number;
    readonly within1d: number;
    readonly within3d: number;
    readonly within7d: number;
    readonly within14d: number;
  };
}

export interface CueBaselineStats {
  readonly cueKey: string;
  readonly litCount: number;
  readonly unCount: number;
  readonly badRepeat3hCount: number;
  readonly goodReunion72hCount: number;
}

export interface KuchiguseMetrics {
  readonly openingEligibleCount: number;
  readonly openingRepeatedCount: number;
  readonly openingRepeatRate7d: number;
  readonly closingEligibleCount: number;
  readonly closingRepeatedCount: number;
  readonly closingRepeatRate7d: number;
  readonly topRepeatedOpenings: readonly { readonly sentence: string; readonly count: number }[];
  readonly topRepeatedClosings: readonly { readonly sentence: string; readonly count: number }[];
}

export interface VoiceBaselineReport {
  readonly totalSessions: number;
  readonly totalUserMessages: number;
  readonly totalBotReplies: number;
  readonly monitoredCues: readonly string[];
  readonly excludedPriorityCues: readonly string[];
  readonly totals: {
    readonly litCount: number;
    readonly unCount: number;
    readonly badRepeat3hCount: number;
    readonly badRepeat3hPer100BotReplies: number;
    readonly goodReunion72hCount: number;
    readonly goodReunion72hPer100BotReplies: number;
  };
  readonly intervalDistribution: CueIntervalDistribution;
  readonly kuchiguse: KuchiguseMetrics;
  readonly perCue: readonly CueBaselineStats[];
  readonly ledgerEntriesObserved: number;
}

function normalizeForExactCompare(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}\p{Extended_Pictographic}\uFE0F]/gu, "")
    .trim();
}

function effectiveCharLength(text: string): number {
  return Array.from(normalizeForExactCompare(text)).length;
}

function isShortGreeting(sentence: string): boolean {
  const normalized = normalizeForExactCompare(sentence);
  if (normalized.length === 0) return true;
  if (SHORT_GREETING_EXEMPTIONS.has(normalized)) return true;
  // 常见短寒暄前缀（如“早安呀”“好的呢”）
  const strippedParticle = normalized.replace(/[呀啊呢啦吧嘛哦噢哈]+$/u, "");
  return SHORT_GREETING_EXEMPTIONS.has(strippedParticle);
}

/**
 * 按中英文句末标点与换行切分句子（零 Intl.Segmenter，纯确定性正则）。
 * 保留非空文本段，返回首句与尾句供 7 日口癖复读率统计。
 */
export function splitSentences(text: string): readonly string[] {
  const cleaned = text.trim();
  if (cleaned.length === 0) return [];
  const rawParts = cleaned
    .split(/(?:[。！？!?；;\r\n]+|\.(?:\s+|$))/u)
    .map((part) => part.trim())
    .filter((part) => effectiveCharLength(part) > 0);
  return rawParts;
}

function normalizeCueDefinitions(
  input: VoiceBaselineInput,
): {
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

function matchesCue(text: string, patterns: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return patterns.some((pattern) => lower.includes(pattern));
}

function roundMetric(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function computeMedian(sortedValues: readonly number[]): number | null {
  if (sortedValues.length === 0) return null;
  const mid = Math.floor(sortedValues.length / 2);
  if (sortedValues.length % 2 === 1) {
    return roundMetric(sortedValues[mid]!, 2);
  }
  return roundMetric(((sortedValues[mid - 1]! + sortedValues[mid]!) / 2), 2);
}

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
    list.sort((a, b) => (a.timestampMs - b.timestampMs) || (a.seq - b.seq));
  }

  let totalUserMessages = 0;
  let totalBotReplies = 0;

  const perCueMap = new Map<string, {
    litCount: number;
    unCount: number;
    badRepeat3hCount: number;
    goodReunion72hCount: number;
  }>();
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
        if (!isShortGreeting(opening) && effectiveCharLength(opening) >= KUCHIGUSE_MIN_EFFECTIVE_CHARS) {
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
        if (!isShortGreeting(closing) && effectiveCharLength(closing) >= KUCHIGUSE_MIN_EFFECTIVE_CHARS) {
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

  const sortedHours = allUnIntervalMs
    .map((ms) => ms / (60 * 60 * 1_000))
    .sort((a, b) => a - b);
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
      openingRepeatRate7d: openingEligibleCount === 0
        ? 0
        : roundMetric(openingRepeatedCount / openingEligibleCount, 4),
      closingEligibleCount,
      closingRepeatedCount,
      closingRepeatRate7d: closingEligibleCount === 0
        ? 0
        : roundMetric(closingRepeatedCount / closingEligibleCount, 4),
      topRepeatedOpenings: Object.freeze(topRepeated(repeatedOpeningCounts)),
      topRepeatedClosings: Object.freeze(topRepeated(repeatedClosingCounts)),
    }),
    perCue: Object.freeze(perCue),
    ledgerEntriesObserved: input.pragmaticsLedger?.length ?? 0,
  });
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(tableName) as { name?: string } | undefined;
  return row?.name === tableName;
}

/**
 * 直接从指定 SQLite 数据库（`chorus.db`）装载对话事件、最新画布、Priority 护栏与 `memory_pragmatics`。
 * 优先读取追加式 `domain_events`（USER_INPUT / BOT_SPOKE）；若仅存在记忆插件表则平滑回退读取 `memory_turns`。
 */
export function loadVoiceBaselineInputFromSqlite(
  dbPath: string,
  options: {
    readonly sessionId?: string;
    readonly cues?: readonly (string | VoiceCueDefinition)[];
  } = {},
): VoiceBaselineInput {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const events: VoiceBaselineTurnEvent[] = [];

    if (tableExists(db, "domain_events")) {
      const rows = (options.sessionId !== undefined
        ? db.prepare(`
            SELECT seq_id, session_id, event_type, payload_json, created_at
            FROM domain_events
            WHERE session_id = ? AND event_type IN ('USER_SPOKE', 'BOT_SPOKE')
            ORDER BY seq_id ASC
          `).all(options.sessionId)
        : db.prepare(`
            SELECT seq_id, session_id, event_type, payload_json, created_at
            FROM domain_events
            WHERE event_type IN ('USER_SPOKE', 'BOT_SPOKE')
            ORDER BY seq_id ASC
          `).all()) as Array<{
            seq_id: number;
            session_id: string;
            event_type: string;
            payload_json: string;
            created_at: string;
          }>;

      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
          const ts = Date.parse(String(parsed["timestamp"] ?? row.created_at));
          const timestampMs = Number.isFinite(ts) ? ts : row.seq_id * 1000;
          if (row.event_type === "USER_SPOKE" && typeof parsed["text"] === "string") {
            events.push({
              sessionId: row.session_id,
              seq: Number(row.seq_id),
              role: "user",
              text: parsed["text"],
              timestampMs,
            });
          } else if (row.event_type === "BOT_SPOKE" && typeof parsed["actualSpokenText"] === "string") {
            events.push({
              sessionId: row.session_id,
              seq: Number(row.seq_id),
              role: "bot",
              text: parsed["actualSpokenText"],
              timestampMs,
            });
          }
        } catch {
          // 跳过格式损坏的事件行，避免统计中断
        }
      }
    }

    if (events.length === 0 && tableExists(db, "memory_turns")) {
      const rows = (options.sessionId !== undefined
        ? db.prepare(`
            SELECT id, session_id, user_text, actual_bot_spoken_text, committed_at
            FROM memory_turns
            WHERE session_id = ?
            ORDER BY id ASC
          `).all(options.sessionId)
        : db.prepare(`
            SELECT id, session_id, user_text, actual_bot_spoken_text, committed_at
            FROM memory_turns
            ORDER BY id ASC
          `).all()) as Array<{
            id: number;
            session_id: string;
            user_text: string;
            actual_bot_spoken_text: string;
            committed_at: string;
          }>;

      for (const row of rows) {
        const ts = Date.parse(row.committed_at);
        const timestampMs = Number.isFinite(ts) ? ts : row.id * 1000;
        events.push(
          {
            sessionId: row.session_id,
            seq: Number(row.id) * 2 - 1,
            role: "user",
            text: row.user_text,
            timestampMs,
          },
          {
            sessionId: row.session_id,
            seq: Number(row.id) * 2,
            role: "bot",
            text: row.actual_bot_spoken_text,
            timestampMs: timestampMs + 1,
          },
        );
      }
    }

    const canvasMarkdownBySession: Record<string, string> = {};
    if (tableExists(db, "working_canvas_snapshots")) {
      const rows = db.prepare(`
        SELECT s.session_id, s.content_markdown
        FROM working_canvas_snapshots s
        INNER JOIN (
          SELECT session_id, MAX(canvas_version) AS max_ver
          FROM working_canvas_snapshots
          GROUP BY session_id
        ) latest
          ON s.session_id = latest.session_id AND s.canvas_version = latest.max_ver
      `).all() as Array<{ session_id: string; content_markdown: string }>;

      for (const row of rows) {
        if (options.sessionId !== undefined && row.session_id !== options.sessionId) continue;
        canvasMarkdownBySession[row.session_id] = row.content_markdown;
      }
    }

    const priorityRulesBySession: Record<string, string[]> = {};
    if (tableExists(db, "memory_priority_rules")) {
      const rows = db.prepare(`
        SELECT session_id, rule_text
        FROM memory_priority_rules
        WHERE active = 1
      `).all() as Array<{ session_id: string; rule_text: string }>;

      for (const row of rows) {
        if (options.sessionId !== undefined && row.session_id !== options.sessionId) continue;
        const list = priorityRulesBySession[row.session_id] ?? [];
        list.push(row.rule_text);
        priorityRulesBySession[row.session_id] = list;
      }
    }

    const pragmaticsLedger: PragmaticsLedgerSnapshot[] = [];
    if (tableExists(db, "memory_pragmatics")) {
      const rows = db.prepare(`
        SELECT session_id, cue_key, last_initiated_by, mention_timestamps_json
        FROM memory_pragmatics
      `).all() as Array<{
        session_id: string;
        cue_key: string;
        last_initiated_by: "user" | "bot" | null;
        mention_timestamps_json: string;
      }>;

      for (const row of rows) {
        if (options.sessionId !== undefined && row.session_id !== options.sessionId) continue;
        let count = 0;
        try {
          const parsed: unknown = JSON.parse(row.mention_timestamps_json);
          if (Array.isArray(parsed)) count = parsed.length;
        } catch {
          count = 0;
        }
        pragmaticsLedger.push({
          sessionId: row.session_id,
          cueKey: row.cue_key,
          mentionsInLast7d: count,
          ...(row.last_initiated_by !== null ? { lastInitiatedBy: row.last_initiated_by } : {}),
        });
      }
    }

    return {
      events,
      ...(options.cues !== undefined ? { cues: options.cues } : {}),
      canvasMarkdownBySession,
      priorityRulesBySession,
      pragmaticsLedger,
    };
  } finally {
    db.close();
  }
}

/** 从 JSON 文件加载冻结线索词表（支持 string[] 或 VoiceCueDefinition[] 或 { cues: [...] }）。 */
export function loadCueListFromJson(filePath: string): readonly (string | VoiceCueDefinition)[] {
  const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
  if (Array.isArray(parsed)) {
    return parsed as readonly (string | VoiceCueDefinition)[];
  }
  if (typeof parsed === "object" && parsed !== null && Array.isArray((parsed as Record<string, unknown>)["cues"])) {
    return (parsed as Record<string, unknown>)["cues"] as readonly (string | VoiceCueDefinition)[];
  }
  throw new TypeError(`Invalid cue list JSON format in ${filePath}`);
}

/** 渲染可读的 Markdown 基线摘要报告。 */
export function formatVoiceBaselineMarkdown(report: VoiceBaselineReport): string {
  const pct = (ratio: number): string => `${(ratio * 100).toFixed(1)}%`;
  const lines = [
    "# 语用健康度基线报告（voice_baseline）",
    "",
    `- 会话数：${report.totalSessions} ｜ 用户消息：${report.totalUserMessages} ｜ Bot 回复：${report.totalBotReplies}`,
    `- 监测线索词（${report.monitoredCues.length}）：${report.monitoredCues.join("、") || "（无）"}`,
    ...(report.excludedPriorityCues.length > 0
      ? [`- Priority 隔离豁免词（${report.excludedPriorityCues.length}）：${report.excludedPriorityCues.join("、")}`]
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
        (c) => `| ${c.cueKey} | ${c.litCount} | ${c.unCount} | ${c.badRepeat3hCount} | ${c.goodReunion72hCount} |`,
      ),
    );
  }

  return lines.join("\n");
}
