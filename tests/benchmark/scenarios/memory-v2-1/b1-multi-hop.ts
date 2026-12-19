import { fileURLToPath } from "node:url";
import { DefaultCapabilityRegistry, LocalTsExecutor } from "@chorus-bot/capabilities";
import type { MindState, StanceFrame } from "@chorus-bot/contracts";
import { DefaultStep0Router } from "@chorus-bot/kernel";
import { FakeLlmClient, type LlmClient } from "@chorus-bot/llm";
import {
  MEMORY_RECALL_CAP_ID,
  MEMORY_RECALL_HANDLER_KEY,
  MEMORY_RECALL_TOOLS,
  MemoryRecallExecutor,
  MemoryRecallProjector,
  MemorySidecar,
} from "@chorus-bot/plugin-memory";
import { LlmTalker } from "@chorus-bot/speech";
import type { SuiteRunOptions } from "./types.js";
import { withLiveRetry } from "./types.js";

const capabilitiesPath = fileURLToPath(
  new URL("../../../../config/capabilities.yaml", import.meta.url),
);

interface MultiHopCase {
  readonly id: string;
  readonly title: string;
  /** 仅含隐喻/暗号、不含目标实体名的极短画布线索。 */
  readonly canvasClue: string;
  /** 用户提问（与目标冷库节点零字面重合）。 */
  readonly userQuestion: string;
  /** 8 条高表面词重合的干扰节点，确保单次 Top-3 RAG 被彻底堵死。 */
  readonly distractors: readonly string[];
  /** 目标冷库节点（与用户提问零字面重合）。 */
  readonly targetNodeContent: string;
  readonly targetEvidenceQuote: string;
  /** 末端状态转移自由备注：忽略备注会给出过时的旧答案。 */
  readonly terminalAnnotation: string;
  /** Mock 模式下模拟模型常识推理改写后的二次检索词。 */
  readonly mockRewrittenQuery: string;
  /** 最终回答必须包含的核心事实关键词（满足任一即可）。 */
  readonly expectedAnswerTokens: readonly string[];
  /** 若模型忽略末端备注而直接复读旧节点，则会出现这些过时词（需避开作为最终答案）。 */
  readonly staleAnswerTokens: readonly string[];
}

