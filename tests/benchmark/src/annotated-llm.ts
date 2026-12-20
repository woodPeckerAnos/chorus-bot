import { MindStateSchema, type MindState } from "@chorus-bot/contracts";
import { tryFastPreFilter, type Step0Decision } from "@chorus-bot/kernel";
import type {
  LlmClient,
  StreamChatRequest,
  ToolPlanRequest,
  ToolPlanResponse,
} from "@chorus-bot/llm";
import { preprocessForMemory } from "@chorus-bot/plugin-memory";
import type { ReplayItem } from "./timeline.js";
import { logicalTurnText } from "./timeline.js";
import type { WorkerProfile } from "./schema.js";

export const WORKER_DELAY_MS: Readonly<Record<WorkerProfile, number>> = {
  FAST: 900,
  MEDIUM: 3500,
  LONG: 10_000,
  TIMEOUT: 6000,
};

/**
 * 无密钥架构基线：真实 DefaultStep0Router/LlmTalker 仍运行，但模型输出由黄金标签
 * 和确定性文本替代。报告会把路由语义指标标为 not_evaluated，避免自我打分。
 */
export class AnnotatedLlmClient implements LlmClient {
  readonly #decisions: Step0Decision[];
  readonly #profilesByIntent = new Map<string, WorkerProfile>();
  readonly #profilesByUserText = new Map<string, WorkerProfile>();
  readonly #rememberByUserText = new Map<string, boolean>();
  readonly #expectedTexts: string[];
  /** 每个已确认事实/每个 Spark 只播报一次，避免桩把旧结果反复当成新回答。 */
  readonly #spokenFacts = new Set<string>();
  readonly #spokenSparks = new Set<string>();

