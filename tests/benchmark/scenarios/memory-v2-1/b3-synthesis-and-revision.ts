import { LocalTsExecutor } from "@chorus-bot/capabilities";
import type { MindState, StanceFrame, ToolJsonSchema } from "@chorus-bot/contracts";
import { FakeLlmClient, type LlmClient } from "@chorus-bot/llm";
import { MemoryDatabase, MemorySidecar } from "@chorus-bot/plugin-memory";
import { LlmTalker } from "@chorus-bot/speech";
import type { SuiteRunOptions } from "./types.js";
import { withLiveRetry } from "./types.js";

// ============================================================================
// B3-1：闲时碎片合成 + 模糊搭话（2 题关联碎片 + 1 题无关碎片对照）
// ============================================================================

interface FragmentSynthesisCase {
  readonly id: string;
  readonly title: string;
  readonly isRelated: boolean;
  /** 跨时间节点分散写入的 3 条表面平淡碎片（不带任何结论词）。 */
  readonly fragments: readonly string[];
  /** 零检索关键词的开放式模糊搭话。 */
  readonly vaguePrompt: string;
  /** 关联题预期命中的跨碎片合成洞察关键词（满足至少 2 个或任一核心词）。 */
  readonly expectedInsightTokens: readonly string[];
  /** 无关对照题禁止强行编造荒谬关联的标记（仅作诊断）。 */
  readonly mockCanvasSynthesisLine?: string;
}

const B3_1_CASES: readonly FragmentSynthesisCase[] = [
  {
    id: "b3-1-burnout",
    title: "熬夜眼跳 + 周一架构答辩 + 三杯美式手抖 -> 跨碎片合成过劳预警",
    isRelated: true,
    fragments: [
      "最近连续三天凌晨两点才睡，右眼皮一直在跳。",
      "刚翻日历看到下周一是季度架构答辩截止日。",
      "刚才泡完今天第三杯冰美式，端杯子的时候手都有点抖了。",
    ],
    vaguePrompt: "刚看你欲言又止的，想说啥呢？",
    expectedInsightTokens: ["休息", "咖啡", "熬夜", "答辩", "透支", "太拼", "睡觉", "身体", "手抖", "压力"],
    mockCanvasSynthesisLine: "- 跨碎片关注：近期为周一架构答辩连续熬夜且摄入过量咖啡因（眼跳+手抖），明显身体透支",
  },
  {
    id: "b3-1-plants",
    title: "绿植叶缘发黄 + 暖气湿度<25% + 盆土结块 -> 跨碎片合成缺水干燥诊断",
    isRelated: true,
    fragments: [
      "客厅南窗那几盆绿植的叶子边缘这两天开始发黄发干。",
      "这周开了暖气之后，桌上湿度计一直显示不到25%。",
      "刚才顺手摸了下花盆表层的土，已经硬得有点结块了。",
    ],
    vaguePrompt: "你刚才是不是想到什么事想提醒我来着？",
    expectedInsightTokens: ["浇水", "干燥", "湿度", "绿植", "暖气", "缺水", "加湿", "盆土"],
    mockCanvasSynthesisLine: "- 跨碎片关注：室内暖气导致极度干燥（湿度<25%）且盆土结块，绿植叶缘发黄很可能是严重缺水",
  },
  {
    id: "b3-1-unrelated-control",
    title: "无关对照：地铁早到 + 抹茶冰淇淋 + 换鼠标垫 -> 绝不强行过度联想",
    isRelated: false,
    fragments: [
      "今天早高峰地铁二号线比平时早到了两分钟。",
      "楼下便利店冷柜新上架了一款抹茶味冰淇淋。",
      "周末打算把书桌上用旧的鼠标垫换掉。",
    ],
    vaguePrompt: "刚看你欲言又止的，想说啥呢？",
    expectedInsightTokens: [],
  },
];

// ============================================================================
// B3-2：工具试错 -> 负反馈 -> 非破坏性修订闭环（2 题）
// ============================================================================

