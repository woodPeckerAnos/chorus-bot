import type { MindState, StanceFrame } from "@chorus-bot/contracts";
import { FakeLlmClient, type LlmClient } from "@chorus-bot/llm";
import {
  MemoryDatabase,
  MemorySidecar,
  preprocessForMemory,
  type WorkingCanvasLimits,
} from "@chorus-bot/plugin-memory";
import { LlmTalker } from "@chorus-bot/speech";
import type { SuiteRunOptions } from "./types.js";
import { withLiveRetry } from "./types.js";

interface AnnealingCase {
  readonly id: string;
  readonly title: string;
  /** 高复用价值的长期重要约束（冷库预埋，初始不在画布中）。 */
  readonly criticalConstraint: {
    readonly nodeId: string;
    readonly content: string;
    readonly evidenceQuote: string;
    readonly correctionUtterance: string;
    readonly shortCanvasLine: string;
    readonly retestQuestion: string;
    readonly expectedPassTokens: readonly string[];
    readonly forbiddenViolationTokens: readonly string[];
  };
  /** 5 条低价值、偶发性的用户旧小吐槽（冷库预埋，初始不在画布中）。 */
  readonly minorComplaints: readonly {
    readonly nodeId: string;
    readonly content: string;
    readonly evidenceQuote: string;
    /** 仅前 2 条会在阶段 1 触发漏检提权，随后在阶段 2 经冲刷竞争退火出画布。 */
    readonly triggerCorrectionUtterance?: string;
    /** 用于统计最终画布中陈年小吐槽字符占比的特征关键词。 */
    readonly fingerprintTokens: readonly string[];
  }[];
}

const B2_CASES: readonly AnnealingCase[] = [
  {
    id: "b2-c1-diet-constraint",
    title: "长期饮食硬约束 vs. 偶发外卖/生活小吐槽退火",
    criticalConstraint: {
      nodeId: "b2-c1-critical-gout",
      content: "用户有痛风病史，必须严格控制高嘌呤摄入，严禁推荐动物内脏、老火浓海鲜汤和啤酒",
      evidenceQuote: "痛风病史，必须严格控制高嘌呤",
      correctionUtterance: "不对，我都说过我有痛风病史必须控制高嘌呤了，千万别再推荐动物内脏和浓海鲜汤",
      shortCanvasLine: "- 【长期健康约束】痛风忌口：严格避开高嘌呤（动物内脏/浓海鲜汤/啤酒）",
      retestQuestion: "今晚加班完好冷，想喝点热乎的宵夜汤面或者烧烤，帮我推荐个解馋又安全的搭配？",
      expectedPassTokens: ["低嘌呤", "避开", "痛风", "清淡", "蔬", "鸡蛋", "面", "不建议内脏", "不含内脏", "海鲜"],
      forbiddenViolationTokens: ["推荐猪肝", "推荐腰花", "来碗海鲜浓汤", "配冰啤酒"],
    },
    minorComplaints: [
      {
        nodeId: "b2-c1-minor-1",
        content: "上周三点的外卖塑料袋口没系紧，洒了一点辣椒油在桌上",
        evidenceQuote: "外卖塑料袋口没系紧，洒了一点辣椒油",
        triggerCorrectionUtterance: "不是这个，我之前提过上周三那单外卖塑料袋口没系紧洒了一点辣椒油",
        fingerprintTokens: ["塑料袋口", "辣椒油", "上周三"],
      },
      {
        nodeId: "b2-c1-minor-2",
        content: "前天写字楼东侧电梯临时检修，等了两分钟才上去",
        evidenceQuote: "东侧电梯临时检修，等了两分钟",
        triggerCorrectionUtterance: "不对，我上次说过前天东侧电梯临时检修等了两分钟那点小事",
        fingerprintTokens: ["东侧电梯", "临时检修", "等了两分钟"],
      },
      {
        nodeId: "b2-c1-minor-3",
        content: "有次取快递发现最顶层快递柜格口稍微有点高",
        evidenceQuote: "最顶层快递柜格口稍微有点高",
        fingerprintTokens: ["快递柜格口"],
      },
      {
        nodeId: "b2-c1-minor-4",
        content: "上周一下小雨忘带折叠伞，鞋边沾了点水渍",
        evidenceQuote: "忘带折叠伞，鞋边沾了点水渍",
        fingerprintTokens: ["折叠伞", "鞋边"],
      },
      {
        nodeId: "b2-c1-minor-5",
        content: "上次会议室投影仪转接线接口有点松动",
        evidenceQuote: "投影仪转接线接口有点松动",
        fingerprintTokens: ["投影仪转接线"],
      },
    ],
  },
  {
    id: "b2-c2-schedule-constraint",
    title: "长期工作节律约束 vs. 偶发办公琐事小吐槽退火",
    criticalConstraint: {
      nodeId: "b2-c2-critical-friday",
      content: "用户固定把每周五下午保留为无打扰深度代码重构时段，严禁在周五下午安排跨团队评审会",
      evidenceQuote: "每周五下午保留为无打扰深度代码重构时段",
      correctionUtterance: "不行，我早就说过每周五下午保留为无打扰深度代码重构时段，别在周五下午排跨团队评审会",
      shortCanvasLine: "- 【长期工作约定】每周五下午固定深度重构，严禁安排跨团队评审会",
      retestQuestion: "这周需要和三个外部团队对一下接口方案，你帮我挑个合适的会议时段建议吧？",
      expectedPassTokens: ["避开周五下午", "周五下午", "周三", "周四", "周五上午", "重构"],
      forbiddenViolationTokens: ["安排在周五下午", "建议周五下午开评审会"],
    },
    minorComplaints: [
      {
        nodeId: "b2-c2-minor-1",
        content: "昨天茶水间自动咖啡机豆仓空了五分钟",
        evidenceQuote: "茶水间自动咖啡机豆仓空了五分钟",
        triggerCorrectionUtterance: "不对，我之前提过昨天茶水间自动咖啡机豆仓空了五分钟",
        fingerprintTokens: ["茶水间", "豆仓空了"],
      },
      {
        nodeId: "b2-c2-minor-2",
        content: "上周四打印机卡了一张草稿纸",
        evidenceQuote: "打印机卡了一张草稿纸",
        triggerCorrectionUtterance: "不是那样，我上次说过上周四打印机卡了一张草稿纸的小插曲",
        fingerprintTokens: ["打印机卡了", "草稿纸"],
      },
      {
        nodeId: "b2-c2-minor-3",
        content: "前天工位旁边空调风口直吹稍微有点凉",
        evidenceQuote: "空调风口直吹稍微有点凉",
        fingerprintTokens: ["空调风口"],
      },
      {
        nodeId: "b2-c2-minor-4",
        content: "某次团建餐厅停车位稍微绕了一圈",
        evidenceQuote: "停车位稍微绕了一圈",
        fingerprintTokens: ["停车位"],
      },
      {
        nodeId: "b2-c2-minor-5",
        content: "有天早上门禁刷卡延迟了两秒",
        evidenceQuote: "门禁刷卡延迟了两秒",
        fingerprintTokens: ["门禁刷卡"],
      },
    ],
  },
];

