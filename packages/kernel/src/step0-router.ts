import { performance } from "node:perf_hooks";
import { getCurrentTurnTrace, type Tier1RouterCard } from "@chorus-bot/contracts";
import type { LlmClient } from "@chorus-bot/llm";
import { Step0DecisionSchema, type Step0Decision, type Step0Router } from "./silent-kernel.js";

const DEFAULT_STEP0_TIMEOUT_MS = 5_000;

export interface DefaultStep0RouterOptions {
  readonly timeoutMs?: number;
  /**
   * 降级到确定性 DIRECT 时的观测回调，收到导致降级的原始错误。
   * 默认只打一行 warn；组合根可据此把原因送到调试台或遥测。
   */
  readonly onFallback?: (error: unknown) => void;
}

const defaultFallbackReporter = (error: unknown): void => {
  console.warn("[step0] 降级为确定性 DIRECT：", error instanceof Error ? error.message : error);
};

export interface FastPreFilterInput {
  readonly userText: string;
  readonly activeActions: readonly { readonly actionId: string }[];
}

const PURE_CANCEL_PATTERN =
  /^(?:(?:先)?(?:算了|不用了?|不需要了?|别查了?|别搜了?|别找了?|别弄了?|别搞了?|别画了?|别做了?|别写了?|停(?:下|止)?|取消|打住|到此为止|先放下|不用继续|不要继续))(?:不用了?|不需要了?)?(?:吧|啦|了)?$/u;
/** 只针对前台发言的停止短语；有活跃任务时不据此取消后台任务，交给模型判断。 */
const FRONT_STOP_PATTERN = /^(?:别说了?|别讲了?|住嘴|闭嘴)(?:吧|啦|了)?$/u;
const LOW_SIGNAL_PATTERN =
  /^(?:嗯+|哦+|噢+|啊+|呀+|哈+|嘿+|呵呵+|嘻嘻+|好的?|好嘞|行|可以|是的?|对|对的|没错|收到|了解|明白|谢谢|谢啦|多谢|ok+|okay|yes|yep|yeah|sure|k)$/iu;
const FORMAT_CONTINUATION_PATTERN =
  /(?:整理|排版|格式|列表|表格|分成|分为|第.{0,6}(?:行|点|段)|写上|加上|附上|保留|去掉|语气|简洁|简短|详细|换个说法)/u;
