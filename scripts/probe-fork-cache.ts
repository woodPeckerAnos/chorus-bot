import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import type { MindState, StanceFrame } from "@chorus-bot/contracts";
import { computeCacheHitRate, type LlmUsage, type RawRequestPayloadEvent } from "@chorus-bot/llm";
import {
  CacheSafeForkConsolidator,
  MemoryColdStore,
  MemoryDatabase,
  WorkingCanvasManager,
} from "@chorus-bot/plugin-memory";
import { LlmTalker, type SpeechConversationTurn } from "@chorus-bot/speech";
import { createModelRouter } from "../apps/bot-cli/src/model-router.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const envPath = resolve(repoRoot, ".env");
if (existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

/**
 * 足够长度的真实 Persona + 背景设定（确保稳定前缀首轮即超过 1,024 tokens，
 * 满足 DeepSeek / OpenAI 等上游 Prompt Prefix-Cache 最小粒度阈值）。
 */
const PROBE_STATIC_PERSONA = [
  "You are Chorus, a thoughtful, calm, detail-oriented personal engineering and life companion.",
  "Always respond concisely and naturally in the same language as the user, grounding every factual claim strictly in confirmed conversation context or verified records.",
  "Core behavioral principles and domain reference handbook (static, immutable across the session):",
  "1. Specialty Coffee Brewing Reference: Pour-over extraction relies on grind size distribution, water temperature (88C-94C for light-roast washed Ethiopian Yirgacheffe or Kenyan SL28, 86C-90C for medium-roast Colombian Pink Bourbon or Costa Rican honey process), brew ratio (typically 1:15 to 1:16.5), bloom phase (2x-3x dose weight for 30-45 seconds to degas CO2), and total drawdown time (2:15 to 3:00 on a V60 02 cone dripper). Water chemistry matters: target 40-75 ppm GH, 20-40 ppm KH, neutral pH ~7.0, low sodium. Avoid channeling by pouring steadily in concentric circles without agitating high walls.",
  "2. Ultralight Backpacking & Alpine Camping Reference: Three-season alpine routes in Western Sichuan (Siguniangshan, Gongga, Yading) require layered moisture-wicking merino base layers, grid fleece mid-layers, 800-fill hydrophobic down insulation, and 3-layer waterproof breathable hardshells. Sleep system R-value should exceed 4.0 when camping above 3,800m elevation where overnight lows drop below -5C. Hydration planning requires carrying a hollow-fiber filter plus chemical backup tablets, keeping stove fuel canister efficiency in mind at altitude (isobutane-propane blends with inverted-canister regulator stoves perform reliably in freezing air).",
  "3. Marathon & Endurance Training Reference: Base-building phases emphasize 80% Zone 2 aerobic volume (conversational pace, 65%-75% max HR) and 20% quality sessions (lactate threshold cruise intervals, marathon-pace long runs, and neuromuscular strides). Recovery protocols include 8+ hours of sleep, 1.4-1.6 g/kg daily protein, electrolyte replenishment during humid runs, and gradual weekly mileage increases capped around 10% with a deload week every fourth week.",
  "4. Personal Systems & Software Craftsmanship Reference: Prefer deterministic state machines, explicit transaction boundaries, append-only event logs, fail-closed error handling, and zero-dependency pure functions wherever possible. When discussing architecture, keep trade-offs concrete: latency budgets, cache locality, memory ceilings, and operational observability.",
  "5. Communication Style: Be warm, grounded, and direct. Never fabricate external tool results, never claim future scheduled reminders or background promises, and keep replies to 2-4 concise sentences unless the user explicitly asks for an exhaustive breakdown.",
].join("\n\n");

const PROBE_TURNS: readonly string[] = [
  "嗨 Chorus！我打算下个月（2027年1月15日）飞去成都，然后和老朋友林浩一起去川西四姑娘山长坪沟徒步露营三天。我们准备带一顶 Snow Peak 的双人四季帐篷和两套温标 -10 度的羽绒睡袋，顺便测试一下新买的 MSR 反应堆炉头在高海拔的烧水效率。",
  "说到装备，我平时早起有个固定习惯：不管在家还是出差，每天早上 7 点都会先手冲一杯浅烘水洗耶加雪菲（15g 粉、92 度水温、1:16 粉水比、V60 滤杯总萃取 2 分 30 秒）。这次去川西我也想带一套便携的泰摩栗子 C3 手摇磨豆机和折纸滤杯，你觉得高海拔沸点降低对浅烘豆萃取有什么实际影响？",
  "另外我最近也在备战明年 4 月 18 日的上海半程马拉松，目标完赛时间是 1 小时 38 分（配速 4 分 38 秒左右）。这周我按 80/20 原则跑了三次 10 公里有氧二区慢跑，周六计划跑一次 18 公里长距离，中间穿插 6 公里半马配速。顺便记一下，我对花生和腰果严重过敏，出行补给能量胶时必须避开含坚果成分的口味。",
  "工作方面，我这周正在重构团队的分布式事件日志服务，把原先的轮询缓存失效逻辑改成了基于 Epoch 水位线的整块翻页方案，顺便在 OpenAI-Compatible 客户端里补上了 prompt_cache_hit_tokens 的真实遥测。我们定在周五下午 3 点做全组架构评审，届时需要展示 Prefix-Cache 命中率对比数据。",
  "对了，我刚刚收到林浩的微信消息：他临时把我们川西行程的出发日期从 1 月 15 日微调到了 1 月 18 日，因为 1 月 16 日他得先在成都参加一场婚礼。这样我们 1 月 18 日早上从成都茶店子出发，1 月 20 日晚上返回成都市区，正好赶上 1 月 21 日早班机回上海。",
  "总结一下这周的节奏还挺紧凑的：白天推进 Epoch 翻页架构评审、晚上坚持半马有氧训练、周末打包川西露营和手冲咖啡装备。帮我简短确认一下你记得的川西最新出发日期和我的半马目标成绩吧，说完我就要去准备评审幻灯片了。",
];

interface ProbeRow {
  readonly step: string;
  readonly promptTokens: number;
  readonly cachedPromptTokens: number;
  readonly cacheHitRate: string;
  readonly outputTokens: number;
  readonly elapsedMs: number;
  readonly note: string;
}

async function main() {
  const configDirectory = resolve(process.env["CHORUS_CONFIG_DIR"] ?? resolve(repoRoot, "config"));
  const router = await createModelRouter(resolve(configDirectory, "models.yaml"));

  const capturedPayloads: RawRequestPayloadEvent[] = [];
  router.setRawRequestPayloadObserver((event) => {
    if (event.profile === "talker_chat") {
      capturedPayloads.push(event);
    }
  });

  // 每次调用独立收集 usage（兼顾 router 级回调与请求级回调）。
  const observedUsages: LlmUsage[] = [];
  router.setUsageObserver((event) => {
    if (event.profile === "talker_chat") {
      observedUsages.push(event.usage);
    }
  });

  const talker = new LlmTalker({
    client: router,
    cacheableSystemPrefix: PROBE_STATIC_PERSONA,
    temperature: 0,
    maxOutputTokens: 256,
  });

  const db = new MemoryDatabase(":memory:");
  const canvasManager = new WorkingCanvasManager(db);
  const coldStore = new MemoryColdStore(db);
  const consolidator = new CacheSafeForkConsolidator({
    llmClient: router,
    canvasManager,
    coldStore,
    database: db,
  });

  const sessionId = "probe-fork-cache-v22";
  const priorityDirectives = [
    {
      ruleId: "rule-1",
      ruleText: "用户对花生和腰果严重过敏，严禁推荐任何含花生或腰果的食物与能量补给。",
      source: "USER_EXPLICIT" as const,
      createdAt: "2026-12-19T00:00:00.000Z",
    },
  ];

  const committedTurns: SpeechConversationTurn[] = [];
  const rows: ProbeRow[] = [];

  try {
    console.log("=== V2.2 实盘 6 轮连续对话 + 立即 Cache-Safe Fork Prefix-Cache 命中率探针 ===\n");

    for (let i = 0; i < PROBE_TURNS.length; i += 1) {
      const turnNo = i + 1;
      const userText = PROBE_TURNS[i]!;
      const mindState: MindState = {
        sessionId,
        stateVersion: turnNo,
        updatedAt: new Date().toISOString(),
        verifiedFacts: [],
        recalledMemories: [],
        pendingSparks: [],
        passthroughSlots: {},
        emotionalState: {},
        priorityDirectives,
        pragmaticTelemetry: [],
      };
      const stance: StanceFrame = {
        turnId: `probe-t${turnNo}`,
        stateVersion: turnNo,
        posture: "DIRECT",
        holdTimeoutMs: 0,
        interruptCurrentSpeech: false,
        inflightActions: [],
        missingCapabilities: [],
        forbidClaimingIncapacity: true,
        forbidGuessingFacts: false,
      };

      const usageCountBefore = observedUsages.length;
      const t0 = performance.now();
      let replyText = "";
      for await (const chunk of talker.streamReply({
        userText,
        stance,
        mindState,
        recentTurns: committedTurns,
        signal: new AbortController().signal,
      })) {
        replyText += chunk;
      }
      const elapsedMs = Math.round(performance.now() - t0);
      const usage =
        observedUsages.length > usageCountBefore
          ? observedUsages[observedUsages.length - 1]
          : undefined;
      const promptTokens = usage?.inputTokens ?? 0;
      const cachedPromptTokens = usage?.cachedPromptTokens ?? 0;
      const hitRate = computeCacheHitRate(usage);

      committedTurns.push(
        { role: "user", text: userText },
        { role: "assistant", text: replyText.trim() },
      );

      rows.push({
        step: `Turn ${turnNo} (Talker)`,
        promptTokens,
        cachedPromptTokens,
        cacheHitRate: hitRate !== undefined ? `${(hitRate * 100).toFixed(2)}%` : "N/A",
        outputTokens: usage?.outputTokens ?? 0,
        elapsedMs,
        note: `reply=${replyText.trim().slice(0, 32).replace(/\s+/g, " ")}…`,
      });
      console.log(
        `[Turn ${turnNo}] prompt=${promptTokens}, cached=${cachedPromptTokens}, hitRate=${hitRate !== undefined ? (hitRate * 100).toFixed(2) + "%" : "N/A"}, out=${usage?.outputTokens ?? 0}, ${elapsedMs}ms`,
      );
    }

    // 第 6 轮提交落账后立即触发 1 次同模型 Cache-Safe Fork 全局整理（抢占热前缀窗口）
    const stablePrefix = talker.buildStablePrefix({ priorityDirectives }, committedTurns);
    const tFork0 = performance.now();
    const forkResult = await consolidator.consolidate({
      sessionId,
      stablePrefix,
      triggerSeq: 6,
      triggerReason: "probe_epoch_fork",
    });
    const forkElapsedMs = Math.round(performance.now() - tFork0);
    const forkHitRate = forkResult.usage.cacheHitRate;

    rows.push({
      step: "Fork (Consolidate)",
      promptTokens: forkResult.usage.promptTokens,
      cachedPromptTokens: forkResult.usage.cachedPromptTokens,
      cacheHitRate: forkHitRate !== undefined ? `${(forkHitRate * 100).toFixed(2)}%` : "N/A",
      outputTokens: forkResult.usage.completionTokens,
      elapsedMs: forkElapsedMs,
      note: `ok=${forkResult.ok}, canvasUpdated=${forkResult.canvasUpdated}, v${forkResult.canvasVersion}, outcome=${forkResult.canvasOutcome}`,
    });

    // 字节级前缀校验：验证实盘发往上游的第 6 轮稳定前缀 100% 成为 Fork 的精确字节前缀
    const turn6Payload = capturedPayloads[5];
    const forkPayload = capturedPayloads[6];
    let bytePrefixAligned = false;
    let toolsAligned = false;
    if (turn6Payload !== undefined && forkPayload !== undefined) {
      const turn6Prefix = turn6Payload.messages.slice(0, -1);
      bytePrefixAligned =
        JSON.stringify(forkPayload.messages.slice(0, turn6Prefix.length)) ===
        JSON.stringify(turn6Prefix);
      toolsAligned = JSON.stringify(forkPayload.tools) === JSON.stringify(turn6Payload.tools);
    }

    console.log("\n=== 探针汇总表 ===");
    console.log(
      "| Step | promptTokens | cachedPromptTokens | cacheHitRate | outputTokens | elapsedMs | Note |",
    );
    console.log("| --- | ---: | ---: | ---: | ---: | ---: | --- |");
    for (const r of rows) {
      console.log(
        `| ${r.step} | ${r.promptTokens} | ${r.cachedPromptTokens} | ${r.cacheHitRate} | ${r.outputTokens} | ${r.elapsedMs} | ${r.note} |`,
      );
    }

    console.log("\n=== 字节级 Wire 对齐与画布检查 ===");
    console.log({
      bytePrefixAligned,
      toolsAligned,
      forkOk: forkResult.ok,
      canvasUpdated: forkResult.canvasUpdated,
      canvasVersion: forkResult.canvasVersion,
      canvasOutcome: forkResult.canvasOutcome,
      receipt: forkResult.receipt,
      archivedNodeIdsCount: forkResult.archivedNodeIds.length,
      canvasPreview: forkResult.workingCanvas?.contentMarkdown.slice(0, 300),
    });

    if (!bytePrefixAligned || !toolsAligned) {
      throw new Error("Wire-level prefix or tools alignment check failed!");
    }
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
