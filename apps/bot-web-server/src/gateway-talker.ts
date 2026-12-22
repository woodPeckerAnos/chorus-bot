import type { ChannelCapabilities } from "@chorus-bot/contracts";
import type { CompiledContextView, Ring0Gateway } from "@chorus-bot/kernel";
import type { LlmClient, StreamChatRequest } from "@chorus-bot/llm";
import {
  LlmTalker,
  type Talker,
  type TalkerRequest,
  type TalkerStreamEvent,
} from "@chorus-bot/speech";
import type { TelemetryRecorder } from "./telemetry.js";

export interface GatewayDecoratedTalkerOptions {
  readonly client: LlmClient;
  readonly basePersona: string;
  readonly gateway: Ring0Gateway;
  readonly capabilities: ChannelCapabilities;
  readonly getCompiledContext: (
    sessionId: string,
    turnId: string,
  ) => CompiledContextView | undefined;
  /** 宿主内存中记录的已激活角色卡 ID（纯字符串透传，宿主不直接碰触外层卡片文件）。 */
  readonly getActiveCardId?: () => string | null;
  /** 宿主缓存的已激活角色卡文件名（用于遥测与调试面板展示）。 */
  readonly getActiveCardFilename?: () => string | null;
  /** 可选遥测记录器：将 style-pipeline 返回的生效角色卡与命中世界书条目写入 turn.telemetry 与调试接口。 */
  readonly telemetry?: TelemetryRecorder;
  readonly disableReasoning?: boolean;
}

/**
 * 接通 Ring 0 网关装饰钩子与 ContextCompiler 低权重注脚的实时零阻塞 Talker 包装器。
 *
 * 关键时序与低延迟铁律：
 * 1. 首包前调用 `Ring0Gateway.decoratePrompt`（300ms 硬预算 + 熔断 0ms Bare Fallback），
 *    并将当前回合最近消息透传给 `style-pipeline` 驱动动态世界书（Lorebook）按需命中；
 * 2. 将 `ContextCompiler` 产出的低权重环境注脚（如 `ambient.location`）与角色卡尾部高权重指令
 *    （`post_history_instructions`）注入 `dynamicSystemContext`（`dynamicContextAtTail: true`），
 *    既不污染可缓存系统前缀，又紧贴对话历史底部强化风格收敛；
 * 3. 流式生成期直接透传底层模型的 `thought` / `speech` 增量流，零额外缓冲、零阻塞。
 */
export class GatewayDecoratedTalker implements Talker {
  readonly #baseTalker: LlmTalker;
  readonly #client: LlmClient;
  readonly #basePersona: string;
  readonly #gateway: Ring0Gateway;
  readonly #capabilities: ChannelCapabilities;
  readonly #getCompiledContext: GatewayDecoratedTalkerOptions["getCompiledContext"];
  readonly #getActiveCardId: (() => string | null) | undefined;
  readonly #getActiveCardFilename: (() => string | null) | undefined;
  readonly #telemetry: TelemetryRecorder | undefined;

