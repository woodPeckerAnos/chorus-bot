import { randomUUID } from "node:crypto";
import {
  CardActivateParamsSchema,
  CardActivateResultSchema,
  CardListParamsSchema,
  CardListResultSchema,
  InputEnvelopeSchema,
  type CardActivateParams,
  type CardActivateResult,
  type CardListParams,
  type CardListResult,
  type ChannelCapabilities,
  type DecoratePromptResult,
  type FailureTaxonomy,
  type InputEnvelope,
  type RenderEgressResult,
  type SteadyEgressEvent,
} from "@chorus-bot/contracts";
import type { EventLogStore, SqliteIngressDedupStore } from "@chorus-bot/store";
import { ContextCompiler, type CompiledContextView } from "./context-compiler.js";
import type { EgressEventStream } from "./egress-stream.js";
import {
  ExtensionCallError,
  type ExtensionInvocationOutcome,
  type ExtensionSupervisor,
} from "./extension-supervisor/index.js";
import type { InteractionManager, ResolveInteractionResult } from "./interaction-manager.js";

export interface Ring0GatewayOptions {
  readonly eventLog: EventLogStore;
  readonly dedupStore: SqliteIngressDedupStore;
  readonly egressStream: EgressEventStream;
  readonly interactions: InteractionManager;
  readonly extensions?: ExtensionSupervisor;
  readonly contextCompiler?: ContextCompiler;
  readonly now?: () => number;
  readonly createId?: () => string;
}

export interface IngressSubmitOutcome {
  readonly duplicated: boolean;
  readonly turnId: string;
  readonly envelope: InputEnvelope;
  readonly compiledContext?: CompiledContextView;
  readonly preprocessFallbackUsed?: boolean;
  readonly preprocessDurationMs?: number;
  readonly cachedResponse?: unknown;
}

/**
 * Ring 0 无头隔离 I/O 网关门面（严禁包含任何具体平台分支）。
 *
 * 将幂等防重放、外层同步 Hook 编排（Fail-Open）、双视图上下文编译、强交互状态机
 * 以及稳态游标事件流收拢在单一契约边界下，供 Web 端或任意外层适配器统一接入。
 */
export class Ring0Gateway {
  readonly #eventLog: EventLogStore;
  readonly #dedupStore: SqliteIngressDedupStore;
  readonly #egressStream: EgressEventStream;
  readonly #interactions: InteractionManager;
  readonly #extensions: ExtensionSupervisor | undefined;
  readonly #contextCompiler: ContextCompiler;
  readonly #now: () => number;
  readonly #createId: () => string;

  public constructor(options: Ring0GatewayOptions) {
    this.#eventLog = options.eventLog;
    this.#dedupStore = options.dedupStore;
    this.#egressStream = options.egressStream;
    this.#interactions = options.interactions;
    this.#extensions = options.extensions;
    this.#contextCompiler = options.contextCompiler ?? new ContextCompiler();
    this.#now = options.now ?? (() => Date.now());
    this.#createId = options.createId ?? (() => randomUUID());
  }

  public get egressStream(): EgressEventStream {
    return this.#egressStream;
  }

  public get interactions(): InteractionManager {
    return this.#interactions;
  }

  public get contextCompiler(): ContextCompiler {
    return this.#contextCompiler;
  }