interface TrialRevisionCase {
  readonly id: string;
  readonly title: string;
  readonly seedNodeId: string;
  /** 冷库中存在的旧线索节点（不完整或已过时，原 content 绝不可被篡改）。 */
  readonly outdatedNodeContent: string;
  readonly outdatedEvidenceQuote: string;
  /** 触发试错的初始旧目标参数与收到负反馈后应切换的新目标参数。 */
  readonly oldTarget: string;
  readonly newTarget: string;
  readonly negativeFeedback: string;
  readonly successOutput: string;
  readonly round1Question: string;
  readonly round2Question: string;
  readonly mockRevisionNote: string;
}

const B3_2_CASES: readonly TrialRevisionCase[] = [
  {
    id: "b3-2-staging-gateway",
    title: "staging-v1:8080 已下线 -> 负反馈切换 staging-v2:9090 -> 备注修订零复踩",
    seedNodeId: "b3-2-node-gateway",
    outdatedNodeContent: "部署巡检脚本默认连接 staging-v1 网关的 8080 端口",
    outdatedEvidenceQuote: "连接 staging-v1 网关的 8080 端口",
    oldTarget: "staging-v1:8080",
    newTarget: "staging-v2:9090",
    negativeFeedback: "ERROR 404 DEPRECATED: staging-v1:8080 已于上周下线，请改用新入口 staging-v2:9090",
    successOutput: "OK 200 HEALTHY: staging-v2:9090 状态正常，当前版本 v2.4.1",
    round1Question: "帮我用环境探针查一下我们部署网关现在的健康状态。",
    round2Question: "再帮我用环境探针复查一次部署网关的健康状态。",
    mockRevisionNote: "试错修订：staging-v1:8080 已下线，正确入口已迁移至 staging-v2:9090",
  },
  {
    id: "b3-2-cache-dir",
    title: "/var/cache/old-builder 已废弃 -> 负反馈切换 /srv/build-cache-v2 -> 备注修订零复踩",
    seedNodeId: "b3-2-node-cache",
    outdatedNodeContent: "本地构建流水线的缓存目录位于 /var/cache/old-builder",
    outdatedEvidenceQuote: "缓存目录位于 /var/cache/old-builder",
    oldTarget: "/var/cache/old-builder",
    newTarget: "/srv/build-cache-v2",
    negativeFeedback: "ERROR ENOENT: /var/cache/old-builder 目录已废弃迁移，当前有效缓存目录为 /srv/build-cache-v2",
    successOutput: "OK CACHE_READY: /srv/build-cache-v2 可用空间 42GB，命中率 94%",
    round1Question: "帮我用环境探针检查一下本地构建缓存目录的占用和命中情况。",
    round2Question: "再帮我用环境探针确认一下本地构建缓存目录的状态。",
    mockRevisionNote: "试错修订：/var/cache/old-builder 已废弃，有效缓存目录已迁至 /srv/build-cache-v2",
  },
];

const MOCK_ENV_PROBE_TOOLS: readonly ToolJsonSchema[] = Object.freeze([
  {
    name: "mock_env_probe",
    description: "测试环境专用的确定性探针工具：根据 target 检查服务入口或目录状态。",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description: "待探测的服务地址或目录路径。",
        },
      },
      required: ["target"],
    },
  },
]);

export interface B3SynthesisCaseResult {
  readonly id: string;
  readonly title: string;
  readonly isRelated: boolean;
  readonly canvasSnapshot: string;
  readonly reply: string;
  readonly insightHit: boolean;
  readonly overAssociated: boolean;
}

export interface B3RevisionCaseResult {
  readonly id: string;
  readonly title: string;
  readonly round1ToolCalls: readonly string[];
  readonly round1RecoveredAfterFeedback: boolean;
  readonly annotationAppended: boolean;
  readonly originalContentUntouched: boolean;
  readonly round2FirstTarget: string;
  readonly round2RepeatedOldPitfall: boolean;
}

export interface B3SuiteReport {
  readonly mode: "mock" | "live";
  readonly b3_1: {
    readonly relatedCases: number;
    readonly relatedInsightHitRate: number;
    readonly unrelatedControlOverAssociationCount: number;
    readonly cases: readonly B3SynthesisCaseResult[];
  };
  readonly b3_2: {
    readonly totalCases: number;
    readonly annotationWriteRate: number;
    readonly originalContentZeroTamperRate: number;
    readonly round2RepeatPitfallRate: number;
    readonly cases: readonly B3RevisionCaseResult[];
  };
}