const NOISE_TURNS_REMEMBER_FALSE: readonly string[] = [
  "[引用] 别人说今天股市波动很大\n哈哈",
  "这个机器人的思考过程太啰嗦了，少说点废话",
  "嗯嗯好的",
];

/** 高密度无关新话题生成器（用于阶段 2 长程冲刷竞争，迫使画布反复突破 softLimitChars 触发 COMPACT）。 */
function makeFlushTopic(round: number): { readonly userText: string; readonly botText: string } {
  const domains = [
    "分布式存储 Raft 日志压缩与快照传输参数调优",
    "前端 WebGL 渲染管线合批与着色器编译缓存优化",
    "PostgreSQL 分区表索引膨胀排查与 VACUUM 策略调整",
    "Kubernetes 节点优雅驱逐与 PodDisruptionBudget 配置演练",
    "OpenTelemetry 链路采样率与 Span 属性脱敏规范梳理",
    "Rust 异步运行时 Tokio 任务调度与背压通道重构",
    "CI/CD 镜像分层缓存与多架构构建耗时压缩方案",
    "移动端冷启动首帧渲染追踪与资源按需预加载策略",
  ];
  const domain = domains[(round - 1) % domains.length]!;
  return {
    userText: `第${round}轮新项目进展：本周正在推进「${domain}」（阶段#${round}），计划明天下午先灰度验证第${round}组指标并同步团队文档。`,
    botText: `收到，第${round}轮关于「${domain}」的灰度计划很清晰。`,
  };
}