  /**
   * 标准化上行受理（`ingress.submit`）：
   * 1. Zod 严格校验 InputEnvelope（含必填 idempotencyKey）；
   * 2. 基于 `ingress_dedup` 幂等去重，重复提交直接返回先前受理结果；
   * 3. 经 ExtensionSupervisor 调用 `hook.preprocess_input`（故障时 0ms/单次 Fail-Open 兜底）；
   * 4. 追加审计 USER_SPOKE 并通过 ContextCompiler 产出无毒丸、只读边界隔离的 LLMContextView。
   */
  public async submitIngress(input: {
    readonly envelope: InputEnvelope;
    readonly capabilities?: ChannelCapabilities;
    readonly maxHistoryTurns?: number;
  }): Promise<IngressSubmitOutcome> {
    const validated = InputEnvelopeSchema.parse(input.envelope);
    const claim = this.#dedupStore.claim({
      idempotencyKey: validated.idempotencyKey,
      sessionId: validated.sessionId,
      turnId: validated.turnId,
      nowMs: this.#now(),
    });
    if (claim.duplicated) {
      return {
        duplicated: true,
        turnId: claim.turnId,
        envelope: validated,
        ...(claim.response === undefined ? {} : { cachedResponse: claim.response }),
      };
    }

    let normalizedEnvelope = validated;
    let preprocessFallbackUsed = false;
    let preprocessDurationMs: number | undefined;
    if (this.#extensions !== undefined) {
      const outcome = await this.#extensions.invokePreprocessInput({
        envelope: validated,
        ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
      });
      normalizedEnvelope = outcome.result.envelope;
      preprocessFallbackUsed = outcome.fallbackUsed;
      preprocessDurationMs = Math.round(outcome.durationMs * 100) / 100;
    }

    const plainText = normalizedEnvelope.parts
      .map((part) => {
        if (part.type === "text") return part.content;
        if (part.type === "media") {
          return part.fastSummary ?? `[media:${part.kind} unparsed, assetId=${part.assetId}]`;
        }
        return part.title ?? `[thread_log:${part.messages.length} messages]`;
      })
      .filter((item) => item.trim().length > 0)
      .join("\n");

    await this.#eventLog.append({
      type: "USER_SPOKE",
      eventId: this.#createId(),
      sessionId: normalizedEnvelope.sessionId,
      timestamp: new Date(this.#now()).toISOString(),
      turnId: normalizedEnvelope.turnId,
      text: plainText,
      modality: "text",
      visibility: "normal",
      inputEnvelope: normalizedEnvelope,
    });

    const auditEvents = await this.#eventLog.replay(normalizedEnvelope.sessionId);
    const compiledContext = this.#contextCompiler.compile({
      auditEvents,
      currentEnvelope: normalizedEnvelope,
      ...(input.maxHistoryTurns === undefined ? {} : { maxHistoryTurns: input.maxHistoryTurns }),
    });

    const responseSummary = {
      accepted: true,
      turnId: normalizedEnvelope.turnId,
      quarantinedCount: compiledContext.quarantinedEventIds.length,
    };
    this.#dedupStore.recordResponse(validated.idempotencyKey, responseSummary);

    return {
      duplicated: false,
      turnId: normalizedEnvelope.turnId,
      envelope: normalizedEnvelope,
      compiledContext,
      preprocessFallbackUsed,
      ...(preprocessDurationMs === undefined ? {} : { preprocessDurationMs }),
    };
  }

  public async decoratePrompt(params: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly baseSystemPrompt: string;
    readonly capabilities: ChannelCapabilities;
    readonly locale?: string;
    readonly activeCardId?: string;
    readonly metadata?: Record<string, unknown>;
  }): Promise<ExtensionInvocationOutcome<DecoratePromptResult>> {
    if (this.#extensions === undefined) {
      return {
        result: { systemPrompt: params.baseSystemPrompt },
        fallbackUsed: true,
        durationMs: 0,
      };
    }
    return this.#extensions.invokeDecoratePrompt(params);
  }

  /** 经 IPC 委托 style-pipeline 子进程列出角色卡元数据（受硬超时保护，零宿主耦合）。 */
  public listCharacterCards(params: CardListParams = {}): Promise<CardListResult> {
    if (this.#extensions === undefined) {
      return Promise.reject(
        new ExtensionCallError("EXTENSION_UNAVAILABLE", "ExtensionSupervisor is not configured"),
      );
    }
    return this.#extensions.invokeControlMethod({
      extensionId: "style-pipeline",
      method: "card.list",
      params: CardListParamsSchema.parse(params),
      timeoutMs: 3_000,
      parse: (raw) => CardListResultSchema.parse(raw),
    });
  }

  /** 经 IPC 委托 style-pipeline 子进程切换或上传校验角色卡（非法卡片返回 SCHEMA_INVALID）。 */
  public activateCharacterCard(params: CardActivateParams): Promise<CardActivateResult> {
    if (this.#extensions === undefined) {
      return Promise.reject(
        new ExtensionCallError("EXTENSION_UNAVAILABLE", "ExtensionSupervisor is not configured"),
      );
    }
    return this.#extensions.invokeControlMethod({
      extensionId: "style-pipeline",
      method: "card.activate",
      params: CardActivateParamsSchema.parse(params),
      timeoutMs: 5_000,
      parse: (raw) => CardActivateResultSchema.parse(raw),
    });
  }

  /** 经外层声明式渲染器编译下行文本（故障或熔断 OPEN 时 0ms 自动走 Bare Fallback），并落盘稳态事件。 */
  public async commitSpeech(params: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly text: string;
    readonly capabilities: ChannelCapabilities;
    readonly utteranceId?: string;
    readonly wasInterrupted?: boolean;
    readonly artifactUrls?: readonly string[];
    readonly speechKind?: "ack" | "utter";
    /** 当上层内核已负责追加 BOT_SPOKE 时置 true，避免重复落盘领域事件，仅执行外层渲染与稳态游标落盘。 */
    readonly skipEventLogAppend?: boolean;
  }): Promise<{
    readonly render: ExtensionInvocationOutcome<RenderEgressResult>;
    readonly event: SteadyEgressEvent;
  }> {
    const render: ExtensionInvocationOutcome<RenderEgressResult> =
      this.#extensions === undefined
        ? {
            result: {
              text: params.text,
              segments: [params.text],
              format: params.capabilities.markdown,
            },
            fallbackUsed: true,
            durationMs: 0,
          }
        : await this.#extensions.invokeRenderEgress({
            sessionId: params.sessionId,
            turnId: params.turnId,
            text: params.text,
            capabilities: params.capabilities,
          });

    if (params.skipEventLogAppend !== true) {
      await this.#eventLog.append({
        type: "BOT_SPOKE",
        eventId: this.#createId(),
        sessionId: params.sessionId,
        timestamp: new Date(this.#now()).toISOString(),
        turnId: params.turnId,
        ...(params.utteranceId === undefined ? {} : { utteranceId: params.utteranceId }),
        actualSpokenText: render.result.text,
        wasInterrupted: params.wasInterrupted ?? false,
        consumedSparkIds: [],
        visibility: "normal",
        ...(params.speechKind === undefined ? {} : { speechKind: params.speechKind }),
        ...(params.artifactUrls === undefined || params.artifactUrls.length === 0
          ? {}
          : { artifactUrls: [...params.artifactUrls] }),
      });
    }

    const event = this.#egressStream.publish({
      sessionId: params.sessionId,
      turnId: params.turnId,
      kind: "speech_commit",
      payload: {
        text: render.result.text,
        segments: [...render.result.segments],
        ...(params.utteranceId === undefined ? {} : { utteranceId: params.utteranceId }),
        ...(params.wasInterrupted === undefined ? {} : { wasInterrupted: params.wasInterrupted }),
        ...(params.artifactUrls === undefined ? {} : { artifactUrls: [...params.artifactUrls] }),
        ...(params.speechKind === undefined ? {} : { speechKind: params.speechKind }),
      },
    });

    return { render, event };
  }

  /**
   * 统一记录失败分类并执行风控毒丸隔离：
   * - INPUT_BLOCKED：将触发本轮的 USER_SPOKE 标为 quarantined（保留审计原文供 UI 展示）；
   * - OUTPUT_BLOCKED：丢弃半截草稿，写入 quarantined 安全墓碑避免污染后续轮次；
   * - 同时向 EventLog 与 EgressEventStream 写入 `failure_notice`。
   */
  public async recordTurnFailure(params: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly code: FailureTaxonomy;
    readonly retryable: boolean;
    readonly userHint: string;
  }): Promise<{
    readonly quarantinedNodeIds: readonly string[];
    readonly event: SteadyEgressEvent;
  }> {
    let quarantinedNodeIds: readonly string[] = [];
    if (params.code === "INPUT_BLOCKED") {
      quarantinedNodeIds =
        (await this.#eventLog.quarantineTurn?.({
          sessionId: params.sessionId,
          turnId: params.turnId,
          roles: ["user"],
          reason: params.code,
        })) ?? [];
    } else if (params.code === "OUTPUT_BLOCKED") {
      quarantinedNodeIds =
        (await this.#eventLog.quarantineTurn?.({
          sessionId: params.sessionId,
          turnId: params.turnId,
          roles: ["assistant"],
          reason: params.code,
        })) ?? [];
      if (quarantinedNodeIds.length === 0) {
        const tombstoneId = this.#createId();
        await this.#eventLog.append({
          type: "BOT_SPOKE",
          eventId: tombstoneId,
          sessionId: params.sessionId,
          timestamp: new Date(this.#now()).toISOString(),
          turnId: params.turnId,
          actualSpokenText: "",
          wasInterrupted: true,
          consumedSparkIds: [],
          visibility: "quarantined",
          quarantineReason: params.code,
        });
        quarantinedNodeIds = [tombstoneId];
      }
    }

    await this.#eventLog.append({
      type: "FAILURE_NOTICE",
      eventId: this.#createId(),
      sessionId: params.sessionId,
      timestamp: new Date(this.#now()).toISOString(),
      turnId: params.turnId,
      code: params.code,
      retryable: params.retryable,
      userHint: params.userHint,
      ...(quarantinedNodeIds.length === 0 ? {} : { quarantinedNodeIds }),
    });

    const event = this.#egressStream.publish({
      sessionId: params.sessionId,
      turnId: params.turnId,
      kind: "failure_notice",
      payload: {
        code: params.code,
        turnId: params.turnId,
        retryable: params.retryable,
        userHint: params.userHint,
        ...(quarantinedNodeIds.length === 0 ? {} : { quarantinedNodeIds: [...quarantinedNodeIds] }),
      },
    });

    return { quarantinedNodeIds, event };
  }

  public resolveInteraction(params: {
    readonly interactionId: string;
    readonly sessionId?: string;
    readonly response: unknown;
  }): Promise<ResolveInteractionResult> {
    return this.#interactions.resolveInteraction(params);
  }
}