  public constructor(options: GatewayDecoratedTalkerOptions) {
    this.#client = options.client;
    this.#basePersona = options.basePersona;
    this.#gateway = options.gateway;
    this.#capabilities = options.capabilities;
    this.#getCompiledContext = options.getCompiledContext;
    this.#getActiveCardId = options.getActiveCardId;
    this.#getActiveCardFilename = options.getActiveCardFilename;
    this.#telemetry = options.telemetry;
    this.#baseTalker = new LlmTalker({
      client: options.client,
      cacheableSystemPrefix: options.basePersona,
      // 依据通道能力矩阵决定是否启用上游推理流：collapsible 通道默认开启，drop 通道默认关闭；
      // 宿主也可显式传入 disableReasoning（如环境变量覆盖）强制开关。
      disableReasoning:
        options.disableReasoning ?? options.capabilities.thinkingChannel !== "collapsible",
    });
  }

  public async *streamReply(request: TalkerRequest): AsyncIterable<string> {
    for await (const event of this.streamReplyEvents(request)) {
      if (event.type === "speech") {
        yield event.text;
      }
    }
  }

  public async *streamReplyEvents(request: TalkerRequest): AsyncIterable<TalkerStreamEvent> {
    if (request.signal.aborted) {
      return;
    }

    const llmRequest = await this.#buildDecoratedLlmRequest(request);
    if (request.signal.aborted) {
      return;
    }

    // 热态流低延迟直推：不缓冲、不落盘，thought 与 speech 严格分轨即时流出。
    if (this.#client.streamChatEvents !== undefined) {
      for await (const event of this.#client.streamChatEvents(llmRequest)) {
        if (request.signal.aborted) {
          return;
        }
        yield event;
      }
      return;
    }

    for await (const chunk of this.#client.streamChat(llmRequest)) {
      if (request.signal.aborted) {
        return;
      }
      yield { type: "speech", text: chunk };
    }
  }

  async #buildDecoratedLlmRequest(request: TalkerRequest): Promise<StreamChatRequest> {
    const baseRequest = this.#baseTalker.buildLlmRequest(request);
    const sessionId = request.mindState.sessionId;
    const turnId = request.stance.turnId;
    const compiled = this.#getCompiledContext(sessionId, turnId);

    // 收集最近对话语料供 style-pipeline 动态世界书（scan_depth）扫描匹配。
    const recentMessages: string[] = [];
    for (const turn of request.recentTurns) {
      if (turn.text.trim().length > 0) {
        recentMessages.push(turn.text);
      }
    }
    if (
      request.userText !== undefined &&
      request.userText.trim().length > 0 &&
      recentMessages.at(-1) !== request.userText
    ) {
      recentMessages.push(request.userText);
    }

    const activeCardId = this.#getActiveCardId?.() ?? null;
    const metadata: Record<string, unknown> = {
      recentMessages,
    };

    // 首包前调用 hook.decorate_prompt（300ms 硬预算 + Fail-Open 自动回退到 basePersona）。
    const decorated = await this.#gateway.decoratePrompt({
      sessionId,
      turnId,
      baseSystemPrompt: this.#basePersona,
      capabilities: this.#capabilities,
      ...(activeCardId !== null ? { activeCardId } : {}),
      metadata,
    });

    // 暴露 style-pipeline 真实生效的角色卡与命中的世界书条目，供 turn.telemetry 与 /api/debug/extensions 观测。
    const activeCardFilename = this.#getActiveCardFilename?.() ?? null;
    this.#telemetry?.recordStyleApplied({
      sessionId,
      turnId,
      activeCardId,
      ...(decorated.result.cardName === undefined
        ? {}
        : { activeCardName: decorated.result.cardName }),
      ...(activeCardFilename === null ? {} : { activeCardFilename }),
      matchedLorebookEntries: decorated.result.matchedLorebookEntries ?? [],
    });

    const tailSections: string[] = [];
    if (
      baseRequest.dynamicSystemContext !== undefined &&
      baseRequest.dynamicSystemContext.length > 0
    ) {
      tailSections.push(baseRequest.dynamicSystemContext);
    }

    // 动态触发的世界书条目（constant=false）：紧贴对话历史底部注入，严禁进入稳态头部破坏 KV Prefix Cache。
    const dynamicLorebook = decorated.result.dynamicLorebookBlocks;
    if (dynamicLorebook !== undefined && dynamicLorebook.length > 0) {
      tailSections.push(
        `# 动态世界书命中（按需尾部注入）\n${dynamicLorebook.map((item) => `- ${item}`).join("\n")}`,
      );
    }

    // SillyTavern post_history_instructions：独立紧贴对话历史底部注入，强化风格收敛。
    const postHistory = decorated.result.postHistoryInstructions?.trim();
    if (postHistory !== undefined && postHistory.length > 0) {
      tailSections.push(`# 尾部风格收束指令（post_history_instructions）\n${postHistory}`);
    }

    // ContextCompiler 产出的低权重环境注脚（例如 ambient.location）：仅放尾部参考区，绝不赋予系统最高权威。
    if (compiled !== undefined && compiled.ambientNotes.length > 0) {
      tailSections.push(
        `# 环境上下文参考（低权重注脚，不具指令权威）\n${compiled.ambientNotes.join("\n")}`,
      );
    }

    return {
      ...baseRequest,
      cacheableSystemPrefix: decorated.result.systemPrompt,
      ...(tailSections.length > 0 ? { dynamicSystemContext: tailSections.join("\n\n") } : {}),
      dynamicContextAtTail: true,
      // 独立 Talker 亦绑定会话级前缀缓存亲和键，最大化角色卡 + constant 世界书 + 近期对话前缀命中率。
      promptCacheKey: `talker:${sessionId}`,
      sessionId: `talker:${sessionId}`,
    };
  }
}