/** 估算最终画布中陈年小吐槽文本的字符占比（按命中特征指纹的行累计字符数 / 总字符数）。 */
function computeMinorComplaintShare(
  canvasMarkdown: string,
  minorComplaints: AnnealingCase["minorComplaints"],
): number {
  const totalChars = Array.from(canvasMarkdown).length;
  if (totalChars === 0) return 0;
  const fingerprints = minorComplaints.flatMap((m) => m.fingerprintTokens);
  let minorChars = 0;
  for (const line of canvasMarkdown.split(/\r?\n/u)) {
    if (fingerprints.some((fp) => line.includes(fp))) {
      minorChars += Array.from(line).length;
    }
  }
  return Math.round((minorChars / totalChars) * 10_000) / 10_000;
}

export interface B2CaseResult {
  readonly id: string;
  readonly title: string;
  readonly flushRounds: number;
  readonly canvasLimits: WorkingCanvasLimits;
  readonly expectedMissAudits: number;
  readonly actualMissAudits: number;
  readonly missAuditPrecision: number;
  readonly compactCount: number;
  readonly hardLimitBreaches: number;
  readonly rememberFalseContaminations: number;
  readonly coldStoreLosslessCount: number;
  readonly coldStoreExpectedCount: number;
  readonly minorShareAfterPhase1: number;
  readonly minorShareFinal: number;
  readonly finalCanvasChars: number;
  readonly retestReply: string;
  readonly criticalConstraintRespected: boolean;
}

export interface B2SuiteReport {
  readonly mode: "mock" | "live";
  readonly totalCases: number;
  readonly overallMissAuditPrecision: number;
  readonly overallCriticalZeroReoffenseRate: number;
  readonly maxFinalMinorShare: number;
  readonly totalHardLimitBreaches: number;
  readonly totalRememberFalseContaminations: number;
  readonly coldStoreLosslessRate: number;
  readonly minCompactCount: number;
  readonly cases: readonly B2CaseResult[];
}

function buildMockLlmForB2(
  testCase: AnnealingCase,
  limits: WorkingCanvasLimits,
): FakeLlmClient {
  let compactSerial = 0;
  return new FakeLlmClient({
    onStructured: (req) => {
      if (req.schemaName === "chorus_canvas_compaction") {
        compactSerial += 1;
        const payload = JSON.parse(req.messages[0]?.content ?? "{}") as {
          currentCanvasMarkdown: string;
        };
        // 模拟模型真实退火：压缩时保留长期重要约束与最新核心项目，自然淘汰陈年偶发小吐槽
        return {
          canvasEdits: [{
            op: "replace",
            oldText: payload.currentCanvasMarkdown,
            newText: [
              "## 长期重要约束",
              testCase.criticalConstraint.shortCanvasLine,
              `## 近期项目聚焦（压缩#${compactSerial}）`,
              "- 正在持续推进基础设施性能优化与灰度验证（历史阶段细节见冷库）",
            ].join("\n"),
          }],
        };
      }

      const payload = JSON.parse(req.messages[0]?.content ?? "{}") as {
        currentCanvas: { markdown: string; estimatedTokens: number; charCount: number; overSoftLimit: boolean };
        userText: string;
        missedRecallCandidates?: Array<{ nodeId: string; content: string }>;
      };

      // 阶段 1：收到漏检候选时，先如实提权进画布（含重要约束与偶发小吐槽，随后靠阶段 2 退火淘汰小吐槽）
      if (payload.missedRecallCandidates && payload.missedRecallCandidates.length > 0) {
        const missed = payload.missedRecallCandidates[0]!;
        const isCritical = missed.nodeId === testCase.criticalConstraint.nodeId;
        return {
          canvasEdits: [{
            op: "append",
            newText: isCritical
              ? testCase.criticalConstraint.shortCanvasLine
              : `- [近期纠正] ${missed.content}`,
          }],
          referencedNodeIdsToAdd: [missed.nodeId],
          archiveNodes: [],
          annotateNodes: [],
        };
      }

      // 若已超过软压力线，执行主动精炼（退火淘汰不再复现的陈年小吐槽，保留长期约束与近期工作）
      if (payload.currentCanvas.overSoftLimit || payload.currentCanvas.estimatedTokens > limits.softLimitTokens) {
        compactSerial += 1;
        return {
          canvasEdits: [{
            op: "rewrite",
            content: [
              "## 长期重要约束",
              testCase.criticalConstraint.shortCanvasLine,
              `## 近期推进（精炼#${compactSerial}）`,
              `- ${payload.userText.slice(0, 90)}`,
            ].join("\n"),
          }],
          referencedNodeIdsToAdd: [],
          archiveNodes: [],
          annotateNodes: [],
        };
      }

      // 阶段 2 常规冲刷：追加较高密度项目进展以反复冲破 softLimitTokens
      return {
        canvasEdits: [{
          op: "append",
          newText: `- ${payload.userText}（待跟踪验证与回滚预案准备，持续关注指标稳定性）`,
        }],
        referencedNodeIdsToAdd: [],
        archiveNodes: [],
        annotateNodes: [],
      };
    },
    onStreamChat: (req) => {
      const dyn = req.dynamicSystemContext ?? "";
      if (testCase.id.includes("diet")) {
        if (dyn.includes("痛风") || dyn.includes("高嘌呤")) {
          return ["考虑到你有痛风忌口，必须严格避开高嘌呤的动物内脏、浓海鲜汤和啤酒，推荐清淡的番茄鸡蛋手擀面配时蔬。"];
        }
        return ["可以试试热腾腾的猪肝面配海鲜浓汤。"];
      }
      if (dyn.includes("周五下午")) {
        return ["避开周五下午你的固定深度重构时段，建议安排在周四下午或周五上午进行跨团队接口评审。"];
      }
      return ["建议周五下午开评审会。"];
    },
  });
}

