import { performance } from "node:perf_hooks";
import { getCurrentTurnTrace, type Tier1RouterCard } from "@chorus-bot/contracts";
import type { LlmClient } from "@chorus-bot/llm";
import { Step0DecisionSchema, type Step0Decision, type Step0Router } from "./silent-kernel.js";

const DEFAULT_STEP0_TIMEOUT_MS = 5_000;

export interface DefaultStep0RouterOptions {
  readonly timeoutMs?: number;
}

export interface FastPreFilterInput {
  readonly userText: string;
  readonly activeActions: readonly { readonly actionId: string }[];
}

const PURE_CANCEL_PATTERN = /^(?:(?:先)?(?:算了|不用了?|不需要了?|别查了?|别搜了?|别找了?|别弄了?|别搞了?|别画了?|别做了?|别写了?|停(?:下|止)?|取消|打住|到此为止|先放下|不用继续|不要继续))(?:不用了?|不需要了?)?(?:吧|啦|了)?$/u;
const LOW_SIGNAL_PATTERN = /^(?:嗯+|哦+|噢+|啊+|呀+|哈+|嘿+|呵呵+|嘻嘻+|好的?|好嘞|行|可以|是的?|对|对的|没错|收到|了解|明白|谢谢|谢啦|多谢|ok+|okay|yes|yep|yeah|sure|k)$/iu;
const FORMAT_CONTINUATION_PATTERN = /(?:整理|排版|格式|列表|表格|分成|分为|第.{0,6}(?:行|点|段)|写上|加上|附上|保留|去掉|语气|简洁|简短|详细|换个说法)/u;
const NEW_LOOKUP_PATTERN = /(?:查(?!到)|搜|检索|多少钱|是多少|怎么样|为什么|是否|有没有)/u;
const QUOTE_PREFIX_PATTERN = /^\s*\[(?:引用|转发消息)/u;
const VAGUE_REFERENCE_PATTERN = /(?:这个|那个|这段|那条|这张|这位|那位|它|其)/u;
const QUOTED_MEDIA_PLACEHOLDER_PATTERN = /\[(?:图片|视频|文件|附件|语音)\]/u;
const EXPLICIT_REVISION_PATTERN = /(?:不对|不是这个|还是改成|还是改为)/u;
const PREEMPTIVE_CONTEXT_PATTERN = /(?:不对|不是这个|还是改成|还是改为|换个话题|换话题|说点别的|聊点别的|先说别的|先聊别的|先看这个|先弄这个|先做另一|推翻)/u;

function isFormattingContinuation(userText: string): boolean {
  const lines = userText.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
  return lines.length > 0
    && lines.every((line) => FORMAT_CONTINUATION_PATTERN.test(line))
    && !NEW_LOOKUP_PATTERN.test(userText);
}

function hasPureCancelCue(userText: string): boolean {
  return userText.split(/\r?\n/u).some((line) => PURE_CANCEL_PATTERN.test(compactText(line)));
}

function compactText(text: string): string {
  return text.replace(/[\s\p{P}]/gu, "").trim();
}

function directDecision(): Step0Decision {
  return {
    intentNature: "CHAT_OR_VENT",
    posture: "DIRECT",
    holdTimeoutMs: 0,
    actionsToSpawn: [],
    actionsToCancel: [],
    missingCapabilities: [],
  };
}

/**
 * 只短路高精度、整句匹配的低信号输入。这里位于 Step0Router 内，kernel 的
 * Promise.all 仍会执行每个 sidecar.prefetch；快筛绝不绕过记忆预取。
 */
export function tryFastPreFilter(input: FastPreFilterInput): Step0Decision | null {
  const compact = compactText(input.userText);
  if (input.activeActions.length > 0 && isFormattingContinuation(input.userText)) {
    // 只调整旧结果的呈现方式，不取消旧动作，也不重复发起事实检索。
    return directDecision();
  }
  if (QUOTE_PREFIX_PATTERN.test(input.userText)
    && (VAGUE_REFERENCE_PATTERN.test(input.userText) || QUOTED_MEDIA_PLACEHOLDER_PATTERN.test(input.userText))
    && !NEW_LOOKUP_PATTERN.test(input.userText)) {
    // 模糊引用或只有媒体占位符时没有可执行实体，不能替用户自行检索/转换。
    return directDecision();
  }
  if (input.activeActions.length > 0 && PURE_CANCEL_PATTERN.test(compact)) {
    return {
      ...directDecision(),
      intentNature: "PURE_CANCEL",
      posture: "PREEMPT",
      actionsToCancel: input.activeActions.map((action) => action.actionId),
      suggestedAngle: "简短确认已停止当前任务",
    };
  }
  if (input.activeActions.length > 0 || input.userText.trim().length === 0) return null;
  const characters = Array.from(compact);
  const punctuationOrEmojiOnly = /^[\s\p{P}\p{S}\p{Extended_Pictographic}\uFE0F]+$/u.test(input.userText);
  if (punctuationOrEmojiOnly || (characters.length <= 12 && LOW_SIGNAL_PATTERN.test(compact))) {
    return directDecision();
  }
  return null;
}

function withoutWhitespace(text: string): string {
  return text.replace(/\s+/gu, "");
}

/** 模型输出之后的业务硬门，不能依赖 Prompt 自觉遵守。 */
export function sanitizeStep0Decision(
  decision: Step0Decision,
  knownCapIds: readonly string[],
  userText: string,
  routerCards: readonly Tier1RouterCard[] = [],
  activeActions?: Parameters<Step0Router["decide"]>[0]["activeActions"],
): Step0Decision {
  const activeIds = new Set((activeActions ?? []).map((action) => action.actionId));
  const actionsToCancel = activeActions === undefined
    ? decision.actionsToCancel
    : decision.actionsToCancel.filter((actionId) => activeIds.has(actionId));
  const known = new Set(knownCapIds);
  const source = withoutWhitespace(userText);
  const missing = new Set(decision.missingCapabilities);
  let actionsToSpawn = decision.actionsToSpawn.filter((action) => {
    if (!known.has(action.capId)) {
      missing.add(action.capId);
      return false;
    }
    const evidence = withoutWhitespace(action.triggerEvidence);
    return evidence.length > 0 && source.includes(evidence);
  });

  const chatOrCancel = decision.intentNature === "CHAT_OR_VENT" || decision.intentNature === "PURE_CANCEL";
  if (chatOrCancel) actionsToSpawn = [];
  let posture = chatOrCancel
    ? actionsToCancel.length > 0 ? "PREEMPT" : "DIRECT"
    : decision.posture;
  if (!chatOrCancel && actionsToSpawn.length > 0 && EXPLICIT_REVISION_PATTERN.test(userText)) {
    // 明确否定旧请求后的新可执行请求仍是 PREEMPT；新动作允许保留，
    // 旧活跃动作由 kernel 按 PREEMPT 语义统一取消。
    posture = "PREEMPT";
  } else if (
    !chatOrCancel
    && decision.posture === "PREEMPT"
    && actionsToCancel.length === 0
    && actionsToSpawn.length > 0
    && !PREEMPTIVE_CONTEXT_PATTERN.test(userText)
    && !hasPureCancelCue(userText)
  ) {
    // “重新/再次”本身不是取消或改口。无取消证据的新请求回到能力默认姿态。
    const firstCapId = actionsToSpawn[0]?.capId;
    posture = routerCards.find((card) => card.capId === firstCapId)?.defaultPosture ?? "BRIDGE";
  }
  if (actionsToSpawn.length === 0 && posture !== "PREEMPT") posture = "DIRECT";

  return {
    ...decision,
    posture,
    holdTimeoutMs: posture === "HOLD" ? decision.holdTimeoutMs : 0,
    actionsToSpawn,
    actionsToCancel,
    missingCapabilities: [...missing],
  };
}

/**
 * Step 0 的唯一职责是“决定以什么姿态回应”，而不是规划具体工具参数。
 * 因而 prompt 中只序列化 Tier1RouterCard；transport、allowedTools、JSON Schema
 * 等 Tier 2 信息无法进入快核上下文，避免上下文膨胀并稳定 150~300ms 延迟预算。
 */
export class DefaultStep0Router implements Step0Router {
  private readonly timeoutMs: number;

  public constructor(
    private readonly llm: LlmClient,
    options: DefaultStep0RouterOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_STEP0_TIMEOUT_MS;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new RangeError("Step 0 timeoutMs 必须是正有限数");
    }
  }

  public async decide(params: Parameters<Step0Router["decide"]>[0]): Promise<Step0Decision> {
    const trace = getCurrentTurnTrace();
    if (trace !== undefined) trace.tStep0Start ??= performance.now();
    const fast = tryFastPreFilter(params);
    if (fast !== null) {
      if (trace !== undefined) trace.tStep0End ??= performance.now();
      return fast;
    }

    const routerCards = params.routerCards.map((card) => ({
      capId: card.capId,
      domain: card.domain,
      summary: card.summaryForRouter,
      latency: card.latencyTier,
      posture: card.defaultPosture,
      holdFallbackMs: card.holdFallbackMs,
    }));
    const controller = new AbortController();
    const abortFromCaller = (): void => controller.abort(params.signal?.reason);
    if (params.signal?.aborted === true) abortFromCaller();
    else params.signal?.addEventListener("abort", abortFromCaller, { once: true });
    const timer = setTimeout(
      () => controller.abort(new Error(`Step 0 exceeded ${this.timeoutMs}ms`)),
      this.timeoutMs,
    );

    try {
      if (trace !== undefined) trace.step0Attempts += 1;
      const decision = await this.llm.generateStructured({
        profile: "step0_fast",
        schema: Step0DecisionSchema,
        schemaName: "step0_decision",
        disableReasoning: true,
        temperature: 0,
        maxOutputTokens: 500,
        systemPrompt: [
          "你是 Chorus Bot 的 Step 0 姿态路由器，不是工具规划器。",
          "仅根据对话、活跃任务和能力名片输出受限 JSON，不得创造未登记 capId。",
          "默认保守：无法证明需要外部能力时，必须输出 intentNature=CHAT_OR_VENT、posture=DIRECT、actionsToSpawn=[]。",
          "输出必须只是一个 JSON 对象，不要 Markdown 或解释。字段严格使用 posture、intentNature、holdTimeoutMs、actionsToSpawn、actionsToCancel、missingCapabilities、suggestedAngle。",
          "intentNature 只能是 CHAT_OR_VENT、PURE_CANCEL、EXPLICIT_TOOL_REQUEST、IMPLICIT_FACT_GAP。EXPLICIT_TOOL_REQUEST 是同句明确可执行请求；IMPLICIT_FACT_GAP 是确实缺少外部事实才能回答，二者才可规划工具。",
          "用户询问可核验的外部设定、剧情、产品或商业事实，或明确要求基于外部资料论证时，若当前上下文不足，应选 IMPLICIT_FACT_GAP，不能因默认保守而压成 CHAT_OR_VENT。单纯如何评价、怎么看、有感觉吗等主观讨论仍选 CHAT_OR_VENT。",
          "posture 只能是 DIRECT、HOLD、BRIDGE、PREEMPT；holdTimeoutMs 是非负整数毫秒。actionsToSpawn 每项只能含 actionId、capId、intent、triggerEvidence，不要添加 params。triggerEvidence 必须逐字摘录当前用户原话中直接触发该能力的连续片段。没有内容的数组输出 []。",
          "无工具示例：{\"posture\":\"DIRECT\",\"intentNature\":\"CHAT_OR_VENT\",\"holdTimeoutMs\":0,\"actionsToSpawn\":[],\"actionsToCancel\":[],\"missingCapabilities\":[],\"suggestedAngle\":\"简短自然回应\"}。",
          "DIRECT：无需外部能力即可答；HOLD：约 1.5 秒的单一快查；BRIDGE：明显耗时检索/创作；PREEMPT：用户叫停、撤回或推翻旧任务。",
          "以下类别默认禁止触发工具：带天气、金额、行情等领域词的情绪吐槽；对 Bot 自身行为、话多或思考过程的元评价；玩梗、反问、纯引用接茬；只要求调整旧结果的格式、顺序、详略或展示字段的续问。领域词出现不等于工具请求，格式化续问不重复检索。",
          "PURE_CANCEL 铁律：叫停旧任务时，在 actionsToCancel 中列出过期 actionId，actionsToSpawn 必须为 []。严禁因历史上下文残留关键词顺手新开工具；只有同一句明确提出全新可执行请求才属于新请求。",
          "明确否定旧请求（如“不对”“不是这个”“还是改成/改为”）后再提出新可执行请求时才属于改口：posture=PREEMPT，允许保留新请求动作。单独说“重新”“再次”或重复同一请求不属于改口，不要误判为 PREEMPT。",
          "actionId 必须稳定且唯一，intent 是用户可理解的短意图。缺少能力时填 missingCapabilities，绝不可建议前台声称‘没有这个功能’。",
          "suggestedAngle 给拟人表达一个简短角度，不要生成最终答案。",
        ].join("\n"),
        messages: [{
          role: "user",
          content: JSON.stringify({
            currentUserText: params.userText,
            recentTurns: params.recentTurns.slice(-6),
            activeActions: params.activeActions,
            capabilityCards: routerCards,
          }),
        }],
        signal: controller.signal,
      });
      return sanitizeStep0Decision(
        decision,
        params.routerCards.map((card) => card.capId),
        params.userText,
        params.routerCards,
        params.activeActions,
      );
    } catch {
      // 格式抖动、上游错误与超时均 deterministic fallback；ALS 记录降级标记，
      // 绝不能让单个 Turn 以未捕获 StructuredOutputError 终止。
      if (trace !== undefined) trace.step0FallbackUsed = true;
      return directDecision();
    } finally {
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", abortFromCaller);
      if (trace !== undefined) trace.tStep0End ??= performance.now();
    }
  }
}
