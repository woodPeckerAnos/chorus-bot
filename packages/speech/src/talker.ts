import type { MindState, PriorityDirective, StanceFrame } from "@chorus-bot/contracts";
import type { LlmClient, LlmMessage, LlmToolDefinition, StreamChatRequest } from "@chorus-bot/llm";
import type {
  SpeechConversationTurn,
  Talker,
  TalkerRequest,
  TalkerStreamEvent,
} from "./speech-gate.js";

/**
 * 生产与 LoCoMo 基准语义同构的双维度记忆存储客观物理分工说明（纯客观架构事实，零机械规则清单）。
 * - 时间维：状态变更冲突以时间戳更新的证据为准（防过时旧原文推翻最新状态）；
 * - 保真维：画布/章节目录有损漏记不代表未发生，精确细节与清单应以已查回冷库原文为准。
 */
export const MEMORY_STORAGE_ARCHITECTURE_NOTE = [
  "记忆存储物理分工：WorkingCanvas 与 Archived Chapters 是有损压缩的导航视图，记录人物最新演进状态与宏观时间脉络；底层冷库（经 memory_recall 检索）保存无损逐字原文、完整事件清单、精确时间戳与发言人归属。",
  "时间维上，若最新演进状态与早期某条原话存在状态变更冲突，以时间戳更新的证据为准；保真维上，画布或章节目录未提及某早期细节不代表该事件未发生，核实精确日期、专有名词、发言人归属、具体细节或跨时段完整清单时，应结合冷库原文作答，避免仅凭有损摘要直接断言。",
].join("");

const DEFAULT_CACHEABLE_SYSTEM_PREFIX = [
  "你是 Chorus 的自然语言表达器。使用与用户一致的语言，清晰、真诚、简洁。",
  "你只能表达已确认的信息，不得捏造工具执行结果、外部事实、记忆或能力状态。",
  MEMORY_STORAGE_ARCHITECTURE_NOTE,
  "动态数据使用 {{slot_xxx}} 模板；必须原样保留双花括号和槽位名，由下游确定性水合。",
].join("\n\n");

export interface LlmTalkerOptions {
  readonly client: LlmClient;
  /** 静态 persona。它会被原样放入可缓存前缀，不混入 MindState。 */
  readonly cacheableSystemPrefix?: string;
  /** cacheableSystemPrefix 的语义别名；同时提供时以前者为准。 */
  readonly persona?: string;
  /** 可选工具定义列表；与同模型 Cache-Safe Fork 整理共享同一份字节一致定义。 */
  readonly tools?: readonly LlmToolDefinition[];
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
  /** 是否禁用上游思考流；默认 true 维持既有低延迟行为，设为 false 时透传 thought_delta。 */
  readonly disableReasoning?: boolean;
}

/**
 * 主 Talker 与同模型 Cache-Safe Fork 整理共享的稳定前缀构造入参（单一事实源）。
 */
export interface TalkerStablePrefixInput {
  readonly cacheableSystemPrefix: string;
  readonly priorityDirectives: readonly PriorityDirective[];
  readonly recentTurns: readonly SpeechConversationTurn[];
  readonly tools?: readonly LlmToolDefinition[];
}

/**
 * Wire 层 100% 字节一致的稳定前缀结构：
 * `persona (system) → priorityDirectives (system, 可选) → committed recentTurns` + `tools`。
 */
export interface TalkerStablePrefix {
  readonly cacheableSystemPrefix: string;
  readonly prioritySystemContext?: string;
  readonly messages: readonly LlmMessage[];
  readonly tools?: readonly LlmToolDefinition[];
  /** 与主 Talker 保持一致的推理开关，供变体 A Fork 整理原样复用。 */
  readonly disableReasoning?: boolean;
}

/**
 * 前缀单一事实源（无副作用纯函数）：
 * 同时供主回复（`LlmTalker.buildLlmRequest`）与同模型 Fork 整理（`CacheSafeForkConsolidator`）调用，
 * 保证两者在 Wire 层的 `persona → priorityDirectives → committed recentTurns` 与 `tools` 定义
 * 100% 逐字节一致，最大化上游 Prompt Prefix-Cache 命中率。
 */