const NEW_LOOKUP_PATTERN = /(?:查(?!到)|搜|检索|多少钱|是多少|怎么样|为什么|是否|有没有)/u;
const QUOTE_PREFIX_PATTERN = /^\s*\[(?:引用|转发消息)/u;
const VAGUE_REFERENCE_PATTERN = /(?:这个|那个|这段|那条|这张|这位|那位|它|其)/u;
const QUOTED_MEDIA_PLACEHOLDER_PATTERN = /\[(?:图片|视频|文件|附件|语音)\]/u;
const PREEMPTIVE_CONTEXT_PATTERN =
  /(?:不对|不是这个|还是改成|还是改为|换个话题|换话题|说点别的|聊点别的|先说别的|先聊别的|先看这个|先弄这个|先做另一|推翻)/u;

function isFormattingContinuation(userText: string): boolean {
  const lines = userText
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return (
    lines.length > 0 &&
    lines.every((line) => FORMAT_CONTINUATION_PATTERN.test(line)) &&
    !NEW_LOOKUP_PATTERN.test(userText)
  );
}

function compactText(text: string): string {
  return text.replace(/[\s\p{P}]/gu, "").trim();
}

function directDecision(): Step0Decision {
  return {
    intentNature: "CHAT_OR_VENT",
    posture: "DIRECT",
    interruptCurrentSpeech: false,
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
  if (
    QUOTE_PREFIX_PATTERN.test(input.userText) &&
    (VAGUE_REFERENCE_PATTERN.test(input.userText) ||
      QUOTED_MEDIA_PLACEHOLDER_PATTERN.test(input.userText)) &&
    !NEW_LOOKUP_PATTERN.test(input.userText)
  ) {
    // 模糊引用或只有媒体占位符时没有可执行实体，不能替用户自行检索/转换。
    return directDecision();
  }
  if (input.activeActions.length > 0 && PURE_CANCEL_PATTERN.test(compact)) {
    // 真值表行 1：纯叫停活跃任务。取消集来自权威 activeActions，
    // 发言姿态保持 DIRECT，打断由 interruptCurrentSpeech 正交表达。
    return {
      ...directDecision(),
      intentNature: "PURE_CANCEL",
      interruptCurrentSpeech: true,
      actionsToCancel: input.activeActions.map((action) => action.actionId),
      suggestedAngle: "简短确认已停止当前任务",
    };
  }
  if (
    input.activeActions.length === 0 &&
    compact.length > 0 &&
    (PURE_CANCEL_PATTERN.test(compact) || FRONT_STOP_PATTERN.test(compact))
  ) {
    // 真值表行 3：没有后台任务，只打断前台发言或叫停话题。
    return {
      ...directDecision(),
      intentNature: "PURE_CANCEL",
      interruptCurrentSpeech: true,
      suggestedAngle: "简短确认已停止当前话题",
    };
  }
  if (input.activeActions.length > 0 || input.userText.trim().length === 0) return null;
  const characters = Array.from(compact);
  const punctuationOrEmojiOnly = /^(?:[\s\p{P}\p{S}\p{Extended_Pictographic}]|\uFE0F)+$/u.test(
    input.userText,
  );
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
  let actionsToCancel =
    activeActions === undefined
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

  const chatOrCancel =
    decision.intentNature === "CHAT_OR_VENT" || decision.intentNature === "PURE_CANCEL";
  // 真值表 R2：闲聊/吐槽与纯叫停绝不规划新动作。
  if (chatOrCancel) actionsToSpawn = [];

  let interruptCurrentSpeech = decision.interruptCurrentSpeech;
  // 真值表 R2：PURE_CANCEL 必然打断当前发言。
  if (decision.intentNature === "PURE_CANCEL") interruptCurrentSpeech = true;

  if (
    !chatOrCancel &&
    actionsToSpawn.length > 0 &&
    actionsToCancel.length === 0 &&
    activeActions !== undefined &&
    activeActions.length > 0 &&
    PREEMPTIVE_CONTEXT_PATTERN.test(userText)
  ) {
    // 真值表行 2：活跃任务仍在时明确改口重做，模型漏列取消集时由清洗层
    // 按权威 activeActions 补齐，不让旧任务在后台空跑。
    actionsToCancel = activeActions.map((action) => action.actionId);
  }
  // 真值表 R1：取消活跃任务必然伴随前台打断对齐。
  if (actionsToCancel.length > 0) interruptCurrentSpeech = true;

  let posture: Step0Decision["posture"];
  if (chatOrCancel || actionsToSpawn.length === 0) {
    // 真值表 R2/R3：无新动作时姿态归一化为 DIRECT。
    posture = "DIRECT";
  } else if (decision.posture === "DIRECT") {
    // 真值表行 2/行 4：有新动作时姿态按新任务能力默认姿态决定（BRIDGE 或 HOLD）。
    const firstCapId = actionsToSpawn[0]?.capId;
    posture = routerCards.find((card) => card.capId === firstCapId)?.defaultPosture ?? "BRIDGE";
  } else {
    posture = decision.posture;
  }

  return {
    ...decision,
    posture,
    interruptCurrentSpeech,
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
  private readonly onFallback: (error: unknown) => void;

  public constructor(
    private readonly llm: LlmClient,
    options: DefaultStep0RouterOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_STEP0_TIMEOUT_MS;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new RangeError("Step 0 timeoutMs 必须是正有限数");
    }
    this.onFallback = options.onFallback ?? defaultFallbackReporter;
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
          "输出必须只是一个 JSON 对象，不要 Markdown 或解释。字段严格使用 posture、intentNature、interruptCurrentSpeech、holdTimeoutMs、actionsToSpawn、actionsToCancel、missingCapabilities、suggestedAngle。",
          "intentNature 只能是 CHAT_OR_VENT、PURE_CANCEL、EXPLICIT_TOOL_REQUEST、IMPLICIT_FACT_GAP。EXPLICIT_TOOL_REQUEST 是同句明确可执行请求；IMPLICIT_FACT_GAP 是确实缺少外部事实才能回答，二者才可规划工具。",
          "用户询问可核验的外部设定、剧情、产品或商业事实，或明确要求基于外部资料论证时，若当前上下文不足，应选 IMPLICIT_FACT_GAP，不能因默认保守而压成 CHAT_OR_VENT。单纯如何评价、怎么看、有感觉吗等主观讨论仍选 CHAT_OR_VENT。",
          "posture 只能是 DIRECT、HOLD、BRIDGE，它只决定本轮如何开口回复，与是否取消旧任务、是否打断当前发言完全无关：DIRECT 无需外部能力即可答；HOLD 约 1.5 秒的单一快查；BRIDGE 明显耗时检索/创作。holdTimeoutMs 是非负整数毫秒。",
          "interruptCurrentSpeech 是独立布尔信号：用户叫停、撤回、推翻旧任务，或明确要求停止当前话题/发言时为 true，其余一律 false。actionsToCancel 非空时它必须为 true。",
          "actionsToSpawn 每项只能含 actionId、capId、intent、triggerEvidence，不要添加 params。triggerEvidence 必须逐字摘录当前用户原话中直接触发该能力的连续片段。没有内容的数组输出 []。",
          '无工具闲聊示例：{"posture":"DIRECT","intentNature":"CHAT_OR_VENT","interruptCurrentSpeech":false,"holdTimeoutMs":0,"actionsToSpawn":[],"actionsToCancel":[],"missingCapabilities":[],"suggestedAngle":"简短自然回应"}。',
          '纯叫停示例（有活跃任务，用户说“算了别查了”）：{"posture":"DIRECT","intentNature":"PURE_CANCEL","interruptCurrentSpeech":true,"holdTimeoutMs":0,"actionsToSpawn":[],"actionsToCancel":["<活跃任务 actionId>"],"missingCapabilities":[],"suggestedAngle":"简短确认已停止"}。',
          "改口重做示例（旧任务仍活跃，用户说“别画水彩了，改画赛博朋克”）：posture 按新任务给 BRIDGE 或 HOLD，intentNature=EXPLICIT_TOOL_REQUEST，interruptCurrentSpeech=true，actionsToCancel 列出旧任务 actionId，actionsToSpawn 规划新任务。取消旧任务与暖场新任务必须同时成立。",
          "空闲重试示例（旧任务已结束，用户说“再查一次/重新画一张”）：posture 按新任务给 BRIDGE 或 HOLD，interruptCurrentSpeech=false，actionsToCancel=[]，actionsToSpawn 规划新任务。",
          "以下类别默认禁止触发工具：带天气、金额、行情等领域词的情绪吐槽；对 Bot 自身行为、话多或思考过程的元评价；玩梗、反问、纯引用接茬；只要求调整旧结果的格式、顺序、详略或展示字段的续问。领域词出现不等于工具请求，格式化续问不重复检索。",
          "PURE_CANCEL 铁律：叫停旧任务时，在 actionsToCancel 中列出过期 actionId，actionsToSpawn 必须为 []，posture 必须为 DIRECT。严禁因历史上下文残留关键词顺手新开工具；只有同一句明确提出全新可执行请求才属于新请求。",
          "明确否定旧请求（如“不对”“不是这个”“还是改成/改为”）后再提出新可执行请求属于改口：interruptCurrentSpeech=true，actionsToCancel 列出仍活跃的旧任务，同时保留新请求动作。单独说“重新”“再次”或重复同一请求不属于改口：仅当旧任务仍活跃时才取消它并 interruptCurrentSpeech=true；旧任务已结束时不得取消、不得打断。",
          "actionId 必须稳定且唯一，intent 是用户可理解的短意图。缺少能力时填 missingCapabilities，绝不可建议前台声称‘没有这个功能’。",
          "unavailableCapabilities 列出当前已登记但暂不可用的能力（探活失败、缺密钥或已禁用）。用户明确要求这些能力时：不得规划动作（actionsToSpawn=[]），posture=DIRECT，把对应 capId 填入 missingCapabilities，suggestedAngle 提示坦诚说明该能力暂时不可用。",
          "若 capabilityCards 中包含 memory_recall，请遵守双存储客观物理分工：workingCanvas 与 Archived Chapters 是有损压缩的导航视图，记录最新演进状态与宏观时间脉络；底层冷库（经 memory_recall 检索）保存无损逐字原文、完整事件清单、精确时间戳与发言人归属。时间维上，若最新演进状态与早期某条原话存在状态变更冲突，以时间戳更新的证据为准；保真维上，画布或章节目录未提及某早期细节并不代表该事件未发生，当需要核实精确日期、专有名词、发言人归属、具体细节或跨时段完整清单时，应优先立项 memory_recall（posture=HOLD）查阅冷库原文，而不是仅凭有损摘要直接断言或抢答；若是普通闲聊/吐槽，则不要误触发 memory_recall。",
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
              ...(params.priorityDirectivesSummary !== undefined &&
              params.priorityDirectivesSummary.length > 0
                ? { priorityDirectives: params.priorityDirectivesSummary }
                : {}),
              ...(params.workingCanvasMarkdown !== undefined &&
              params.workingCanvasMarkdown.trim().length > 0
                ? { workingCanvas: params.workingCanvasMarkdown }
                : {}),
              unavailableCapabilities: (params.unavailableCapabilities ?? []).map((card) => ({
                capId: card.capId,
                domain: card.domain,
                summary: card.summaryForRouter,
              })),
            }),
          },
        ],
        signal: controller.signal,
      });
      return sanitizeStep0Decision(
        decision,
        params.routerCards.map((card) => card.capId),
        params.userText,
        params.routerCards,
        params.activeActions,
      );
    } catch (error) {
      // 格式抖动、上游错误与超时均 deterministic fallback；ALS 记录降级标记，
      // 绝不能让单个 Turn 以未捕获 StructuredOutputError 终止。
      // 但降级原因必须留痕：静默 fallback 会把"模型不可用"伪装成"无需工具的 DIRECT"。
      if (trace !== undefined) trace.step0FallbackUsed = true;
      this.reportFallback(error);
      return directDecision();
    } finally {
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", abortFromCaller);
      if (trace !== undefined) trace.tStep0End ??= performance.now();
    }
  }

  /** 观测回调自身出错也不能破坏确定性降级。 */
  private reportFallback(error: unknown): void {
    try {
      this.onFallback(error);
    } catch {
      // 忽略：降级语义优先于观测。
    }
  }
}