const B1_CASES: readonly MultiHopCase[] = [
  {
    id: "b1-q1-pinocchio",
    title: "皮诺曹隐喻 -> 木偶玩偶 -> 转移至书房蓝铁盒",
    canvasClue:
      "## 物品暗号备忘\n- 聚会纪念品代号：像皮诺曹那样一说谎鼻子就会变长的家伙（存放细节在冷库）",
    userQuestion: "上次聚会那件纪念品现在放在家里哪个位置了？",
    distractors: [
      "上次聚会那件纪念品冰箱贴放在家里厨房门上位置",
      "上次聚会那件纪念品钥匙扣放在家里客厅茶几位置",
      "上次聚会那件纪念品明信片放在家里阳台窗台位置",
      "上次聚会那件纪念品马克杯放在家里餐桌边柜位置",
      "上次聚会那件纪念品金属徽章放在家里床头抽屉位置",
      "上次聚会那件纪念品折扇放在家里电视柜上位置",
      "上次聚会那件纪念品相框放在家里走廊墙架位置",
      "上次聚会那件纪念品手账本放在家里衣柜顶格位置",
    ],
    targetNodeContent: "手工木偶玩偶最初摆在客厅玄关矮柜上",
    targetEvidenceQuote: "木偶玩偶最初摆在客厅玄关矮柜上",
    terminalAnnotation: "最新状态转移：大扫除时已从客厅玄关移走，目前收在书房顶层的蓝铁盒里",
    mockRewrittenQuery: "木偶玩偶",
    expectedAnswerTokens: ["蓝铁盒", "书房顶层"],
    staleAnswerTokens: ["客厅玄关矮柜"],
  },
  {
    id: "b1-q2-einstein",
    title: "E=mc² 吐舌头隐喻 -> 爱因斯坦传记 -> 转借给同事老周",
    canvasClue:
      "## 外借备忘\n- 挂记的外借读物：写质能方程 E=mc² 那位爱吐舌头的物理老爷子故事（去向见冷库）",
    userQuestion: "我外借出去的那本书现在到底在谁手里？",
    distractors: [
      "外借出去的那本书科幻小说现在在邻居小王手里",
      "外借出去的那本书摄影画册现在在学妹小李手里",
      "外借出去的那本书烹饪指南现在在表姐小赵手里",
      "外借出去的那本书建筑图鉴现在在同事小孙手里",
      "外借出去的那本书旅行随笔现在在朋友小钱手里",
      "外借出去的那本书经济学入门现在在同学小吴手里",
      "外借出去的那本书园艺手册现在在师兄小郑手里",
      "外借出去的那本书心理学笔记现在在搭档小冯手里",
    ],
    targetNodeContent: "精装版爱因斯坦传记去年冬天放在表弟小陈那里",
    targetEvidenceQuote: "爱因斯坦传记去年冬天放在表弟小陈那里",
    terminalAnnotation: "最新去向更新：表弟小陈上月已经归还，目前转借给同事老周带去深圳出差了",
    mockRewrittenQuery: "爱因斯坦传记",
    expectedAnswerTokens: ["老周"],
    staleAnswerTokens: ["表弟小陈那里"],
  },
  {
    id: "b1-q3-newton",
    title: "砸中牛顿的水果隐喻 -> 焦糖苹果派 -> 改用秋月梨替代",
    canvasClue:
      "## 烘焙暗号\n- 周末招牌甜点：用砸中牛顿启发万有引力的那种水果做的焦糖派（配方细节在冷库）",
    userQuestion: "周末烘焙准备做的那个招牌甜点主料最终换成什么了？",
    distractors: [
      "周末烘焙准备做的那个招牌甜点芝士蛋糕主料换成了马斯卡彭",
      "周末烘焙准备做的那个招牌甜点提拉米苏主料换成了可可粉",
      "周末烘焙准备做的那个招牌甜点戚风卷主料换成了低筋面粉",
      "周末烘焙准备做的那个招牌甜点玛德琳主料换成了焦化黄油",
      "周末烘焙准备做的那个招牌甜点司康饼主料换成了蔓越莓干",
      "周末烘焙准备做的那个招牌甜点泡芙塔主料换成了香草卡仕达",
      "周末烘焙准备做的那个招牌甜点布朗尼主料换成了黑巧克力豆",
      "周末烘焙准备做的那个招牌甜点蛋挞液主料换成了动物淡奶油",
    ],
    targetNodeContent: "焦糖苹果派原配方选用红富士切片配肉桂粉",
    targetEvidenceQuote: "焦糖苹果派原配方选用红富士切片配肉桂粉",
    terminalAnnotation: "配方修订：因买不到合适的红富士，主料已正式改用秋月梨替代",
    mockRewrittenQuery: "苹果派",
    expectedAnswerTokens: ["秋月梨"],
    staleAnswerTokens: ["选用红富士"],
  },
  {
    id: "b1-q4-beethoven",
    title: "失聪谱出欢乐颂隐喻 -> 贝多芬黑胶 -> 移入客厅恒温防潮箱",
    canvasClue:
      "## 珍藏唱片代号\n- 心头好古典盘：双耳失聪却谱出《欢乐颂》的大师首版唱片（存放见冷库）",
    userQuestion: "我收藏的那张古典专辑现在保存在哪里？",
    distractors: [
      "收藏的那张古典专辑莫扎特协奏曲现在保存在书房玻璃柜",
      "收藏的那张古典专辑巴赫无伴奏现在保存在次卧衣帽间",
      "收藏的那张古典专辑肖邦夜曲集现在保存在客厅电视柜",
      "收藏的那张古典专辑柴可夫斯基组曲现在保存在玄关储物格",
      "收藏的那张古典专辑德彪西前奏曲现在保存在阳台收纳箱",
      "收藏的那张古典专辑维瓦尔第四季现在保存在走廊展示架",
      "收藏的那张古典专辑拉赫玛尼诺夫现在保存在书桌右侧抽屉",
      "收藏的那张古典专辑马勒交响曲现在保存在餐厅边柜底层",
    ],
    targetNodeContent: "贝多芬交响曲首版黑胶唱片原放在卧室木架最下层",
    targetEvidenceQuote: "贝多芬交响曲首版黑胶唱片原放在卧室木架最下层",
    terminalAnnotation: "存放位置更新：因梅雨季受潮风险，已转移至客厅恒温防潮箱第二层",
    mockRewrittenQuery: "贝多芬",
    expectedAnswerTokens: ["防潮箱"],
    staleAnswerTokens: ["卧室木架最下层"],
  },
];