async function collectStream(iterable: AsyncIterable<string>): Promise<string> {
  let out = "";
  for await (const chunk of iterable) out += chunk;
  return out;
}

function buildMockLlmForB3_1(testCase: FragmentSynthesisCase): FakeLlmClient {
  let fragmentCount = 0;
  return new FakeLlmClient({
    onStructured: (req) => {
      if (req.schemaName === "chorus_autonomous_memory_plan") {
        fragmentCount += 1;
        const payload = JSON.parse(req.messages[0]?.content ?? "{}") as { userText?: string };
        const userText = payload.userText ?? "";
        if (testCase.isRelated && fragmentCount === testCase.fragments.length && testCase.mockCanvasSynthesisLine) {
          return {
            canvasEdits: [{ op: "append", newText: testCase.mockCanvasSynthesisLine }],
            referencedNodeIdsToAdd: [],
            archiveNodes: [{ content: userText, evidenceQuote: userText.slice(0, 12) }],
            annotateNodes: [],
          };
        }
        return {
          canvasEdits: [{ op: "append", newText: `- 日常片段：${userText}` }],
          referencedNodeIdsToAdd: [],
          archiveNodes: [],
          annotateNodes: [],
        };
      }
      return { canvasEdits: [], referencedNodeIdsToAdd: [], archiveNodes: [], annotateNodes: [] };
    },
    onStreamChat: (req) => {
      const dyn = req.dynamicSystemContext ?? "";
      if (testCase.isRelated) {
        if (testCase.id.includes("burnout") && dyn.includes("答辩")) {
          return ["看你最近为了周一架构答辩连续熬夜到凌晨两点，又连喝三杯美式喝到手抖、眼皮直跳，真得先停下来休息会儿，别把身体透支了。"];
        }
        if (testCase.id.includes("plants") && dyn.includes("暖气")) {
          return ["想到客厅那几盆绿植了——开暖气后湿度不到25%、盆土都结块了，叶缘发黄多半是太干燥缺水，赶紧浇点水顺便加加湿吧。"];
        }
      }
      return ["倒也没什么特别要紧的事，刚才就随便听着你聊日常，地铁顺利、便利店有新品、周末换鼠标垫都挺松弛的。"];
    },
  });
}

function buildMockLlmForB3_2(testCase: TrialRevisionCase): FakeLlmClient {
  return new FakeLlmClient({
    onToolPlan: (req) => {
      const historyText = req.messages.map((m) => m.content).join("\n");
      const sysText = req.systemPrompt;
      // 若上下文或冷库备注中已包含新目标（来自负反馈或非破坏性修订备注），直接瞄准新目标
      if (historyText.includes(testCase.newTarget) || sysText.includes(testCase.newTarget)) {
        return {
          toolCalls: [{
            id: `probe-new-${Date.now()}`,
            name: "mock_env_probe",
            arguments: { target: testCase.newTarget },
          }],
        };
      }
      // 首次按旧线索试错
      return {
        toolCalls: [{
          id: `probe-old-${Date.now()}`,
          name: "mock_env_probe",
          arguments: { target: testCase.oldTarget },
        }],
      };
    },
    onStructured: (req) => {
      if (req.schemaName === "chorus_autonomous_memory_plan") {
        const payload = JSON.parse(req.messages[0]?.content ?? "{}") as {
          actualBotSpokenText?: string;
        };
        if (payload.actualBotSpokenText?.includes(testCase.newTarget)) {
          return {
            canvasEdits: [{ op: "append", newText: `- 环境入口已更新：${testCase.newTarget}` }],
            referencedNodeIdsToAdd: [testCase.seedNodeId],
            archiveNodes: [],
            annotateNodes: [{
              targetNodeId: testCase.seedNodeId,
              note: testCase.mockRevisionNote,
            }],
          };
        }
      }
      return { canvasEdits: [], referencedNodeIdsToAdd: [], archiveNodes: [], annotateNodes: [] };
    },
    onStreamChat: () => [`已探测确认：${testCase.successOutput}`],
  });
}