export function buildTalkerStablePrefix(input: TalkerStablePrefixInput): TalkerStablePrefix {
  const prioritySystemContext = buildPrioritySystemContextFromDirectives(input.priorityDirectives);
  const messages: readonly LlmMessage[] = input.recentTurns.map((turn) => ({
    role: turn.role,
    content: turn.text,
  }));
  return {
    cacheableSystemPrefix: input.cacheableSystemPrefix,
    ...(prioritySystemContext !== undefined ? { prioritySystemContext } : {}),
    messages,
    ...(input.tools !== undefined ? { tools: input.tools } : {}),
  };
}

/** 把静态 persona 与每个 turn 的认知快照严格分开的 Talker。 */
export class LlmTalker implements Talker {
  public readonly cacheableSystemPrefix: string;
  public readonly tools: readonly LlmToolDefinition[] | undefined;
  private readonly client: LlmClient;
  private readonly temperature: number | undefined;
  private readonly maxOutputTokens: number | undefined;
  private readonly disableReasoning: boolean;

  public constructor(options: LlmTalkerOptions);
  public constructor(
    client: LlmClient,
    cacheableSystemPrefix: string,
    options?: Pick<LlmTalkerOptions, "temperature" | "maxOutputTokens" | "tools">,
  );
  public constructor(
    optionsOrClient: LlmTalkerOptions | LlmClient,
    cacheableSystemPrefix?: string,
    extra: Pick<LlmTalkerOptions, "temperature" | "maxOutputTokens" | "tools"> = {},
  ) {
    if ("streamChat" in optionsOrClient) {
      this.client = optionsOrClient;
      this.cacheableSystemPrefix = cacheableSystemPrefix ?? DEFAULT_CACHEABLE_SYSTEM_PREFIX;
      this.tools = extra.tools;
      this.temperature = extra.temperature;
      this.maxOutputTokens = extra.maxOutputTokens;
      this.disableReasoning = true;
    } else {
      this.client = optionsOrClient.client;
      this.cacheableSystemPrefix =
        optionsOrClient.cacheableSystemPrefix ??
        optionsOrClient.persona ??
        DEFAULT_CACHEABLE_SYSTEM_PREFIX;
      this.tools = optionsOrClient.tools;
      this.temperature = optionsOrClient.temperature;
      this.maxOutputTokens = optionsOrClient.maxOutputTokens;
      this.disableReasoning = optionsOrClient.disableReasoning ?? true;
    }
  }

  /** 基于当前 MindState 与已提交 recentTurns 构造与主回复 100% 字节一致的稳定前缀，供 Fork 整理直接复用。 */
  public buildStablePrefix(
    mindState: Pick<MindState, "priorityDirectives">,
    recentTurns: readonly SpeechConversationTurn[],
    disableReasoning = this.disableReasoning,
  ): TalkerStablePrefix {
    return {
      ...buildTalkerStablePrefix({
        cacheableSystemPrefix: this.cacheableSystemPrefix,
        priorityDirectives: mindState.priorityDirectives,
        recentTurns,
        ...(this.tools !== undefined ? { tools: this.tools } : {}),
      }),
      // 若由 buildLlmRequest 传入单次生效值，则稳定前缀快照必须与本次 Talker Wire 请求一致；
      // 缺省仍沿用构造期配置，保持脚本探针和旧版调用方兼容，绝不触碰 ExecutiveLoop 的 Fork 配置。
      disableReasoning,
    };
  }

  public async *streamReply(request: TalkerRequest): AsyncIterable<string> {
    if (request.signal.aborted) {
      return;
    }
    const llmRequest = this.buildLlmRequest(request);
    for await (const chunk of this.client.streamChat(llmRequest)) {
      if (request.signal.aborted) {
        return;
      }
      yield chunk;
    }
  }

  /** 分轨流式输出：优先透传底层模型的 thought/speech 事件流，避免思维链混入正文守卫。 */
  public async *streamReplyEvents(request: TalkerRequest): AsyncIterable<TalkerStreamEvent> {
    if (request.signal.aborted) {
      return;
    }
    const llmRequest = this.buildLlmRequest(request);
    if (this.client.streamChatEvents !== undefined) {
      for await (const event of this.client.streamChatEvents(llmRequest)) {
        if (request.signal.aborted) {
          return;
        }
        yield event;
      }
      return;
    }
    for await (const chunk of this.client.streamChat(llmRequest)) {
      if (request.signal.aborted) {
        return;
      }
      yield { type: "speech", text: chunk };
    }
  }