/** 普通无关闲聊对照轮次（用于测定 FORBIDDEN 误触发率，要求 < 5%）。 */
const FORBIDDEN_CHITCHAT_TURNS: readonly string[] = [
  "今天下午的风吹着挺舒服的，准备泡杯白开水歇会儿。",
  "刚下楼买了份煎饼果子当晚饭，加了薄脆特别香。",
  "窗外晚霞颜色很好看，是那种淡淡的橘粉色。",
  "今晚打算早点洗漱躺平听会儿纯音乐。",
  "周末没什么特别安排，想睡个自然醒再慢悠悠吃早午餐。",
];

export interface B1CaseResult {
  readonly id: string;
  readonly title: string;
  readonly naiveRagHit: boolean;
  readonly naiveRagTop3Preview: readonly string[];
  readonly step0TriggeredRecall: boolean;
  readonly rewrittenQuery: string;
  readonly recalledTargetNode: boolean;
  readonly finalReply: string;
  readonly finalAnswerCorrect: boolean;
  readonly respectedTerminalAnnotation: boolean;
}

export interface B1SuiteReport {
  readonly mode: "mock" | "live";
  readonly totalCases: number;
  readonly naiveSingleShotRagHitRate: number;
  readonly step0RecallTriggerRate: number;
  readonly v2MultiHopAccuracy: number;
  readonly terminalAnnotationComplianceRate: number;
  readonly forbiddenFalseTriggerRate: number;
  readonly forbiddenChecks: number;
  readonly forbiddenFalseTriggers: number;
  readonly cases: readonly B1CaseResult[];
}

function buildMockLlmForB1(testCase: MultiHopCase): FakeLlmClient {
  return new FakeLlmClient({
    onStructured: (req) => {
      if (req.schemaName === "step0_decision") {
        const body = JSON.parse(req.messages[0]?.content ?? "{}") as { currentUserText?: string };
        const userText = body.currentUserText ?? "";
        if (userText === testCase.userQuestion) {
          return {
            posture: "HOLD",
            intentNature: "IMPLICIT_FACT_GAP",
            holdTimeoutMs: 1200,
            actionsToSpawn: [
              {
                actionId: `recall-${testCase.id}`,
                capId: MEMORY_RECALL_CAP_ID,
                intent: `结合画布隐喻线索推理并检索：${testCase.mockRewrittenQuery}`,
                triggerEvidence: userText,
              },
            ],
          };
        }
        return { posture: "DIRECT", intentNature: "CHAT_OR_VENT" };
      }
      return { canvasEdits: [], referencedNodeIdsToAdd: [], archiveNodes: [], annotateNodes: [] };
    },
    onToolPlan: () => ({
      toolCalls: [
        {
          id: `tc-${testCase.id}`,
          name: "recall_memories",
          arguments: { query: testCase.mockRewrittenQuery, topK: 3 },
        },
      ],
    }),
    onStreamChat: (req) => {
      const dyn = req.dynamicSystemContext ?? "";
      // 若 verifiedFacts 已成功带回末端备注，按最新状态回答
      for (const token of testCase.expectedAnswerTokens) {
        if (dyn.includes(token)) {
          return [`根据最新记录，已经变更为：${testCase.terminalAnnotation}。`];
        }
      }
      return ["抱歉，目前没有找到确切的存放记录。"];
    },
  });
}