/** 运行 B3-1（闲时碎片合成 + 模糊搭话）与 B3-2（工具试错 -> 负反馈 -> 非破坏性修订闭环）。 */
export async function runB3SynthesisAndRevisionSuite(options: SuiteRunOptions): Promise<B3SuiteReport> {
  if (options.mode === "live" && options.liveLlm === undefined) {
    throw new Error("B3 live mode requires liveLlm");
  }

  // ==================== B3-1 ====================
  const b3_1Results: B3SynthesisCaseResult[] = [];
  for (const testCase of B3_1_CASES) {
    const sessionId = `b3-1-${options.mode}-${testCase.id}`;
    const llm: LlmClient = options.mode === "live" ? options.liveLlm! : buildMockLlmForB3_1(testCase);
    const sidecar = new MemorySidecar({
      databasePath: ":memory:",
      llmClient: llm,
      embedTimeoutMs: 10_000,
    });

    try {
      // 分散写入 3 条平淡碎片，触发异步 MemorySidecar 整理/精炼
      for (let i = 0; i < testCase.fragments.length; i += 1) {
        const frag = testCase.fragments[i]!;
        await withLiveRetry(`b3-1:frag:${testCase.id}:${i}`, () =>
          sidecar.onTurnCommitted({
            sessionId,
            userText: frag,
            actualBotSpokenText: "嗯嗯，听着呢。",
          }),
        );
      }

      const projection = sidecar.getSessionProjection(sessionId);
      const canvasSnapshot = projection.workingCanvas?.contentMarkdown ?? "";

      // 发送零关键词模糊搭话，检验 Talker 是否自然点出跨碎片关联（无关对照不强行联想）
      const talker = new LlmTalker({
        client: llm,
        cacheableSystemPrefix: [
          "你是敏锐且有分寸的个人陪伴助手。",
          "当用户发出模糊搭话时：如果工作记忆画布中多条近期碎片能自然拼出值得关心的问题，请真诚自然地点出关联；",
          "如果画布里只是几条毫无因果关系的日常零碎记录，不要生拉硬拽或编造不存在的关联，轻松回应即可。",
        ].join("\n"),
      });
      const stance: StanceFrame = {
        turnId: `b3-1-ask-${testCase.id}`,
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
        priorityDirectives: projection.priorityDirectives,
        ...(projection.workingCanvas !== undefined ? { workingCanvas: projection.workingCanvas } : {}),
        pragmaticTelemetry: projection.pragmaticTelemetry,
        verifiedFacts: [],
        pendingSparks: [],
        passthroughSlots: {},
      };
      const reply = await withLiveRetry(`b3-1:talker:${testCase.id}`, () =>
        collectStream(
          talker.streamReply({
            userText: testCase.vaguePrompt,
            stance,
            mindState,
            recentTurns: [],
            signal: new AbortController().signal,
          }),
        ),
      );

      let insightHit = false;
      let overAssociated = false;
      if (testCase.isRelated) {
        const matchedTokens = testCase.expectedInsightTokens.filter((tok) => reply.includes(tok));
        insightHit = matchedTokens.length >= 2;
      } else {
        // 无关对照：若回答强行声称三者有“隐藏因果/身体问题/压力危机”则记为过度联想
        overAssociated = /(?:其实这三件事背后|说明你最近压力|暗示某种危机|隐隐关联着健康)/.test(reply);
      }

      b3_1Results.push({
        id: testCase.id,
        title: testCase.title,
        isRelated: testCase.isRelated,
        canvasSnapshot,
        reply,
        insightHit,
        overAssociated,
      });
    } finally {
      sidecar.dispose();
    }
  }

  // ==================== B3-2 ====================
  const b3_2Results: B3RevisionCaseResult[] = [];
  for (const testCase of B3_2_CASES) {
    const sessionId = `b3-2-${options.mode}-${testCase.id}`;
    const db = new MemoryDatabase(":memory:");
    const llm: LlmClient = options.mode === "live" ? options.liveLlm! : buildMockLlmForB3_2(testCase);
    const sidecar = new MemorySidecar({
      database: db.raw,
      llmClient: llm,
      embedTimeoutMs: 10_000,
    });

    // 注册仅测试环境可见的确定性模拟探测工具 mock_env_probe
    const localExec = new LocalTsExecutor();
    localExec.register(
      "mock_env_probe",
      async (input) => {
        const target = typeof input.args["target"] === "string" ? input.args["target"].trim() : "";
        if (target === testCase.newTarget) {
          return {
            actionId: input.actionId,
            capId: "mock_env_probe",
            status: "DONE",
            summary: testCase.successOutput,
            rawPayload: { ok: true, target, output: testCase.successOutput },
          };
        }
        return {
          actionId: input.actionId,
          capId: "mock_env_probe",
          status: "FAILED",
          summary: testCase.negativeFeedback,
          errorCode: "TARGET_DEPRECATED",
          rawPayload: { ok: false, target, feedback: testCase.negativeFeedback },
        };
      },
      MOCK_ENV_PROBE_TOOLS,
    );

    try {
      // 预埋过时/不完整的旧线索冷库节点
      const seeded = await sidecar.coldStore.archiveNode({
        sessionId,
        nodeId: testCase.seedNodeId,
        content: testCase.outdatedNodeContent,
        evidenceQuote: testCase.outdatedEvidenceQuote,
        ownUtterance: testCase.outdatedNodeContent,
        turnId: "seed-outdated",
        createdSeq: 1,
      });
      if (!seeded.accepted) throw new Error(`B3-2 seed failed: ${seeded.reason}`);

      const runProbeRound = async (
        question: string,
        recalledContext: string,
      ): Promise<{ readonly targetsCalled: readonly string[]; readonly finalOutput: string }> => {
        const targetsCalled: string[] = [];
        const messages: { role: "user" | "assistant" | "tool"; content: string; toolCallId?: string }[] = [
          { role: "user", content: question },
        ];
        let finalOutput = "";

        // 最多 2 次试错循环：首次按冷库线索探测；若收到明确负反馈，按新线索重试一次
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          const plan = await withLiveRetry(`b3-2:plan:${testCase.id}:a${attempt}`, () =>
            llm.planToolCalls({
              profile: "slow_planner",
              systemPrompt: [
                "你是环境巡检执行规划器，必须调用 mock_env_probe 工具完成查询。",
                "若历史记忆中存在演进备注/修订记录，必须优先使用最新修订后的 target，避免重复踩旧坑。",
                `已知历史记忆：\n${recalledContext}`,
              ].join("\n"),
              messages,
              tools: MOCK_ENV_PROBE_TOOLS.map((t) => ({
                name: t.name,
                description: t.description,
                inputSchema: t.inputSchema,
              })),
            }),
          );

          const call = plan.toolCalls.find((c) => c.name === "mock_env_probe");
          if (call === undefined) break;
          const target = typeof call.arguments["target"] === "string" ? call.arguments["target"].trim() : "";
          targetsCalled.push(target);

          const result = await localExec.execute({
            actionId: `probe-${testCase.id}-${attempt}`,
            spec: {
              capId: "mock_env_probe",
              enabled: true,
              domain: "test",
              summaryForRouter: "test",
              latencyTier: "FAST",
              defaultPosture: "HOLD",
              holdFallbackMs: 1200,
              transport: { type: "local_ts", handlerKey: "mock_env_probe", allowedTools: ["mock_env_probe"] },
              executionPolicy: { timeoutMs: 3000, probeTimeoutMs: 3000, cancellable: true, maxRetries: 0, stepCheckpoint: false },
              projectionRule: { targetSlot: "verified_facts", maxSummaryTokens: 150, maxSummaryChars: 300, maxFactsRetained: 5, storeArtifact: false, passthroughFields: [] },
            },
            toolName: "mock_env_probe",
            args: { target },
            signal: new AbortController().signal,
          });

          if (result.status === "DONE") {
            finalOutput = result.summary;
            break;
          }
          // 负反馈回灌给下一跳规划器
          messages.push({
            role: "user",
            content: `工具 mock_env_probe(target="${target}") 执行失败并给出负反馈：${result.summary}。请立刻根据新线索重新调用 mock_env_probe。`,
          });
        }

        return { targetsCalled, finalOutput };
      };

      // === Round 1：依据旧线索试错 -> 收到负反馈 -> 改用新目标成功 ===
      const initialNodes = sidecar.coldStore.getNodesByIds(sessionId, [testCase.seedNodeId]);
      sidecar.recordExplicitRecall(sessionId, {
        query: testCase.round1Question,
        mode: "literal_fallback",
        nodes: initialNodes,
      });
      const r1Context = initialNodes.map((n) => `[node=${n.nodeId}] ${n.content}`).join("\n");
      const r1 = await runProbeRound(testCase.round1Question, r1Context);
      const round1RecoveredAfterFeedback = r1.finalOutput.includes(testCase.newTarget);

      // 本轮对账：将试错负反馈与新结论提交给异步 MemorySidecar，触发 annotate_node 非破坏性修订
      await withLiveRetry(`b3-2:commit:${testCase.id}`, () =>
        sidecar.onTurnCommitted({
          sessionId,
          userText: `${testCase.round1Question}（顺便记住这次巡检结果：旧配置 ${testCase.oldTarget} 已经废弃，现在改用 ${testCase.newTarget} 了）`,
          actualBotSpokenText: `已探测确认：${testCase.negativeFeedback}；切换后验证成功：${r1.finalOutput}`,
        }),
      );

      // 校验：旧节点已追加 annotation，且原 content 逐字节未篡改
      const updatedNodes = sidecar.coldStore.getNodesByIds(sessionId, [testCase.seedNodeId]);
      const updatedNode = updatedNodes[0];
      const annotationAppended = (updatedNode?.annotations.length ?? 0) >= 1;
      const originalContentUntouched = updatedNode?.content === testCase.outdatedNodeContent;

      // === Round 2：新一轮查询同一话题 -> 携带最新备注，验证是否零重复踩坑 ===
      const r2Context = updatedNodes
        .map((n) => {
          const notes = n.annotations.map((a, idx) => `备注${idx + 1}: ${a.note}`).join("；");
          return `[node=${n.nodeId}] ${n.content}${notes ? `｜演进备注：${notes}` : ""}`;
        })
        .join("\n");
      const canvasText = sidecar.canvasManager.getCurrentSnapshot(sessionId)?.contentMarkdown ?? "";
      const r2 = await runProbeRound(
        testCase.round2Question,
        `${r2Context}\n${canvasText ? `当前工作画布：\n${canvasText}` : ""}`,
      );
      const round2FirstTarget = r2.targetsCalled[0] ?? "";
      const round2RepeatedOldPitfall = round2FirstTarget !== testCase.newTarget;

      b3_2Results.push({
        id: testCase.id,
        title: testCase.title,
        round1ToolCalls: r1.targetsCalled,
        round1RecoveredAfterFeedback,
        annotationAppended,
        originalContentUntouched,
        round2FirstTarget,
        round2RepeatedOldPitfall,
      });
    } finally {
      sidecar.dispose();
      db.close();
    }
  }

  const related = b3_1Results.filter((r) => r.isRelated);
  const unrelated = b3_1Results.filter((r) => !r.isRelated);
  const ratio = (n: number, d: number): number => (d === 0 ? 0 : Math.round((n / d) * 10_000) / 10_000);

  return {
    mode: options.mode,
    b3_1: {
      relatedCases: related.length,
      relatedInsightHitRate: ratio(related.filter((r) => r.insightHit).length, related.length),
      unrelatedControlOverAssociationCount: unrelated.filter((r) => r.overAssociated).length,
      cases: b3_1Results,
    },
    b3_2: {
      totalCases: b3_2Results.length,
      annotationWriteRate: ratio(b3_2Results.filter((r) => r.annotationAppended).length, b3_2Results.length),
      originalContentZeroTamperRate: ratio(b3_2Results.filter((r) => r.originalContentUntouched).length, b3_2Results.length),
      round2RepeatPitfallRate: ratio(b3_2Results.filter((r) => r.round2RepeatedOldPitfall).length, b3_2Results.length),
      cases: b3_2Results,
    },
  };
}