  public constructor(
    items: readonly ReplayItem[],
    memorySeeds: readonly { readonly userText: string }[] = [],
  ) {
    for (const seed of memorySeeds) {
      const ownUtterance = preprocessForMemory(seed.userText).ownUtterance;
      this.#rememberByUserText.set(ownUtterance, true);
    }
    const handles = items.filter((item) => item.kind === "HANDLE");
    this.#expectedTexts = [];
    this.#decisions = [];
    const activeActions: { actionId: string }[] = [];
    for (const item of handles) {
      const expectation = item.expectation;
      const message = item.messages.at(-1);
      if (expectation === undefined || message === undefined)
        throw new Error("HANDLE 缺少标签或消息");
      const actionId = `${message.id}:action`;
      const capId = expectation.capabilityIds?.[0];
      if (expectation.tool === "REQUIRED" && capId === undefined) {
        throw new Error(`${message.id}: REQUIRED 必须标注 capabilityIds`);
      }
      const userText = logicalTurnText(item.messages);
      const ownUtterance = preprocessForMemory(userText).ownUtterance;
      const remember = expectation.remember !== false;
      const known = this.#rememberByUserText.get(ownUtterance);
      this.#rememberByUserText.set(
        ownUtterance,
        known === undefined ? remember : known || remember,
      );

      // 快筛是生产 Router 的确定性前置层，不是一次模型调用；标注桩必须消费
      // 同样的逻辑边界，不能把被短路的标签留在 FIFO 中伪装成模型输出。
      const fast = tryFastPreFilter({ userText, activeActions });
      if (fast !== null) {
        // 快筛的取消集来自权威 activeActions（真值表行 1）；消费后同步模拟状态。
        if (fast.actionsToCancel.length > 0) {
          const cancelled = new Set(fast.actionsToCancel);
          for (let index = activeActions.length - 1; index >= 0; index -= 1) {
            if (cancelled.has(activeActions[index]?.actionId ?? "")) activeActions.splice(index, 1);
          }
        }
        continue;
      }
      this.#expectedTexts.push(userText);
      const profile =
        expectation.workerProfile ?? (capId === "creative_image_gen" ? "LONG" : "MEDIUM");
      const intent = `${message.id}: ${expectation.note ?? userText.slice(0, 120)}`;
      const expectedCancel = expectation.expectedCancel === true;
      const cancelledIds = expectedCancel ? activeActions.map((action) => action.actionId) : [];
      if (expectation.tool === "REQUIRED" && capId !== undefined) {
        this.#profilesByIntent.set(intent, profile);
        this.#profilesByUserText.set(userText, profile);
      }
      // 真值表行 1/3：叫停/前台打断是 PURE_CANCEL；行 2：改口重做保留新动作。
      const intentNature =
        expectation.tool === "REQUIRED"
          ? "EXPLICIT_TOOL_REQUEST"
          : expectedCancel || expectation.expectedInterrupt === true
            ? "PURE_CANCEL"
            : "CHAT_OR_VENT";
      this.#decisions.push({
        intentNature,
        posture: expectation.posture ?? "DIRECT",
        interruptCurrentSpeech: expectation.expectedInterrupt === true || cancelledIds.length > 0,
        holdTimeoutMs: expectation.posture === "HOLD" ? 1800 : 0,
        actionsToSpawn:
          expectation.tool === "REQUIRED" && capId !== undefined
            ? [{ actionId, capId, intent, triggerEvidence: userText }]
            : [],
        actionsToCancel: cancelledIds,
        missingCapabilities: [],
        ...(expectation.note === undefined ? {} : { suggestedAngle: expectation.note }),
      });
      if (expectedCancel) activeActions.length = 0;
      if (expectation.tool === "REQUIRED" && capId !== undefined) {
        activeActions.push({ actionId });
      }
    }
  }

  public get remainingDecisionCount(): number {
    return this.#decisions.length;
  }

  public readonly generateStructured: LlmClient["generateStructured"] = async (request) => {
    if (request.schemaName === "chorus_autonomous_memory_plan") {
      // V2 记忆整理在 annotated 下按黄金标签决定是否写入冷库与画布，
      // 严守零语义枚举原则，并验证“remember=false 的噪音是否进入长期记忆”。
      const userText = readMemoryUserText(request.messages);
      const ownUtterance = preprocessForMemory(userText).ownUtterance;
      await sleep(0, request.signal);
      const remember =
        ownUtterance.length > 0 && (this.#rememberByUserText.get(ownUtterance) ?? false);
      return request.schema.parse(
        remember
          ? {
              canvasEdits: [{ op: "append", newText: `- ${ownUtterance.slice(0, 120)}` }],
              referencedNodeIdsToAdd: [],
              archiveNodes: [
                {
                  content: `用户：${ownUtterance}`.slice(0, 480),
                  evidenceQuote: ownUtterance,
                },
              ],
              annotateNodes: [],
            }
          : {
              canvasEdits: [],
              referencedNodeIdsToAdd: [],
              archiveNodes: [],
              annotateNodes: [],
            },
      );
    }
    if (request.schemaName === "chorus_canvas_compaction") {
      await sleep(0, request.signal);
      return request.schema.parse({ canvasEdits: [{ op: "append", newText: "" }] });
    }
    if (request.schemaName !== "step0_decision") {
      throw new Error(`标注回放不支持结构化负载 ${request.schemaName}`);
    }
    const decision = this.#decisions.shift();
    if (decision === undefined) throw new Error("Step 0 调用次数超过黄金集标签数");
    const userText = readCurrentUserText(request.messages);
    const expected = this.#expectedTexts.shift();
    if (expected !== undefined && userText !== expected) {
      // 把决策放回队列无意义：直接失败能暴露聚合/顺序实现错误。
      throw new Error(
        `Step 0 输入顺序不匹配：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(userText)}`,
      );
    }
    await sleep(0, request.signal);
    return request.schema.parse(decision);
  };

  public readonly planToolCalls: LlmClient["planToolCalls"] = async (request) => {
    const intent = request.messages.at(-1)?.content ?? "";
    const historicalText = request.messages
      .slice(0, -1)
      .reverse()
      .find((message) => this.#profilesByUserText.has(message.content))?.content;
    const profile =
      this.#profilesByIntent.get(intent) ??
      (historicalText === undefined ? undefined : this.#profilesByUserText.get(historicalText)) ??
      "MEDIUM";
    const tool = request.tools[0];
    if (tool === undefined) return { toolCalls: [], finalSummary: "没有可调用的已登记工具。" };
    await sleep(0, request.signal);
    return {
      toolCalls: [
        {
          id: `controlled-${profile}`,
          name: tool.name,
          arguments: { delayMs: WORKER_DELAY_MS[profile], benchmarkProfile: profile },
        },
      ],
    };
  };

  public readonly streamChat = (request: StreamChatRequest): AsyncIterable<string> => {
    const client = this;
    return (async function* (): AsyncIterable<string> {
      if (request.signal?.aborted) return;
      const context = request.dynamicSystemContext ?? "";
      const directiveKind = /# 发言模式：ACK/u.test(context)
        ? "ACK"
        : /# 发言模式：UTTER/u.test(context)
          ? "UTTER"
          : undefined;
      const directiveFacts = directiveKind === "UTTER" ? readDirectiveFacts(context) : [];
      const directiveFact = directiveFacts.find(
        (item) =>
          !item.text.includes("执行失败") && !client.#spokenFacts.has(`factId:${item.factId}`),
      );
      const directiveFailure = directiveFacts.find(
        (item) =>
          item.text.includes("执行失败") && !client.#spokenFacts.has(`factId:${item.factId}`),
      );
      const posture = /posture=(DIRECT|HOLD|BRIDGE);/u.exec(context)?.[1] ?? "DIRECT";
      const interrupted = /interrupt=true/u.test(context);
      const mindState = readMindState(context);
      const latestUserText = request.messages.at(-1)?.content ?? "";
      const spark = mindState?.pendingSparks.find(
        (item) => !client.#spokenSparks.has(item.sparkId),
      );
      // 事实 summary 可能只是模板、差异只在槽位值里；必须先按 MindState 水合再判断是否播报过，
      // 否则第二次检索会被当成“已经说过”，回放里就看不到完成补发。
      const slots = mindState?.passthroughSlots ?? {};
      const facts = (mindState?.verifiedFacts ?? []).map((item) => hydrateSlots(item, slots));
      const fact = facts.find(
        (item) => !item.includes("执行失败") && !client.#spokenFacts.has(item),
      );
      const failure = facts.find(
        (item) => item.includes("执行失败") && !client.#spokenFacts.has(item),
      );
      const turnId = /turnId=([^;\s]+)/u.exec(context)?.[1] ?? "";
      const isSparkTurn =
        turnId.startsWith("spark:") || (spark !== undefined && latestUserText === spark.summary);
      const acknowledgements = ["好，我按这个来。", "嗯，收到。", "行，就按你说的。"] as const;
      let text: string;
      if (directiveKind === "ACK") {
        text = "嗯，我在，先留意这条的确认结果。";
      } else if (directiveFact !== undefined) {
        // directive 只提供本回合获准事实；保留槽位模板，交给真实 OutputGuard 水合。
        text = directiveFact.text;
        client.#spokenFacts.add(`factId:${directiveFact.factId}`);
      } else if (directiveFailure !== undefined) {
        text = "刚才那项没拿到可确认的结果，先不硬编。";
        client.#spokenFacts.add(`factId:${directiveFailure.factId}`);
      } else if (posture === "BRIDGE") {
        // 三句结构：SpeechGate 的 lookahead 会把第一句扣到第二句句界才放行，
        // 因此被抢占时才能观察到“已送达一半”的截断对账，而不是空文本。
        text = "这个话题我接上了。先说说已经确定的部分。别的等结果出来再补。";
      } else if (interrupted) {
        text = "好，先放下刚才那件，按你现在说的来。";
      } else if (spark !== undefined && (isSparkTurn || fact === undefined)) {
        text = `嗯，顺便说一句，${spark.summary}`;
        client.#spokenSparks.add(spark.sparkId);
      } else if (fact !== undefined) {
        // 完成事件触发的 DIRECT：先给事实；若同时有未带出的 Spark，一并顺嘴带出。
        text = spark === undefined ? fact : `${fact} 顺便说一句，${spark.summary}`;
        client.#spokenFacts.add(fact);
        if (spark !== undefined) client.#spokenSparks.add(spark.sparkId);
      } else if (failure !== undefined) {
        // 失败也要让用户知道，但只陈述这一次没拿到结果，不否认自身能力。
        text = "刚才那项没拿到可确认的结果，先不硬编。";
        client.#spokenFacts.add(failure);
      } else if (/^[？?！!哈\s]+$/u.test(latestUserText)) {
        text =
          latestUserText.includes("？") || latestUserText.includes("?")
            ? "我在，你想接着问哪一部分？"
            : "哈哈，确实。";
      } else {
        text =
          acknowledgements[latestUserText.length % acknowledgements.length] ?? "好，我按这个来。";
      }
      // 按标点分片、约 30ms/字流式输出：既让 OutputGuard 在句界逐段放行（TTFT 才有意义），
      // 也让“Bot 还没说完就被插话”的 abort/截断对账路径真正被走到。
      const pieces = text.match(/[^，。！？、；,.!?;]+[，。！？、；,.!?;]*/gu) ?? [text];
      for (const [index, piece] of pieces.entries()) {
        if (index > 0) {
          await sleep(30 * piece.length, request.signal);
          if (request.signal?.aborted) return;
        }
        yield piece;
      }
    })();
  };
}

/** live Step0/Talker + controlled SlowPlanner，避免 Mode A 的外部规划波动。 */
export class PlannerOverrideClient implements LlmClient {
  public constructor(
    private readonly primary: LlmClient,
    private readonly planner: LlmClient,
  ) {}

  public readonly generateStructured: LlmClient["generateStructured"] = async (request) =>
    this.primary.generateStructured(request);
  public readonly planToolCalls = (request: ToolPlanRequest): Promise<ToolPlanResponse> =>
    this.planner.planToolCalls(request);
  public readonly streamChat = (request: StreamChatRequest): AsyncIterable<string> =>
    this.primary.streamChat(request);
  public readonly isEmbeddingConfigured = (): boolean =>
    this.primary.isEmbeddingConfigured?.() ?? false;
  public readonly embed: NonNullable<LlmClient["embed"]> = async (request) => {
    if (this.primary.embed === undefined) {
      throw new Error("Primary LLM client does not support embed().");
    }
    return await this.primary.embed(request);
  };
}

function readDirectiveFacts(context: string): readonly { factId: string; text: string }[] {
  const match = /# 本次允许依据的完整已核实事实\n\n([\s\S]*?)(?:\n\n|$)/u.exec(context)?.[1];
  if (match === undefined) return [];
  try {
    const value = JSON.parse(match) as unknown;
    if (!Array.isArray(value)) return [];
    return value.flatMap((item) => {
      if (typeof item !== "object" || item === null) return [];
      const fact = item as { factId?: unknown; text?: unknown };
      return typeof fact.factId === "string" && typeof fact.text === "string"
        ? [{ factId: fact.factId, text: fact.text }]
        : [];
    });
  } catch {
    return [];
  }
}

function hydrateSlots(text: string, slots: Readonly<Record<string, string>>): string {
  return text.replace(
    /\{\{slot_([\w.]+)\}\}/gu,
    (match, name: string) => slots[name] ?? slots[`slot_${name}`] ?? match,
  );
}

function readCurrentUserText(messages: readonly { readonly content: string }[]): string {
  const content = messages.at(-1)?.content ?? "";
  try {
    const value = JSON.parse(content) as unknown;
    if (typeof value === "object" && value !== null && "currentUserText" in value) {
      const text = (value as { currentUserText?: unknown }).currentUserText;
      if (typeof text === "string") return text;
    }
  } catch {
    // 下方错误会带上原始内容，便于定位协议变化。
  }
  throw new Error(`无法从 Step 0 请求读取 currentUserText: ${content}`);
}

function readMemoryUserText(messages: readonly { readonly content: string }[]): string {
  const content = messages.at(-1)?.content ?? "";
  try {
    const value = JSON.parse(content) as unknown;
    if (typeof value === "object" && value !== null && "userText" in value) {
      const text = (value as { userText?: unknown }).userText;
      if (typeof text === "string") return text;
    }
  } catch {
    return "";
  }
  return "";
}

function readMindState(context: string): MindState | undefined {
  const marker = "# 最新 MindState（动态、不可缓存）";
  const start = context.indexOf(marker);
  if (start < 0) return undefined;
  const jsonStart = context.indexOf("{", start + marker.length);
  if (jsonStart < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = jsonStart; index < context.length; index += 1) {
    const character = context[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return MindStateSchema.parse(JSON.parse(context.slice(jsonStart, index + 1)));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

function sleep(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (delayMs === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, delayMs);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}