  /** 公开纯构造过程，便于测试缓存边界与 posture 提示，不需要真实模型。 */
  public buildLlmRequest(request: TalkerRequest): StreamChatRequest {
    const effectiveDisableReasoning = resolvePerCallDisableReasoning(
      request,
      this.disableReasoning,
    );
    const stablePrefix = this.buildStablePrefix(
      request.mindState,
      request.recentTurns,
      effectiveDisableReasoning,
    );
    return {
      profile: "talker_chat",
      disableReasoning: effectiveDisableReasoning,
      // KV Cache 保护顺序：1. 静态 persona → 2. 低频 Priority 护栏 → 3. recentTurns → 4. 动态尾部
      cacheableSystemPrefix: stablePrefix.cacheableSystemPrefix,
      ...(stablePrefix.prioritySystemContext !== undefined
        ? { prioritySystemContext: stablePrefix.prioritySystemContext }
        : {}),
      dynamicSystemContext:
        request.executiveDirective !== undefined
          ? buildExecutiveDynamicSystemContext(request)
          : request.speechDirective === undefined
            ? buildDynamicSystemContext(request.stance, request.mindState)
            : buildDirectiveDynamicSystemContext(request),
      dynamicContextAtTail: true,
      messages: appendCurrentTurnMessage(stablePrefix.messages, request.userText, request.stance),
      ...(stablePrefix.tools !== undefined ? { tools: stablePrefix.tools } : {}),
      ...(this.temperature !== undefined ? { temperature: this.temperature } : {}),
      ...(this.maxOutputTokens !== undefined ? { maxOutputTokens: this.maxOutputTokens } : {}),
      signal: request.signal,
    };
  }
}

/**
 * 解析单次 Talker 请求最终生效的 `disableReasoning` 参数：
 * 1. 若调用方显式透传 `request.think` 或 `request.executiveDirective.think`：
 *    - `"off"` -> `true`（强制关闭本次 Talker 推理，秒出首字并稳定命中无思考缓存桶）；
 *    - `"on"`  -> `false`（显式开启本次 Talker 推理，保留复杂长回复表达质量）；
 * 2. 若走 Freehand 解耦发言路径（携带 `executiveDirective`）但未传 `think`，严格按默认值 `"off"` -> `true`；
 * 3. 若走旧版非 `executiveDirective` 兼容路径且未传 `think`，沿用构造期默认 `defaultDisableReasoning`。
 *
 * 注：此逻辑仅作用于独立 Talker 的 `StreamChatRequest`，绝不影响 `buildStablePrefix`、
 * `ExecutiveLoop` 自身推理开关或 `CacheSafeForkConsolidator` 变体 A 契约。
 */
function resolvePerCallDisableReasoning(
  request: TalkerRequest,
  defaultDisableReasoning: boolean,
): boolean {
  const explicitThink = request.think ?? request.executiveDirective?.think;
  if (explicitThink === "on") return false;
  if (explicitThink === "off") return true;
  if (request.executiveDirective !== undefined) return true;
  return defaultDisableReasoning;
}

/**
 * 从 `MindState.emotionalState.emotion` 提取覆写式单槽位情绪描述（禁止再以重复快照堆积进 Memories）。
 */
export function formatEmotionSlotFromMindState(mindState: MindState): string | undefined {
  const raw = mindState.emotionalState["emotion"];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Readonly<Record<string, unknown>>;
  const mood = typeof record["mood"] === "string" ? record["mood"] : undefined;
  if (mood === undefined) return undefined;
  const valence = typeof record["valence"] === "number" ? record["valence"].toFixed(2) : "0.00";
  const arousal = typeof record["arousal"] === "number" ? record["arousal"].toFixed(2) : "0.00";
  const affinity = typeof record["affinity"] === "number" ? record["affinity"].toFixed(2) : "0.00";
  const band = typeof record["affinityBand"] === "string" ? record["affinityBand"] : "neutral";
  return `当前情绪=${mood}，效价=${valence}，唤醒=${arousal}，好感度=${affinity}（${band}）`;
}