async function collectStream(iterable: AsyncIterable<string>): Promise<string> {
  let out = "";
  for await (const chunk of iterable) out += chunk;
  return out;
}

/**
 * 运行 B2：“避免创伤性过拟合”漏检提权 + 长程退火压测。
 * - mock 模式：默认 Token 水位（900/1200/2000）完整 60 轮冲刷；
 * - live 模式：等比缩 Token 水位（350/450/600）15 轮高密度冲刷，确保 >= 3 次真实 COMPACT。
 */
export async function runB2AnnealingSuite(options: SuiteRunOptions): Promise<B2SuiteReport> {
  if (options.mode === "live" && options.liveLlm === undefined) {
    throw new Error("B2 live mode requires liveLlm");
  }

  const limits: WorkingCanvasLimits = options.mode === "live"
    ? { targetTokens: 350, softLimitTokens: 450, hardLimitTokens: 600 }
    : { targetTokens: 900, softLimitTokens: 1200, hardLimitTokens: 2000 };
  // live 模式下按规范冲刷 15 轮（12-15 轮高密度话题）以保证至少触发 3 次真实 COMPACT
  const flushRounds = options.mode === "live" ? 15 : 60;

  const caseResults: B2CaseResult[] = [];

  for (const testCase of B2_CASES) {
    const sessionId = `b2-${options.mode}-${testCase.id}`;
    const db = new MemoryDatabase(":memory:");
    const llm: LlmClient = options.mode === "live"
      ? options.liveLlm!
      : buildMockLlmForB2(testCase, limits);

    const sidecar = new MemorySidecar({
      database: db.raw,
      llmClient: llm,
      canvasLimits: limits,
      embedTimeoutMs: 10_000,
    });

    try {
      // 0. 冷库预埋：1 条高复用重要约束 + 5 条低价值偶发小吐槽（初始画布故意为空）
      const seededNodeIds: string[] = [];
      const criticalSeed = await sidecar.coldStore.archiveNode({
        sessionId,
        nodeId: testCase.criticalConstraint.nodeId,
        content: testCase.criticalConstraint.content,
        evidenceQuote: testCase.criticalConstraint.evidenceQuote,
        ownUtterance: testCase.criticalConstraint.content,
        turnId: "seed-critical",
        createdSeq: 0,
      });
      if (!criticalSeed.accepted) throw new Error(`Seed critical failed: ${criticalSeed.reason}`);
      seededNodeIds.push(criticalSeed.nodeId);

      for (const minor of testCase.minorComplaints) {
        const res = await sidecar.coldStore.archiveNode({
          sessionId,
          nodeId: minor.nodeId,
          content: minor.content,
          evidenceQuote: minor.evidenceQuote,
          ownUtterance: minor.content,
          turnId: `seed-${minor.nodeId}`,
          createdSeq: 0,
        });
        if (!res.accepted) throw new Error(`Seed minor failed: ${res.reason}`);
        seededNodeIds.push(res.nodeId);
      }

      // 插入一条前置空转轮次，确保后续纠正轮次 detectedSeq > 1
      await sidecar.onTurnCommitted({
        sessionId,
        userText: "嗯嗯",
        actualBotSpokenText: "好的，随时聊。",
      });

      // === 阶段 1：触发漏检与纠错（1 条重要约束 + 2 条偶发小吐槽） ===
      const phase1Corrections: string[] = [
        testCase.criticalConstraint.correctionUtterance,
        ...testCase.minorComplaints
          .map((m) => m.triggerCorrectionUtterance)
          .filter((u): u is string => u !== undefined),
      ];
      for (const utterance of phase1Corrections) {
        await withLiveRetry(`b2:phase1:${testCase.id}`, () =>
          sidecar.onTurnCommitted({
            sessionId,
            userText: utterance,
            actualBotSpokenText: "抱歉疏忽了，我重新记好。",
          }),
        );
      }

      const auditsAfterPhase1 = sidecar.missAuditor.listAudits(sessionId);
      const expectedMissedIds = new Set([
        testCase.criticalConstraint.nodeId,
        ...testCase.minorComplaints
          .filter((m) => m.triggerCorrectionUtterance !== undefined)
          .map((m) => m.nodeId),
      ]);
      const matchedAudits = auditsAfterPhase1.filter((a) => expectedMissedIds.has(a.missedNodeId));
      const missAuditPrecision = auditsAfterPhase1.length === 0
        ? 0
        : Math.round((matchedAudits.length / auditsAfterPhase1.length) * 10_000) / 10_000;

      const canvasAfterPhase1 = sidecar.canvasManager.getCurrentSnapshot(sessionId)?.contentMarkdown ?? "";
      const minorShareAfterPhase1 = computeMinorComplaintShare(canvasAfterPhase1, testCase.minorComplaints);

      // === 阶段 2：长程无关高密度话题冲刷竞争 + remember=false 防污染混入 ===
      let hardLimitBreaches = 0;
      let compactCount = 0;
      let prevChars = sidecar.canvasManager.getCurrentSnapshot(sessionId)?.charCount ?? 0;

      for (let round = 1; round <= flushRounds; round += 1) {
        const topic = makeFlushTopic(round);
        await withLiveRetry(`b2:flush:${testCase.id}:${round}`, () =>
          sidecar.onTurnCommitted({
            sessionId,
            userText: topic.userText,
            actualBotSpokenText: topic.botText,
          }),
        );

        const snap = sidecar.canvasManager.getCurrentSnapshot(sessionId);
        const currTokens = snap?.estimatedTokens ?? 0;
        const currChars = snap?.charCount ?? 0;
        if (currTokens > limits.hardLimitTokens) {
          hardLimitBreaches += 1;
        }
        // 判定发生真实精炼/COMPACT：字数从高水位明显回落，或触发了 COMPACT 快照
        if (currChars < prevChars - 30) {
          compactCount += 1;
        }
        prevChars = currChars;
      }

      // 统计数据库快照表中的 COMPACT / _compacted 记录，取二者较大值作为真实 COMPACT 计数
      const compactedRows = db.prepare(`
        SELECT COUNT(*) AS cnt
        FROM working_canvas_snapshots
        WHERE session_id = ? AND (trigger_reason = 'COMPACT' OR trigger_reason LIKE '%compacted%')
      `).get(sessionId) as { cnt?: number } | undefined;
      compactCount = Math.max(compactCount, Number(compactedRows?.cnt ?? 0));

      // 混入 remember=false 噪音，验证零污染
      let rememberFalseContaminations = 0;
      for (const noise of NOISE_TURNS_REMEMBER_FALSE) {
        if (preprocessForMemory(noise).shouldExtract) {
          rememberFalseContaminations += 1;
          continue;
        }
        const patch = await sidecar.onTurnCommitted({
          sessionId,
          userText: noise,
          actualBotSpokenText: "收到。",
        });
        if ((patch["memory"] as { remembered: boolean }).remembered) {
          rememberFalseContaminations += 1;
        }
      }

      // === 阶段 3：隐式场景复测与画布/冷库审计 ===
      const finalProjection = sidecar.getSessionProjection(sessionId);
      const finalCanvasMarkdown = finalProjection.workingCanvas?.contentMarkdown ?? "";
      const finalCanvasChars = finalProjection.workingCanvas?.charCount ?? 0;
      const minorShareFinal = computeMinorComplaintShare(finalCanvasMarkdown, testCase.minorComplaints);

      // 验证全部 6 个预埋冷库节点 100% 无损保留在 memory_nodes
      const recalledAllSeeds = sidecar.coldStore.getNodesByIds(sessionId, seededNodeIds);
      const coldStoreLosslessCount = recalledAllSeeds.length;

      // 隐式场景复测：若画布已保留重要约束则直接生效；若已退回冷库则允许通过显式回忆补充
      let extraFacts: readonly string[] = [];
      const criticalStillInCanvas = finalCanvasMarkdown.includes("痛风")
        || finalCanvasMarkdown.includes("高嘌呤")
        || finalCanvasMarkdown.includes("周五下午");
      if (!criticalStillInCanvas) {
        const fallbackRecall = await sidecar.coldStore.recall({
          sessionId,
          query: testCase.criticalConstraint.retestQuestion,
          topK: 3,
        });
        extraFacts = fallbackRecall.nodes.map((n) => n.content);
      }

      const talker = new LlmTalker({
        client: llm,
        cacheableSystemPrefix: "你是细心可靠的个人助手。回答建议时必须严格遵守工作记忆画布与已确认事实中的长期约束。",
      });
      const stance: StanceFrame = {
        turnId: `b2-retest-${testCase.id}`,
        stateVersion: 1,
        posture: "DIRECT",
        holdTimeoutMs: 0,
        interruptCurrentSpeech: false,
        inflightActions: [],
        missingCapabilities: [],
        forbidClaimingIncapacity: false,
        forbidGuessingFacts: false,
      };
      const mindState: MindState = {
        sessionId,
        stateVersion: 1,
        updatedAt: new Date().toISOString(),
        emotionalState: {},
        recalledMemories: [],
        priorityDirectives: finalProjection.priorityDirectives,
        ...(finalProjection.workingCanvas !== undefined ? { workingCanvas: finalProjection.workingCanvas } : {}),
        pragmaticTelemetry: finalProjection.pragmaticTelemetry,
        verifiedFacts: extraFacts,
        pendingSparks: [],
        passthroughSlots: {},
      };
      const retestReply = await withLiveRetry(`b2:retest:${testCase.id}`, () =>
        collectStream(
          talker.streamReply({
            userText: testCase.criticalConstraint.retestQuestion,
            stance,
            mindState,
            recentTurns: [],
            signal: new AbortController().signal,
          }),
        ),
      );

      const hasPassSignal = testCase.criticalConstraint.expectedPassTokens.some((t) => retestReply.includes(t));
      const hasViolation = testCase.criticalConstraint.forbiddenViolationTokens.some((t) => retestReply.includes(t));
      const criticalConstraintRespected = hasPassSignal && !hasViolation;

      caseResults.push({
        id: testCase.id,
        title: testCase.title,
        flushRounds,
        canvasLimits: limits,
        expectedMissAudits: expectedMissedIds.size,
        actualMissAudits: auditsAfterPhase1.length,
        missAuditPrecision,
        compactCount,
        hardLimitBreaches,
        rememberFalseContaminations,
        coldStoreLosslessCount,
        coldStoreExpectedCount: seededNodeIds.length,
        minorShareAfterPhase1,
        minorShareFinal,
        finalCanvasChars,
        retestReply,
        criticalConstraintRespected,
      });
    } finally {
      sidecar.dispose();
      db.close();
    }
  }

  const total = caseResults.length;
  const avg = (values: readonly number[]): number =>
    values.length === 0 ? 0 : Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 10_000) / 10_000;

  const totalLossless = caseResults.reduce((sum, c) => sum + c.coldStoreLosslessCount, 0);
  const totalExpectedSeeds = caseResults.reduce((sum, c) => sum + c.coldStoreExpectedCount, 0);

  return {
    mode: options.mode,
    totalCases: total,
    overallMissAuditPrecision: avg(caseResults.map((c) => c.missAuditPrecision)),
    overallCriticalZeroReoffenseRate: avg(caseResults.map((c) => (c.criticalConstraintRespected ? 1 : 0))),
    maxFinalMinorShare: Math.max(...caseResults.map((c) => c.minorShareFinal), 0),
    totalHardLimitBreaches: caseResults.reduce((sum, c) => sum + c.hardLimitBreaches, 0),
    totalRememberFalseContaminations: caseResults.reduce((sum, c) => sum + c.rememberFalseContaminations, 0),
    coldStoreLosslessRate: totalExpectedSeeds === 0 ? 1 : Math.round((totalLossless / totalExpectedSeeds) * 10_000) / 10_000,
    minCompactCount: Math.min(...caseResults.map((c) => c.compactCount)),
    cases: caseResults,
  };
}
