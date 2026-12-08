import type { LlmClient } from "@chorus-bot/llm";
import { Step0DecisionSchema, type Step0Decision, type Step0Router } from "./silent-kernel.js";

/**
 * Step 0 的唯一职责是“决定以什么姿态回应”，而不是规划具体工具参数。
 * 因而 prompt 中只序列化 Tier1RouterCard；transport、allowedTools、JSON Schema
 * 等 Tier 2 信息无法进入快核上下文，避免上下文膨胀并稳定 150~300ms 延迟预算。
 */
export class DefaultStep0Router implements Step0Router {
  public constructor(private readonly llm: LlmClient) {}

  public async decide(params: Parameters<Step0Router["decide"]>[0]): Promise<Step0Decision> {
    const routerCards = params.routerCards.map((card) => ({
      capId: card.capId,
      domain: card.domain,
      summary: card.summaryForRouter,
      latency: card.latencyTier,
      posture: card.defaultPosture,
      holdFallbackMs: card.holdFallbackMs,
    }));

    const decision = await this.llm.generateStructured({
      profile: "step0_fast",
      schema: Step0DecisionSchema,
      schemaName: "step0_decision",
      disableReasoning: true,
      temperature: 0,
      maxOutputTokens: 400,
      systemPrompt: [
        "你是 Chorus Bot 的 Step 0 姿态路由器，不是工具规划器。",
        "仅根据对话、活跃任务和能力名片输出受限 JSON，不得创造未登记 capId。",
        "输出必须只是一个 JSON 对象，不要 Markdown 或解释。字段名严格使用 posture（不是 mode）、holdTimeoutMs、actionsToSpawn、actionsToCancel、missingCapabilities、suggestedAngle。",
        "posture 只能是 DIRECT、HOLD、BRIDGE、PREEMPT；holdTimeoutMs 是非负整数毫秒；actionsToSpawn 每项只能含 actionId、capId、intent，不要添加 params；没有内容的数组输出 []。",
        "无工具示例：{\"posture\":\"DIRECT\",\"holdTimeoutMs\":0,\"actionsToSpawn\":[],\"actionsToCancel\":[],\"missingCapabilities\":[],\"suggestedAngle\":\"简短自然回应\"}。",
        "DIRECT：无需外部能力即可答；HOLD：1.5 秒左右单一快查；BRIDGE：明显耗时检索/创作；PREEMPT：用户打断、撤回或推翻旧任务。",
        "需要新能力时填 actionsToSpawn，actionId 必须稳定且唯一，intent 是用户可理解的短意图。",
        "用户推翻旧任务时，在 actionsToCancel 中列出过期 actionId。",
        "缺少能力时填 missingCapabilities，绝不可建议前台声称‘没有这个功能’。",
        "suggestedAngle 给拟人表达一个简短角度，不要生成最终答案。",
      ].join("\n"),
      messages: [
        {
          role: "user",
          content: JSON.stringify({
            currentUserText: params.userText,
            recentTurns: params.recentTurns.slice(-6),
            activeActions: params.activeActions,
            capabilityCards: routerCards,
          }),
        },
      ],
      ...(params.signal === undefined ? {} : { signal: params.signal }),
    });

    return this.sanitizeDecision(decision, params.routerCards.map((card) => card.capId));
  }

  /**
   * 即使结构化模型违反业务约束，也不能让不存在的 capId 进入慢核。
   * 未登记能力被折叠为 missingCapabilities；HOLD 没有任何新任务时退化为 DIRECT，
   * 否则前台会无意义地静默 1800ms。这里是确定性兜底，不依赖 Prompt 自觉。
   */
  private sanitizeDecision(decision: Step0Decision, knownCapIds: readonly string[]): Step0Decision {
    const known = new Set(knownCapIds);
    const missing = new Set(decision.missingCapabilities);
    const actionsToSpawn = decision.actionsToSpawn.filter((action) => {
      if (known.has(action.capId)) return true;
      missing.add(action.capId);
      return false;
    });
    const posture = decision.posture === "HOLD" && actionsToSpawn.length === 0
      ? "DIRECT"
      : decision.posture;
    return {
      ...decision,
      posture,
      holdTimeoutMs: posture === "HOLD" ? decision.holdTimeoutMs : 0,
      actionsToSpawn,
      missingCapabilities: [...missing],
    };
  }
}