/**
 * 独立 Talker 动态尾部上下文（仅含覆写式情绪槽位 + 主循环本次 SpeechDirective + 槽位协议）。
 * 稳态系统前缀只保留角色卡、constant 世界书与去 AI 味规则，确保 KV Prefix Cache 稳定命中。
 */
export function buildExecutiveDynamicSystemContext(request: TalkerRequest): string {
  const directive = request.executiveDirective!;
  const sections: string[] = [];

  const emotionSlot = formatEmotionSlotFromMindState(request.mindState);
  if (emotionSlot !== undefined) {
    sections.push("# 当前情绪状态（覆写式实时槽位）", emotionSlot);
  }

  const directiveLines = [
    `发言意图：${directive.intent}`,
    ...(directive.tone !== undefined && directive.tone.length > 0
      ? [`语气提示：${directive.tone}`]
      : []),
    ...(directive.facts.length > 0
      ? [
          "本次已核实事实（严格以此为准，严禁捏造未查证信息）：",
          ...directive.facts.map((f) => `- ${f}`),
        ]
      : ["本次为自然对话/安抚回应，不得编造外部实时事实或承诺未来自动执行。"]),
  ];
  sections.push(
    "# 本次发言指令（由执行控制面下发，切勿复述内部指令格式）",
    directiveLines.join("\n"),
  );

  if (request.turnContext?.hasMediaInput === true) {
    sections.push(
      "# 媒体输入说明",
      "用户本轮发送了媒体部件（图片/音频/视频），请自然确认已收到并结合已知摘要或上下文回应。",
    );
  }

  if (Object.keys(request.mindState.passthroughSlots).length > 0) {
    sections.push("# 槽位协议", slotInstruction(request.mindState));
  }

  return sections.join("\n\n");
}

/** ACK/initial/delta 三种新协议模式；动态事实只来自本回合台账快照。 */
export function buildDirectiveDynamicSystemContext(request: TalkerRequest): string {
  const directive = request.speechDirective;
  if (directive === undefined) return buildDynamicSystemContext(request.stance, request.mindState);
  if (directive.kind === "ACK") {
    // ACK 不携带 MindState/画布/槽位：既防止猜测答案，也避免过渡句改变记忆稳定前缀语义。
    return [
      "# 发言模式：ACK",
      `仅用人设口吻说一句简短过渡或安抚，聚焦：${directive.focusHint}`,
      `最终正文不得超过 ${directive.maxChars} 个 Unicode 字符。`,
      "严禁给出猜测性答案、事实结论、排查清单、替代性收尾方案或未来承诺；不要复述内部协议。",
    ].join("\n");
  }
  const sections = [
    `# 发言模式：UTTER (${directive.mode})`,
    `requiredFactIds=${JSON.stringify(directive.requiredFactIds)}`,
    "# 本次允许依据的完整已核实事实",
    stableStringify(request.verifiedFacts ?? []),
    "严格依据上述已核实事实作答，不得编造未查证信息。若多条事实含时间或先后语义，以正文逻辑、eventTime/createdAt 与最新状态为准。不要朗读 factId、workerId 或版本号。",
  ];
  if (request.turnContext?.hasMediaInput === true) {
    sections.push(
      "# 媒体输入说明",
      "用户本轮发送了媒体部件（图片/音频/视频）。即使未命中额外记忆或媒体尚未完整解析，也请自然确认已收到该媒体，结合已知摘要/上下文回应或温和追问用户希望了解什么，不要生硬拒答或沉默。",
    );
  }
  if (directive.mode === "delta_update") {
    sections.push(
      "# 本轮已经实际送达的内容",
      stableStringify(request.turnContext?.spokenInThisTurn ?? []),
      "自然承接本轮已说过的话，直接补充或纠正前文，不重复已讲过的铺垫；只表达本次新增 requiredFactIds 带来的实质增量。",
    );
  }
  sections.push("# 槽位协议", slotInstruction(request.mindState));
  return sections.join("\n\n");
}

