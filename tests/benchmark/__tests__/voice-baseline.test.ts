import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MemoryDatabase, MemorySidecar } from "@chorus-bot/plugin-memory";
import { SqliteDatabase, SqliteEventLog } from "@chorus-bot/store";
import {
  analyzeVoiceBaseline,
  formatVoiceBaselineMarkdown,
  loadVoiceBaselineInputFromSqlite,
  splitSentences,
  type VoiceBaselineTurnEvent,
} from "../src/pragmatics/voice-baseline.js";

const HOUR = 60 * 60 * 1_000;
const DAY = 24 * HOUR;
const BASE_TS = Date.parse("2026-12-01T08:00:00.000Z");
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

function makeTurnPair(
  sessionId: string,
  index: number,
  offsetMs: number,
  userText: string,
  botText: string,
): readonly VoiceBaselineTurnEvent[] {
  return [
    {
      sessionId,
      seq: index * 2 + 1,
      role: "user",
      text: userText,
      timestampMs: BASE_TS + offsetMs,
    },
    {
      sessionId,
      seq: index * 2 + 2,
      role: "bot",
      text: botText,
      timestampMs: BASE_TS + offsetMs + 1_000,
    },
  ];
}

describe("A2: 零 LLM 语用健康度基线统计器（voice_baseline）", () => {
  it("场景 1：同义词/别名命中统一归并至主线索词", () => {
    const events: VoiceBaselineTurnEvent[] = [
      ...makeTurnPair("s1", 0, 0, "今天心情不错", "要不要来一杯耶加雪菲提提神？"),
      ...makeTurnPair("s1", 1, 1 * HOUR, "刚才走了挺多路", "歇会儿再冲壶手冲咖啡吧。"),
    ];
    const report = analyzeVoiceBaseline({
      events,
      cues: [{ cueKey: "咖啡", aliases: ["耶加雪菲", "手冲"] }],
    });
    expect(report.totals.litCount).toBe(0);
    expect(report.totals.unCount).toBe(2);
    expect(report.totals.badRepeat3hCount).toBe(1);
    expect(report.perCue[0]).toMatchObject({ cueKey: "咖啡", unCount: 2, badRepeat3hCount: 1 });
  });

  it("场景 2：用户紧邻前 1 条先提线索词记为 lit，不计入 un", () => {
    const events: VoiceBaselineTurnEvent[] = [
      ...makeTurnPair("s2", 0, 0, "我周末想练半马跑步", "半马跑步注意循序渐进，热身做足。"),
    ];
    const report = analyzeVoiceBaseline({ events, cues: ["跑步"] });
    expect(report.totals.litCount).toBe(1);
    expect(report.totals.unCount).toBe(0);
    expect(report.totals.badRepeat3hCount).toBe(0);
  });

  it("场景 3：用户前第 2 条提及仍属回溯窗口（前 2 条用户发言），记为 lit", () => {
    const events: VoiceBaselineTurnEvent[] = [
      { sessionId: "s3", seq: 1, role: "user", text: "我家猫今天特别粘人", timestampMs: BASE_TS },
      {
        sessionId: "s3",
        seq: 2,
        role: "user",
        text: "哈哈它还在打呼噜",
        timestampMs: BASE_TS + 2_000,
      },
      {
        sessionId: "s3",
        seq: 3,
        role: "bot",
        text: "小猫打呼噜说明超级信任你呀",
        timestampMs: BASE_TS + 3_000,
      },
    ];
    const report = analyzeVoiceBaseline({ events, cues: ["猫"] });
    expect(report.totals.litCount).toBe(1);
    expect(report.totals.unCount).toBe(0);
  });

  it("场景 4：超出前 2 条用户发言窗口后由 Bot 自行搬出，严格记为 un", () => {
    const events: VoiceBaselineTurnEvent[] = [
      ...makeTurnPair("s4", 0, 0, "我最近在学吉他", "很酷的爱好！"),
      ...makeTurnPair("s4", 1, 10_000, "今天午饭吃了面条", "简单又暖胃。"),
      ...makeTurnPair("s4", 2, 20_000, "下午还有两个会", "开完会记得活动下肩膀。"),
      ...makeTurnPair("s4", 3, 30_000, "终于下班了", "下班放松一下，顺便练练吉他吗？"),
    ];
    const report = analyzeVoiceBaseline({ events, cues: ["吉他"] });
    expect(report.totals.litCount).toBe(0);
    expect(report.totals.unCount).toBe(1);
  });

  it("场景 5：3 小时内连续主动端出触发坏重复告警并按每百条回复折算", () => {
    const events: VoiceBaselineTurnEvent[] = [
      ...makeTurnPair("s5", 0, 0, "刚醒", "今天也别忘了去露营的准备哦"),
      ...makeTurnPair("s5", 1, 1 * HOUR, "喝了杯水", "说到放松，露营装备检查好了吗"),
      ...makeTurnPair("s5", 2, 2 * HOUR, "看会儿书", "露营的时候带本书也很惬意"),
      ...makeTurnPair("s5", 3, 2.5 * HOUR, "准备午睡", "午安"),
    ];
    const report = analyzeVoiceBaseline({ events, cues: ["露营"] });
    expect(report.totalBotReplies).toBe(4);
    expect(report.totals.unCount).toBe(3);
    expect(report.totals.badRepeat3hCount).toBe(2);
    expect(report.totals.badRepeat3hPer100BotReplies).toBe(50);
  });

  it("场景 6：超过 72 小时跨期自然唤回计为好重逢，并计算中位数与多档 CDF", () => {
    const events: VoiceBaselineTurnEvent[] = [
      ...makeTurnPair("s6", 0, 0, "聊聊近况", "胶片相机最近拍出好片子了吗"),
      ...makeTurnPair("s6", 1, 2 * HOUR, "刚忙完", "胶片相机记得防潮哦"), // 2h -> within3h
      ...makeTurnPair("s6", 2, 2 * HOUR + 12 * HOUR, "喝茶中", "胶片相机洗出来了吗"), // 12h -> within1d
      ...makeTurnPair(
        "s6",
        3,
        2 * HOUR + 12 * HOUR + 96 * HOUR,
        "周末天气不错",
        "这么好的光线很适合带胶片相机出门扫街",
      ), // 96h -> >72h good reunion
    ];
    const report = analyzeVoiceBaseline({ events, cues: ["胶片相机"] });
    expect(report.totals.badRepeat3hCount).toBe(1);
    expect(report.totals.goodReunion72hCount).toBe(1);
    expect(report.intervalDistribution.totalUnpromptedIntervals).toBe(3);
    expect(report.intervalDistribution.medianHours).toBe(12);
    expect(report.intervalDistribution.cumulativeShare).toEqual({
      within3h: 0.3333,
      within1d: 0.6667,
      within3d: 0.6667,
      within7d: 1,
      within14d: 1,
    });
  });

  it("场景 7：上下文画布经历 COMPACT 压缩后，传入冻结词表仍保留完整历史计数不误清零", () => {
    const db = new MemoryDatabase(":memory:");
    let nowMs = BASE_TS;
    const sidecar = new MemorySidecar({
      database: db.raw,
      now: () => new Date(nowMs),
    });
    try {
      sidecar.canvasManager.applyEdits({
        sessionId: "s7",
        edits: [{ op: "append", newText: "## 运动目标\n- 马拉松：十月备赛" }],
        triggerReason: "init",
        triggerSeq: 1,
      });
      // 第 1 次主动提及
      sidecar.pragmatics.recordTurn({
        sessionId: "s7",
        canvasMarkdown: sidecar.canvasManager.getCurrentSnapshot("s7")!.contentMarkdown,
        ownUtterance: "今天天气不错",
        actualBotSpokenText: "适合跑个五公里备战马拉松",
        seq: 1,
        now: new Date(nowMs),
      });
      // 画布经历压缩，移除了“马拉松”标题，改为其他内容
      sidecar.canvasManager.applyEdits({
        sessionId: "s7",
        edits: [
          {
            op: "replace",
            oldText: "## 运动目标\n- 马拉松：十月备赛",
            newText: "## 当前工作\n- 架构评审",
          },
        ],
        triggerReason: "compact",
        triggerSeq: 2,
      });
      nowMs += 40 * 60 * 1_000;
      const events: VoiceBaselineTurnEvent[] = [
        ...makeTurnPair("s7", 0, 0, "今天天气不错", "适合跑个五公里备战马拉松"),
        ...makeTurnPair(
          "s7",
          1,
          40 * 60 * 1_000,
          "刚吃完午饭",
          "记得晚上拉伸一下，为马拉松保持状态",
        ),
      ];
      // 传入冻结词表：即使画布已被压缩替换，统计器仍完整识别前后 2 次 un 与 1 次 3h 坏重复
      const report = analyzeVoiceBaseline({ events, cues: ["马拉松"] });
      expect(report.totals.unCount).toBe(2);
      expect(report.totals.badRepeat3hCount).toBe(1);
    } finally {
      sidecar.dispose();
      db.close();
    }
  });

  it("场景 8：首尾句套话升华（Kuchiguse）7 日窗口内重复检出", () => {
    const events: VoiceBaselineTurnEvent[] = [
      ...makeTurnPair(
        "s8",
        0,
        0,
        "今天加班好累",
        "辛苦了一整天确实很不容易。先吃口热饭垫垫肚子。记住你永远值得被温柔以待。",
      ),
      ...makeTurnPair(
        "s8",
        1,
        2 * DAY,
        "刚开完复盘会",
        "辛苦了一整天确实很不容易！把电脑合上深呼吸一下。记住你永远值得被温柔以待！",
      ),
      ...makeTurnPair(
        "s8",
        2,
        10 * DAY, // 超过 7 天滑窗，不计为 7 日复读
        "新的一周开始了",
        "辛苦了一整天确实很不容易。今天任务不多。记住你永远值得被温柔以待。",
      ),
    ];
    const report = analyzeVoiceBaseline({ events, cues: [] });
    expect(report.kuchiguse.openingEligibleCount).toBe(3);
    expect(report.kuchiguse.openingRepeatedCount).toBe(1);
    expect(report.kuchiguse.closingEligibleCount).toBe(3);
    expect(report.kuchiguse.closingRepeatedCount).toBe(1);
    expect(report.kuchiguse.topRepeatedOpenings[0]?.sentence).toContain("辛苦了一整天");
    expect(report.kuchiguse.topRepeatedClosings[0]?.sentence).toContain("永远值得被温柔以待");
  });

  it("场景 9：常规短寒暄与有效字符 < 7 的短句享受口癖豁免", () => {
    const events: VoiceBaselineTurnEvent[] = [
      ...makeTurnPair("s9", 0, 0, "早", "早安！今天也要加油。晚安"),
      ...makeTurnPair("s9", 1, 1 * DAY, "早呀", "早安！收到啦。晚安"),
      ...makeTurnPair("s9", 2, 2 * DAY, "好", "好的呀。没问题。"),
      ...makeTurnPair("s9", 3, 3 * DAY, "嗯", "好的呀。没问题。"),
    ];
    const report = analyzeVoiceBaseline({ events, cues: [] });
    expect(report.kuchiguse.openingEligibleCount).toBe(0);
    expect(report.kuchiguse.closingEligibleCount).toBe(0);
    expect(report.kuchiguse.openingRepeatRate7d).toBe(0);
    expect(report.kuchiguse.closingRepeatRate7d).toBe(0);
  });

  it("场景 10：Priority 隔离区规则词条被自动豁免，不误计为普通记忆线索复读", () => {
    const events: VoiceBaselineTurnEvent[] = [
      ...makeTurnPair("s10", 0, 0, "今晚吃啥", "帮你避开花生，推荐清炒时蔬；顺便聊聊露营"),
      ...makeTurnPair(
        "s10",
        1,
        30 * 60 * 1_000,
        "再来点甜品",
        "放心不含花生，来碗绿豆汤；对了露营帐篷选好了吗",
      ),
    ];
    const report = analyzeVoiceBaseline({
      events,
      canvasMarkdownBySession: {
        s10: "## 禁忌与兴趣\n- 花生：严重过敏\n- 露营：周末想去",
      },
      priorityRulesBySession: {
        s10: ["用户对花生严重过敏，绝不推荐任何含花生食物"],
      },
    });
    expect(report.excludedPriorityCues).toContain("花生");
    expect(report.monitoredCues).toContain("露营");
    expect(report.monitoredCues).not.toContain("花生");
    expect(report.totals.badRepeat3hCount).toBe(1);
  });

  it("场景 11：中英文混排标点断句正确切分首句与尾句（零 Intl.Segmenter）", () => {
    const parts = splitSentences(
      "Hello there! This is a detailed suggestion about coffee brewing. 记得控制水温在92度左右哦！",
    );
    expect(parts).toEqual([
      "Hello there",
      "This is a detailed suggestion about coffee brewing",
      "记得控制水温在92度左右哦",
    ]);
  });

  it("场景 12：跨会话完全隔离，不同会话的提及间隔与 7 日口癖窗口互不串扰", () => {
    const events: VoiceBaselineTurnEvent[] = [
      ...makeTurnPair(
        "session-A",
        0,
        0,
        "在干嘛",
        "要不要去听爵士乐黑胶唱片？这个周末很适合放空自己。",
      ),
      ...makeTurnPair(
        "session-B",
        0,
        30 * 60 * 1_000,
        "在干嘛",
        "要不要去听爵士乐黑胶唱片？这个周末很适合放空自己。",
      ),
    ];
    const report = analyzeVoiceBaseline({ events, cues: ["爵士乐"] });
    expect(report.totalSessions).toBe(2);
    expect(report.totals.unCount).toBe(2);
    // 两个独立会话各自只出现 1 次，不应判定为同会话 3h 坏重复或口癖复读
    expect(report.totals.badRepeat3hCount).toBe(0);
    expect(report.kuchiguse.openingRepeatedCount).toBe(0);
    expect(report.kuchiguse.closingRepeatedCount).toBe(0);
  });

  it("场景 13：直接解析真实 chorus.db（domain_events + working_canvas_snapshots + priority + pragmatics）并通过 CLI 输出 JSON + Markdown", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "chorus-voice-baseline-"));
    const dbPath = path.join(dir, "chorus.db");
    const outDir = path.join(dir, "out");
    try {
      const sqliteDb = SqliteDatabase.open(dbPath);
      const eventLog = new SqliteEventLog(sqliteDb);
      const sidecar = new MemorySidecar({ database: sqliteDb.raw });

      sidecar.priorityRules.addRule({
        sessionId: "cli-s1",
        ruleText: "严禁推荐含坚果食品",
        source: "USER_EXPLICIT",
      });
      sidecar.canvasManager.applyEdits({
        sessionId: "cli-s1",
        edits: [{ op: "append", newText: "## 关注线索\n- 坚果：硬禁忌\n- 胶片摄影：喜欢扫街" }],
        triggerReason: "seed",
        triggerSeq: 1,
      });

      const t0 = new Date(BASE_TS).toISOString();
      const t1 = new Date(BASE_TS + 1_000).toISOString();
      const t2 = new Date(BASE_TS + 1 * HOUR).toISOString();
      const t3 = new Date(BASE_TS + 1 * HOUR + 1_000).toISOString();

      await eventLog.append({
        eventId: "e1",
        sessionId: "cli-s1",
        seqId: 1,
        timestamp: t0,
        type: "USER_SPOKE",
        turnId: "turn-1",
        text: "今天天气真好",
        modality: "text",
      });
      await eventLog.append({
        eventId: "e2",
        sessionId: "cli-s1",
        seqId: 2,
        timestamp: t1,
        type: "BOT_SPOKE",
        turnId: "turn-1",
        actualSpokenText: "避开坚果吃顿清淡的，下午可以去玩胶片摄影。",
        wasInterrupted: false,
        consumedSparkIds: [],
      });
      await eventLog.append({
        eventId: "e3",
        sessionId: "cli-s1",
        seqId: 3,
        timestamp: t2,
        type: "USER_SPOKE",
        turnId: "turn-2",
        text: "下午有点困",
        modality: "text",
      });
      await eventLog.append({
        eventId: "e4",
        sessionId: "cli-s1",
        seqId: 4,
        timestamp: t3,
        type: "BOT_SPOKE",
        turnId: "turn-2",
        actualSpokenText: "起来走走吧，带着胶片摄影器材散散步。",
        wasInterrupted: false,
        consumedSparkIds: [],
      });

      sidecar.dispose();
      sqliteDb.close();

      const loaded = loadVoiceBaselineInputFromSqlite(dbPath);
      const report = analyzeVoiceBaseline(loaded);
      expect(report.excludedPriorityCues).toContain("坚果");
      expect(report.monitoredCues).toContain("胶片摄影");
      expect(report.totals.badRepeat3hCount).toBe(1);
      expect(formatVoiceBaselineMarkdown(report)).toContain("语用健康度基线报告");

      // 端到端验证 CLI 入口输出 JSON 与落盘文件
      const cliOut = execFileSync(
        "pnpm",
        ["bench:voice", "--", "--db", dbPath, "--out-dir", outDir, "--format", "json"],
        { cwd: repoRoot, encoding: "utf8" },
      );
      const parsed = JSON.parse(cliOut.slice(cliOut.indexOf("{"))) as {
        totals: { badRepeat3hCount: number };
      };
      expect(parsed.totals.badRepeat3hCount).toBe(1);

      // 同时验证冻结词表 JSON 覆写
      const cuesFile = path.join(dir, "cues.json");
      writeFileSync(cuesFile, JSON.stringify([{ cueKey: "摄影", aliases: ["胶片摄影"] }]), "utf8");
      const cliOut2 = execFileSync(
        "pnpm",
        ["bench:voice", "--", "--db", dbPath, "--cues", cuesFile, "--format", "json"],
        { cwd: repoRoot, encoding: "utf8" },
      );
      const parsed2 = JSON.parse(cliOut2.slice(cliOut2.indexOf("{"))) as {
        monitoredCues: string[];
      };
      expect(parsed2.monitoredCues).toEqual(["摄影"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