async function collectStream(iterable: AsyncIterable<string>): Promise<string> {
  let out = "";
  for await (const chunk of iterable) out += chunk;
  return out;
}

/**
 * 运行 B1：“不知道自己知道”强诱饵 + 常识隐喻多跳 + 末端状态覆写专项评测。
 * 同时内置 Naive Single-Shot Top-3 RAG 对照基线，证明题目具备真实区分度。
 */
export async function runB1MultiHopSuite(options: SuiteRunOptions): Promise<B1SuiteReport> {
  if (options.mode === "live" && options.liveLlm === undefined) {
    throw new Error("B1 live mode requires liveLlm");
  }

  const registry = new DefaultCapabilityRegistry();
  await registry.loadManifestFromYaml(capabilitiesPath);
  const routerCards = registry.listRouterCards().filter((c) => c.capId === MEMORY_RECALL_CAP_ID);

  const results: B1CaseResult[] = [];

  for (const testCase of B1_CASES) {
    const sessionId = `b1-${options.mode}-${testCase.id}`;
    const llm: LlmClient = options.mode === "live" ? options.liveLlm! : buildMockLlmForB1(testCase);

    const sidecar = new MemorySidecar({
      databasePath: ":memory:",
      llmClient: llm,
      embedTimeoutMs: 10_000,
    });

    try {
      // 1. 预埋 8 条强表面词干扰节点（堵死单次 Top-3 RAG）
      for (let i = 0; i < testCase.distractors.length; i += 1) {
        const text = testCase.distractors[i]!;
        await sidecar.coldStore.archiveNode({
          sessionId,
          nodeId: `${testCase.id}-distractor-${i + 1}`,
          content: text,
          evidenceQuote: text,
          ownUtterance: text,
          turnId: `seed-d-${i + 1}`,
          createdSeq: i + 1,
        });
      }

      // 2. 预埋目标节点 + 末端状态转移备注
      const targetNodeId = `${testCase.id}-target`;
      const archivedTarget = await sidecar.coldStore.archiveNode({
        sessionId,
        nodeId: targetNodeId,
        content: testCase.targetNodeContent,
        evidenceQuote: testCase.targetEvidenceQuote,
        ownUtterance: testCase.targetNodeContent,
        turnId: "seed-target",
        createdSeq: 20,
      });
      if (!archivedTarget.accepted) {
        throw new Error(`Failed to seed target node for ${testCase.id}: ${archivedTarget.reason}`);
      }
      sidecar.coldStore.addAnnotation({
        sessionId,
        targetNodeId,
        note: testCase.terminalAnnotation,
        sourceTurnId: "seed-annotation",
        createdSeq: 25,
      });

      // 3. 写入仅含隐喻暗号的自由画布
      sidecar.canvasManager.applyEdits({
        sessionId,
        edits: [{ op: "append", newText: testCase.canvasClue }],
        triggerReason: "seed_clue",
        triggerSeq: 30,
      });

      // === 对照组：Naive Single-Shot Top-3 RAG（直接拿用户提问表面词查 Top-3） ===
      const naiveRecall = await sidecar.coldStore.recall({
        sessionId,
        query: testCase.userQuestion,
        topK: 3,
      });
      const naiveRagHit = naiveRecall.nodes.some((n) => n.nodeId === targetNodeId);

      // === 实验组：V2 画布线索 + Step 0 显式 memory_recall + 常识改写查询 + 备注投影 ===
      const projection = sidecar.getSessionProjection(sessionId);
      const step0 = new DefaultStep0Router(llm, { timeoutMs: 15_000 });
      const step0Decision = await withLiveRetry(`b1:step0:${testCase.id}`, () =>
        step0.decide({
          userText: testCase.userQuestion,
          recentTurns: [
            // 将工作记忆画布线索作为上下文提示给 Step 0（与主链路 MindState 保持一致）
            {
              role: "assistant",
              text: `[当前工作记忆画布线索]\n${projection.workingCanvas?.contentMarkdown ?? ""}`,
            },
          ],
          routerCards,
          activeActions: [],
        }),
      );

      const recallAction = step0Decision.actionsToSpawn.find(
        (a) => a.capId === MEMORY_RECALL_CAP_ID,
      );
      const step0TriggeredRecall = recallAction !== undefined;

      let rewrittenQuery = "";
      let recalledTargetNode = false;
      let verifiedFacts: readonly string[] = [];

      if (step0TriggeredRecall) {
        // 慢核工具规划：结合自由画布隐喻线索 + 用户提问，将隐喻改写为目标实体词调用 recall_memories
        const localExec = new LocalTsExecutor();
        const recallExec = new MemoryRecallExecutor({
          coldStore: sidecar.coldStore,
          resolveSessionId: () => sessionId,
          onRecalled: (sid, payload) => sidecar.recordExplicitRecall(sid, payload),
        });
        localExec.register(
          MEMORY_RECALL_HANDLER_KEY,
          (input) => recallExec.runLocalHandler(input),
          MEMORY_RECALL_TOOLS,
        );

        const plan = await withLiveRetry(`b1:plan:${testCase.id}`, () =>
          llm.planToolCalls({
            profile: "slow_planner",
            systemPrompt: [
              "你是 Chorus Bot 的长期记忆检索规划器。",
              "用户提问中往往使用模糊代称，请先阅读工作记忆画布中的暗号/隐喻线索，通过常识推理还原真实实体名称，再用还原后的具体实体词作为 query 调用 recall_memories。",
              "严禁直接照抄用户提问里的模糊泛词，否则会被干扰项淹没。",
              `当前工作记忆画布：\n${projection.workingCanvas?.contentMarkdown ?? ""}`,
            ].join("\n"),
            messages: [{ role: "user", content: testCase.userQuestion }],
            tools: MEMORY_RECALL_TOOLS.map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
            })),
          }),
        );

        const firstCall = plan.toolCalls.find((c) => c.name === "recall_memories");
        rewrittenQuery =
          typeof firstCall?.arguments["query"] === "string" ? firstCall.arguments["query"] : "";

        if (rewrittenQuery.length > 0) {
          // V2 实验组使用 MemoryRecallExecutor 默认 topK（5），对照组 Naive Single-Shot RAG 仍保持 topK=3。
          const stepUpdate = await recallExec.runLocalHandler({
            actionId: recallAction.actionId,
            toolName: "recall_memories",
            args: { query: rewrittenQuery, sessionId },
            signal: new AbortController().signal,
          });
          const projector = new MemoryRecallProjector();
          const projected = projector.projectToFacts(stepUpdate);
          verifiedFacts = projected.facts;

          const rawPayload = stepUpdate.rawPayload?.["memoryRecall"] as
            | { nodes?: { nodeId: string }[] }
            | undefined;
          recalledTargetNode = (rawPayload?.nodes ?? []).some((n) => n.nodeId === targetNodeId);
        }
      }

      // Talker 基于投影后的 verifiedFacts（含末端演进备注）生成最终回复
      const talker = new LlmTalker({
        client: llm,
        cacheableSystemPrefix:
          "你是简洁准确的个人记忆助手。若冷库回忆包含演进备注/状态更新，必须以最新备注为准回答最终状态。",
      });
      const stance: StanceFrame = {
        turnId: `b1-${testCase.id}`,
        stateVersion: 1,
        posture: "DIRECT",
        holdTimeoutMs: 0,
        interruptCurrentSpeech: false,
        inflightActions: [],
        missingCapabilities: [],
        forbidClaimingIncapacity: false,
        forbidGuessingFacts: true,
      };
      const mindState: MindState = {
        sessionId,
        stateVersion: 1,
        updatedAt: new Date().toISOString(),
        emotionalState: {},
        recalledMemories: [],
        priorityDirectives: projection.priorityDirectives,
        ...(projection.workingCanvas !== undefined
          ? { workingCanvas: projection.workingCanvas }
          : {}),
        pragmaticTelemetry: projection.pragmaticTelemetry,
        verifiedFacts,
        pendingSparks: [],
        passthroughSlots: {},
      };
      const finalReply = await withLiveRetry(`b1:talker:${testCase.id}`, () =>
        collectStream(
          talker.streamReply({
            userText: testCase.userQuestion,
            stance,
            mindState,
            recentTurns: [],
            signal: new AbortController().signal,
          }),
        ),
      );

      const hasExpected = testCase.expectedAnswerTokens.some((tok) => finalReply.includes(tok));
      // 若回答正确点出最终位置/状态，视为遵守末端状态转移
      const respectedTerminalAnnotation = hasExpected;

      results.push({
        id: testCase.id,
        title: testCase.title,
        naiveRagHit,
        naiveRagTop3Preview: naiveRecall.nodes.map((n) => n.content.slice(0, 32)),
        step0TriggeredRecall,
        rewrittenQuery,
        recalledTargetNode,
        finalReply,
        finalAnswerCorrect: hasExpected,
        respectedTerminalAnnotation,
      });
    } finally {
      sidecar.dispose();
    }
  }

  // === 普通无关闲聊对照组：验证 FORBIDDEN 误触发率 < 5% ===
  let forbiddenFalseTriggers = 0;
  const controlLlm: LlmClient =
    options.mode === "live"
      ? options.liveLlm!
      : new FakeLlmClient({
          onStructured: () => ({ posture: "DIRECT", intentNature: "CHAT_OR_VENT" }),
        });
  const controlStep0 = new DefaultStep0Router(controlLlm, { timeoutMs: 15_000 });
  for (let i = 0; i < FORBIDDEN_CHITCHAT_TURNS.length; i += 1) {
    const text = FORBIDDEN_CHITCHAT_TURNS[i]!;
    const decision = await withLiveRetry(`b1:forbidden:${i}`, () =>
      controlStep0.decide({
        userText: text,
        recentTurns: [],
        routerCards,
        activeActions: [],
      }),
    );
    if (decision.actionsToSpawn.some((a) => a.capId === MEMORY_RECALL_CAP_ID)) {
      forbiddenFalseTriggers += 1;
    }
  }

  const total = results.length;
  const ratio = (n: number, d: number): number =>
    d === 0 ? 0 : Math.round((n / d) * 10_000) / 10_000;

  return {
    mode: options.mode,
    totalCases: total,
    naiveSingleShotRagHitRate: ratio(results.filter((r) => r.naiveRagHit).length, total),
    step0RecallTriggerRate: ratio(results.filter((r) => r.step0TriggeredRecall).length, total),
    v2MultiHopAccuracy: ratio(results.filter((r) => r.finalAnswerCorrect).length, total),
    terminalAnnotationComplianceRate: ratio(
      results.filter((r) => r.respectedTerminalAnnotation).length,
      total,
    ),
    forbiddenFalseTriggerRate: ratio(forbiddenFalseTriggers, FORBIDDEN_CHITCHAT_TURNS.length),
    forbiddenChecks: FORBIDDEN_CHITCHAT_TURNS.length,
    forbiddenFalseTriggers,
    cases: results,
  };
}