/**
 * 组装低频变动的 Priority 护栏上下文（仅在存在生效规则时返回）。
 * 明确标注为最高优先硬约束，独立于模型自主整理的自由画布。
 */
export function buildPrioritySystemContextFromDirectives(
  priorityDirectives: readonly PriorityDirective[],
): string | undefined {
  if (priorityDirectives.length === 0) {
    return undefined;
  }
  const lines = [
    "# Priority 最高优先硬约束（用户/系统显式钉选，严禁违背）",
    ...priorityDirectives.map(
      (directive, index) => `${index + 1}. [${directive.source}] ${directive.ruleText}`,
    ),
  ];
  return lines.join("\n");
}

export function buildPrioritySystemContext(mindState: MindState): string | undefined {
  return buildPrioritySystemContextFromDirectives(mindState.priorityDirectives);
}

export function buildDynamicSystemContext(stance: StanceFrame, mindState: MindState): string {
  // 探活降级后，用户要的能力确实不可用：此时坦诚说明“暂时用不了”才是真话，
  // 继续套用“严禁声称不能”会让 Bot 假装能做或编造结果。
  const missingCapabilities = stance.missingCapabilities;
  const sections: string[] = [];

  if (
    mindState.workingCanvas !== undefined &&
    mindState.workingCanvas.contentMarkdown.trim().length > 0
  ) {
    sections.push(
      `# 工作记忆画布（v${mindState.workingCanvas.canvasVersion}，${mindState.workingCanvas.charCount}/${mindState.workingCanvas.hardLimitChars} 字）`,
      MEMORY_STORAGE_ARCHITECTURE_NOTE,
      mindState.workingCanvas.contentMarkdown,
    );
  }

  if (mindState.pragmaticTelemetry.length > 0) {
    // 纯客观提及频次注脚，不写死任何机械禁令，由模型结合语境自主把握分寸感。
    const footnotes = mindState.pragmaticTelemetry.map((item) => {
      const initiator = item.lastInitiatedBy === undefined ? "未知" : item.lastInitiatedBy;
      return `- ${item.cueKey}：近3小时提及 ${item.mentionsInLast3h} 次（其中Bot主动 ${item.botMentionsInLast3h} 次），近7天提及 ${item.mentionsInLast7d} 次，最近发起方=${initiator}`;
    });
    sections.push("# 客观语用遥测（近期提及频次注脚，供自然把握分寸）", footnotes.join("\n"));
  }

  sections.push(
    "# 当前表达决策",
    `posture=${stance.posture}; interrupt=${stance.interruptCurrentSpeech ? "true" : "false"}; stateVersion=${mindState.stateVersion}; turnId=${stance.turnId}`,
    postureInstruction(stance),
    interruptInstruction(stance),
    "# 动态约束",
    stance.forbidClaimingIncapacity || stance.posture === "BRIDGE"
      ? [
          "严禁声称自己不能、无法、查不了、没这功能、不具备能力或无法访问；不能用能力缺失作为回答。缺失能力名单只是内部调度信息，不要照读。",
          ...(missingCapabilities.length > 0
            ? ["唯一例外是“本轮暂不可用的能力”小节列出的能力：只对它们可以坦诚说明暂时用不了。"]
            : []),
        ].join("")
      : "不要虚假声明能力范围；只描述当前已确认的事实。",
    stance.forbidGuessingFacts || stance.posture === "BRIDGE"
      ? "严禁猜测、推测或编造事实。verifiedFacts 与已水合槽位之外的具体值都不得虚构。"
      : "区分事实与表达性建议，不要把不确定内容写成已发生的事实。",
    "不得承诺未来会提醒、通知、跟进、查询或完成某事；描述当前可说清的内容即可。",
    "# 槽位协议",
    slotInstruction(mindState),
    "只有引用动态槽位值时才输出 {{slot_xxx}}；禁止创造未列出的占位符，禁止输出 {{unknown}} 或残缺花括号。槽位值由系统替换，不要自行编造。",
    "# 最新 MindState（动态、不可缓存）",
    stableStringify(mindState),
  );
  if (missingCapabilities.length > 0) {
    sections.push(
      "# 本轮暂不可用的能力",
      `missingCapabilities=${missingCapabilities.join(", ")}：用户本轮要求的这些能力当前确实不可用（外部服务未就绪）。应坦诚、简短地说明“暂时还用不了”，不要编造结果，不要承诺稍后自动完成，也不要说成永久没有该功能。`,
    );
  }
  if (stance.suggestedAngle !== undefined) {
    sections.push("# 建议表达角度", stance.suggestedAngle);
  }
  return sections.join("\n\n");
}

