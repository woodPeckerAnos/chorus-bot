import { MindStateSchema, type MindState } from "@chorus-bot/contracts";
import type { Step0Decision } from "@chorus-bot/kernel";
import type { LlmClient, StreamChatRequest, ToolPlanRequest, ToolPlanResponse } from "@chorus-bot/llm";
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

  public constructor(items: readonly ReplayItem[]) {
    const handles = items.filter((item) => item.kind === "HANDLE");
    this.#expectedTexts = handles.map((item) => logicalTurnText(item.messages));
    this.#decisions = handles.map((item) => {
      const expectation = item.expectation;
      const message = item.messages.at(-1);
      if (expectation === undefined || message === undefined) throw new Error("HANDLE 缺少标签或消息");
      const actionId = `${message.id}:action`;
      const capId = expectation.capabilityIds?.[0];
      if (expectation.tool === "REQUIRED" && capId === undefined) {
        throw new Error(`${message.id}: REQUIRED 必须标注 capabilityIds`);
      }
      const profile = expectation.workerProfile ?? (capId === "creative_image_gen" ? "LONG" : "MEDIUM");
      const intent = `${message.id}: ${expectation.note ?? logicalTurnText(item.messages).slice(0, 120)}`;
      if (expectation.tool === "REQUIRED") {
        this.#profilesByIntent.set(intent, profile);
        this.#profilesByUserText.set(logicalTurnText(item.messages), profile);
      }
      const userText = logicalTurnText(item.messages);
      const remember = expectation.remember !== false;
      const known = this.#rememberByUserText.get(userText);
      this.#rememberByUserText.set(userText, known === undefined ? remember : known || remember);
      return {
        posture: expectation.posture ?? "DIRECT",
        holdTimeoutMs: expectation.posture === "HOLD" ? 1800 : 0,
        actionsToSpawn: expectation.tool === "REQUIRED" && capId !== undefined
          ? [{ actionId, capId, intent }]
          : [],
        actionsToCancel: [],
        missingCapabilities: [],
        ...(expectation.note === undefined ? {} : { suggestedAngle: expectation.note }),
      };
    });
  }

  public get remainingDecisionCount(): number {
    return this.#decisions.length;
  }

  public readonly generateStructured: LlmClient["generateStructured"] = async (request) => {
    if (request.schemaName === "chorus_long_term_memory") {
      // 记忆提取在 annotated 下也必须可评估：按黄金标签决定是否值得记住，
      // 这样“噪音是否进入长期记忆”检查的是管线是否把正确文本交给了侧车。
      const userText = readMemoryUserText(request.messages);
      await sleep(0, request.signal);
      return request.schema.parse(userText.length === 0
        ? { summary: "", keywords: [], shouldRemember: false }
        : {
            summary: `用户：${userText}`.slice(0, 480),
            keywords: [],
            shouldRemember: this.#rememberByUserText.get(userText) ?? true,
          });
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
      throw new Error(`Step 0 输入顺序不匹配：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(userText)}`);
    }
    await sleep(0, request.signal);
    return request.schema.parse(decision);
  };

  public readonly planToolCalls: LlmClient["planToolCalls"] = async (request) => {
    const intent = request.messages.at(-1)?.content ?? "";
    const historicalText = request.messages.slice(0, -1).reverse().find((message) =>
      this.#profilesByUserText.has(message.content)
    )?.content;
    const profile = this.#profilesByIntent.get(intent)
      ?? (historicalText === undefined ? undefined : this.#profilesByUserText.get(historicalText))
      ?? "MEDIUM";
    const tool = request.tools[0];
    if (tool === undefined) return { toolCalls: [], finalSummary: "没有可调用的已登记工具。" };
    await sleep(0, request.signal);
    return {
      toolCalls: [{
        id: `controlled-${profile}`,
        name: tool.name,
        arguments: { delayMs: WORKER_DELAY_MS[profile], benchmarkProfile: profile },
      }],
    };
  };

  public readonly streamChat = (request: StreamChatRequest): AsyncIterable<string> => {
    const client = this;
    return (async function* (): AsyncIterable<string> {
      if (request.signal?.aborted) return;
      const context = request.dynamicSystemContext ?? "";
      const posture = /posture=(DIRECT|HOLD|BRIDGE|PREEMPT);/u.exec(context)?.[1] ?? "DIRECT";
      const mindState = readMindState(context);
      const latestUserText = request.messages.at(-1)?.content ?? "";
      const spark = mindState?.pendingSparks.find((item) => !client.#spokenSparks.has(item.sparkId));
      // 事实 summary 可能只是模板、差异只在槽位值里；必须先按 MindState 水合再判断是否播报过，
      // 否则第二次检索会被当成“已经说过”，回放里就看不到完成补发。
      const slots = mindState?.passthroughSlots ?? {};
      const facts = (mindState?.verifiedFacts ?? []).map((item) => hydrateSlots(item, slots));
      const fact = facts.find((item) => !item.includes("执行失败") && !client.#spokenFacts.has(item));
      const failure = facts.find((item) => item.includes("执行失败") && !client.#spokenFacts.has(item));
      const turnId = /turnId=([^;\s]+)/u.exec(context)?.[1] ?? "";
      const isSparkTurn = turnId.startsWith("spark:")
        || (spark !== undefined && latestUserText === spark.summary);
      const acknowledgements = ["好，我按这个来。", "嗯，收到。", "行，就按你说的。"] as const;
      let text: string;
      if (posture === "BRIDGE") {
        // 三句结构：SpeechGate 的 lookahead 会把第一句扣到第二句句界才放行，
        // 因此被抢占时才能观察到“已送达一半”的截断对账，而不是空文本。
        text = "这个话题我接上了。先说说已经确定的部分。别的等结果出来再补。";
      } else if (posture === "PREEMPT") {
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
        text = latestUserText.includes("？") || latestUserText.includes("?")
          ? "我在，你想接着问哪一部分？"
          : "哈哈，确实。";
      } else {
        text = acknowledgements[latestUserText.length % acknowledgements.length] ?? "好，我按这个来。";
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
}

function hydrateSlots(text: string, slots: Readonly<Record<string, string>>): string {
  return text.replace(/\{\{slot_([\w.]+)\}\}/gu, (match, name: string) =>
    slots[name] ?? slots[`slot_${name}`] ?? match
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
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });
}