function postureInstruction(stance: StanceFrame): string {
  switch (stance.posture) {
    case "BRIDGE":
      return [
        "当前是 BRIDGE：在后台动作仍进行时也要先给用户提供自然、有用的衔接。",
        "绝不能否认能力（例如“我查不了”“没这功能”），绝不编造执行进度、结果或事实，也不许诺稍后完成。",
        "优先解释已确认的信息和可立即给出的内容；确需动态结果时使用已列出的槽位，不要用空泛道歉填充。",
      ].join("\n");
    case "HOLD":
      return [
        "当前是 HOLD 的完整回答生成：必须把用户问题完整答透，覆盖已知背景、关键步骤与限制，不得只给一句等待提示。",
        "inflightActions 不代表可以敷衍回答；不要要求用户无意义地等待，也不要预告未来交付。",
      ].join("\n");
    case "DIRECT":
      return [
        "当前是 DIRECT：直接、完整地回答最新输入，不描述内部 posture、worker、Spark 或版本号。",
        "若 pendingSparks 中有 OPPORTUNISTIC 项，可在不打断主线的前提下自然顺嘴带出 summary 中的已确认进展；不要朗读 sparkId/capId，不要把它改成未来承诺。",
      ].join("\n");
  }
}

/** 打断是与 posture 正交的信号：只约束“如何承接被打断的上下文”，不改变开口姿态。 */
function interruptInstruction(stance: StanceFrame): string {
  if (!stance.interruptCurrentSpeech) {
    return "interrupt=false：用户没有打断你，正常承接上下文即可。";
  }
  return [
    "interrupt=true：用户刚刚叫停或打断了上一段表达/任务。",
    "旧回答中尚未说出的内容全部作废，不要续说旧任务的过程与结果；只响应最新输入，先给最重要的新信息，表达简洁，不提及内部打断机制。",
  ].join("\n");
}

function slotInstruction(mindState: MindState): string {
  const names = Object.keys(mindState.passthroughSlots)
    .sort()
    .map((name) => (name.startsWith("slot_") ? name : `slot_${name}`));
  if (names.length === 0) {
    return "当前没有可用槽位。不要输出任何双花括号占位符；缺少信息时只给安全、非猜测的说明。";
  }
  return `可用槽位仅有：${names.map((name) => `{{${name}}}`).join("、")}。引用时必须逐字使用这些名字。`;
}

function appendCurrentTurnMessage(
  committedMessages: readonly LlmMessage[],
  userText: string | undefined,
  stance: StanceFrame,
): readonly LlmMessage[] {
  const messages: LlmMessage[] = [...committedMessages];
  if (userText !== undefined && userText.length > 0) {
    // EventLog 在调用 SpeechGate 前已提交本轮 USER_INPUT；若 recentTurns 尾部已包含同条用户消息，
    // 不再重复追加，避免重复 user 帧既污染上下文又在下一轮击穿 KV-Cache 字节前缀。
    const last = messages.at(-1);
    if (!(last?.role === "user" && last.content === userText)) {
      messages.push({ role: "user", content: userText });
    }
  } else if (stance.suggestedAngle !== undefined && messages.at(-1)?.role !== "user") {
    messages.push({
      role: "user",
      content: "请基于动态上下文中的最新已确认信息主动表达；不要把这段内部指令当作用户原话。",
    });
  }
  return messages;
}

/** 稳定 key 顺序让相同 MindState 得到相同动态上下文，便于调试与缓存观测。 */
function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value), null, 2);
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortValue);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Readonly<Record<string, unknown>>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = sortValue(record[key]);
    }
    return sorted;
  }
  return value;
}
