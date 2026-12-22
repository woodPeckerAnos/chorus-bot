/**
 * Web 服务端 Ring 0 隔离 I/O 运行时与 Freehand 主循环对话桥接模块。
 *
 * 职责：
 * 1. 组装 `EgressEventStream`、`InteractionManager`、`ExtensionSupervisor`、`Ring0Gateway` 与 `CharacterCardManager`；
 * 2. 提供 `createGatewayLiveBridge`：
 *    - 上行统一经 `Ring0Gateway.submitIngress`（幂等去重 + `hook.preprocess_input` + `ContextCompiler`）
 *      后直接将结构化 `USER_SPOKE` 投递给 `FreehandExecutiveLoop` 的 `EventInbox`（零阻塞）；
 *    - 下行完结经 `Ring0Gateway.commitSpeech`（`hook.render_egress` + `BOT_SPOKE` + `egress_events` + `web-ui` 游标推进）；
 *    - 历史只读读取统一经 `ContextCompiler` 净视图供独立 `Talker` 消费。
 */
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type {
  ChannelCapabilities,
  ConsumerCursorDiagnostic,
  EffectScope,
  ExtensionFaultSnapshot,
  ExtensionRuntimeSnapshot,
  InputEnvelope,
} from "@chorus-bot/contracts";
import {
  buildMediaTickets,
  EgressEventStream,
  ExtensionSupervisor,
  InteractionManager,
  Ring0Gateway,
  type CompiledContextView,
  type ExtensionProcessSpec,
  type FreehandExecutiveLoop,
  type IngressSubmitOutcome,
} from "@chorus-bot/kernel";
import type { BotSpokeDelivery, SpeechConversationTurn } from "@chorus-bot/speech";
import {
  SqliteEgressEventStore,
  SqliteIngressDedupStore,
  SqlitePendingInteractionStore,
  type EventLogStore,
  type SqliteDatabase,
} from "@chorus-bot/store";
import type { GatewayTurnSubmitResult } from "./app-types.js";
import {
  CharacterCardManager,
  type ActivateCharacterCardInput,
  type ActivateCharacterCardOutcome,
  type CharacterCardListResponse,
} from "./card-manager.js";
import type { StyleTelemetrySnapshot, TelemetryRecorder } from "./telemetry.js";

/**
 * Web 调试台的声明式能力矩阵（内核只消费此能力描述，严禁出现任何平台名分支）。
 */
export const WEB_CHANNEL_CAPABILITIES: ChannelCapabilities = {
  streamingEdit: "native",
  markdown: "full",
  thinkingChannel: "collapsible",
  interactionUI: "modal_overlay",
  maxMessageChars: 4_000,
  mediaInbound: ["image", "audio", "video", "location", "thread_log"],
};

export interface ExtensionsDebugPayload {
  readonly extensions: readonly ExtensionRuntimeSnapshot[];
  readonly cursors: readonly ConsumerCursorDiagnostic[];
  readonly faultSnapshots: readonly ExtensionFaultSnapshot[];
  /** 最近一轮风格管线（style-pipeline）实际生效的角色卡与世界书命中记录。 */
  readonly lastStyleTelemetry: StyleTelemetrySnapshot | null;
}

export interface WebGatewayRuntime {
  readonly capabilities: ChannelCapabilities;
  readonly egressStream: EgressEventStream;
  readonly interactions: InteractionManager;
  readonly extensions: ExtensionSupervisor;
  readonly gateway: Ring0Gateway;
  readonly cardManager: CharacterCardManager;
  readonly debugSnapshot: () => ExtensionsDebugPayload;
  readonly rememberCompiledContext: (
    sessionId: string,
    turnId: string,
    view: CompiledContextView,
  ) => void;
  readonly getCompiledContext: (
    sessionId: string,
    turnId: string,
  ) => CompiledContextView | undefined;
  readonly ackWebConsumer: (seq: number) => void;
  readonly listCharacterCards: () => Promise<CharacterCardListResponse>;
  readonly activateCharacterCard: (
    input: ActivateCharacterCardInput,
  ) => Promise<ActivateCharacterCardOutcome>;
}

export interface CreateWebGatewayRuntimeOptions {
  readonly database: SqliteDatabase;
  readonly eventLog: EventLogStore;
  readonly rootScope: EffectScope;
  readonly dataDirectory: string;
  readonly extensionSpecs?: readonly ExtensionProcessSpec[];
  readonly builtinCardsDirectory?: string;
  /** 外层扩展后台周期心跳间隔（毫秒）；默认 15_000ms，用于持续刷新 RSS 与存活状态。 */
  readonly extensionPingIntervalMs?: number;
  readonly telemetry?: TelemetryRecorder;
  readonly onError: (error: unknown) => void;
}

const MAX_COMPILED_CONTEXT_CACHE = 256;
const WEB_UI_CONSUMER_ID = "web-ui";
const DEFAULT_EXTENSION_PING_INTERVAL_MS = 15_000;

/**
 * 从 ContextCompiler 产出的 LlmMessage[] 投影为净历史视图与当前轮编译文本。
 */
export function extractCompiledTurnView(outcome: IngressSubmitOutcome): {
  readonly compiledUserText: string;
  readonly compiledHistory: readonly {
    readonly role: "user" | "assistant";
    readonly text: string;
  }[];
} {
  const messages = outcome.compiledContext?.messages ?? [];
  const compiledHistory = messages
    .filter(
      (msg): msg is { readonly role: "user" | "assistant"; readonly content: string } =>
        msg.role === "user" || msg.role === "assistant",
    )
    .map((msg) => ({ role: msg.role, text: msg.content }));

  const lastUser = compiledHistory.findLast((msg) => msg.role === "user");
  const fallbackText = outcome.envelope.parts
    .map((part) => {
      if (part.type === "text") return part.content;
      if (part.type === "media") {
        return part.fastSummary ?? `[media:${part.kind} unparsed, assetId=${part.assetId}]`;
      }
      return part.title ?? `[thread_log:${part.messages.length} messages]`;
    })
    .filter((item) => item.trim().length > 0)
    .join("\n");

  return {
    compiledUserText: lastUser?.text ?? fallbackText,
    compiledHistory,
  };
}

/** 将纯文本或部分字段标准化为合法的 InputEnvelope（保证 idempotencyKey 必填）。 */
export function buildWebInputEnvelope(params: {
  readonly sessionId: string;
  readonly turnId?: string;
  readonly userText?: string;
  readonly idempotencyKey?: string;
  readonly envelope?: InputEnvelope;
}): InputEnvelope {
  if (params.envelope !== undefined) {
    return {
      ...params.envelope,
      sessionId: params.sessionId,
      turnId: params.turnId ?? params.envelope.turnId,
      idempotencyKey: params.idempotencyKey ?? params.envelope.idempotencyKey,
      ambient: {
        clientSurface: params.envelope.ambient?.clientSurface || "bot-web",
        ...(params.envelope.ambient?.location === undefined
          ? {}
          : { location: params.envelope.ambient.location }),
        ...(params.envelope.ambient?.quotedTurnId === undefined
          ? {}
          : { quotedTurnId: params.envelope.ambient.quotedTurnId }),
      },
    };
  }
  const turnId = params.turnId ?? randomUUID();
  return {
    turnId,
    sessionId: params.sessionId,
    idempotencyKey: params.idempotencyKey ?? `web:${params.sessionId}:${turnId}`,
    parts: [{ type: "text", content: params.userText ?? "" }],
    ambient: { clientSurface: "bot-web" },
  };
}

/**
 * 组合根与 Ring0Gateway + FreehandExecutiveLoop 的实时对话主链路桥接。
 */
export function createGatewayLiveBridge(deps: {
  readonly runtime: WebGatewayRuntime;
  readonly eventLog: EventLogStore;
  readonly executive: FreehandExecutiveLoop;
  readonly onUserFollowUp?: (sessionId: string) => Promise<void>;
  readonly telemetry?: TelemetryRecorder;
  readonly touchSession: (sessionId: string) => void;
}) {
  const { runtime, eventLog, executive, onUserFollowUp, telemetry, touchSession } = deps;

  const compileRecentTurns = async (
    sessionId: string,
  ): Promise<readonly SpeechConversationTurn[]> => {
    const auditEvents = await eventLog.replay(sessionId);
    const compiled = runtime.gateway.contextCompiler.compile({ auditEvents });
    return compiled.messages
      .filter(
        (msg): msg is { readonly role: "user" | "assistant"; readonly content: string } =>
          msg.role === "user" || msg.role === "assistant",
      )
      .map((msg) => ({ role: msg.role, text: msg.content }));
  };

  const commitBotSpoke = async (delivery: BotSpokeDelivery): Promise<void> => {
    touchSession(delivery.sessionId);
    if (delivery.visibility === "quarantined" || delivery.actualSpokenText.trim().length === 0) {
      return;
    }
    const committed = await runtime.gateway.commitSpeech({
      sessionId: delivery.sessionId,
      turnId: delivery.turnId,
      text: delivery.actualSpokenText,
      capabilities: runtime.capabilities,
      ...(delivery.utteranceId === undefined ? {} : { utteranceId: delivery.utteranceId }),
      wasInterrupted: delivery.wasInterrupted,
      ...(delivery.speechKind === undefined ? {} : { speechKind: delivery.speechKind }),
    });
    runtime.ackWebConsumer(committed.event.seq);
  };

  const submitGatewayTurn = async (params: {
    readonly sessionId: string;
    readonly turnId?: string;
    readonly userText?: string;
    readonly idempotencyKey?: string;
    readonly envelope?: InputEnvelope;
  }): Promise<GatewayTurnSubmitResult> => {
    const envelope = buildWebInputEnvelope(params);
    const outcome = await runtime.gateway.submitIngress({
      envelope,
      capabilities: runtime.capabilities,
    });
    if (outcome.duplicated) {
      return {
        duplicated: true,
        turnId: outcome.turnId,
        ...(outcome.cachedResponse === undefined ? {} : { cachedResponse: outcome.cachedResponse }),
      };
    }
    if (outcome.compiledContext !== undefined) {
      runtime.rememberCompiledContext(
        outcome.envelope.sessionId,
        outcome.turnId,
        outcome.compiledContext,
      );
    }
    if (outcome.preprocessDurationMs !== undefined) {
      telemetry?.recordExtensionCall(outcome.envelope.sessionId, outcome.turnId, {
        extensionId: "ingress-ux",
        method: "hook.preprocess_input",
        durationMs: outcome.preprocessDurationMs,
        ok: outcome.preprocessFallbackUsed !== true,
        fallbackUsed: outcome.preprocessFallbackUsed === true,
      });
    }

    // 若之前存在尚未吐出正文首字的占位气泡，静默回收之，绝不残留 No speech delivered 墓碑。
    await onUserFollowUp?.(outcome.envelope.sessionId);

    const { compiledUserText } = extractCompiledTurnView(outcome);
    const mediaTickets = buildMediaTickets(outcome.envelope.parts);
    const ambientNotes = outcome.compiledContext?.ambientNotes;

    executive.enqueueEvent(outcome.envelope.sessionId, {
      type: "USER_SPOKE",
      turnId: outcome.turnId,
      text: compiledUserText,
      envelope: outcome.envelope,
      compiledText: compiledUserText,
      ...(mediaTickets.length > 0 ? { mediaTickets } : {}),
      ...(ambientNotes !== undefined && ambientNotes.length > 0 ? { ambientNotes } : {}),
    });

    const state = executive.getSessionState(outcome.envelope.sessionId);
    return {
      duplicated: false,
      turnId: outcome.turnId,
      status: state.status,
      ...(outcome.preprocessFallbackUsed === undefined
        ? {}
        : { preprocessFallbackUsed: outcome.preprocessFallbackUsed }),
    };
  };

  return { compileRecentTurns, commitBotSpoke, submitGatewayTurn };
}

/**
 * 组装 Web 服务端对应的 Ring 0 隔离 I/O 运行时（游标事件流、强交互状态机、
 * 外层子进程托管器、编译上下文缓存与角色卡热切管理器）。
 */
export async function createWebGatewayRuntime(
  options: CreateWebGatewayRuntimeOptions,
): Promise<WebGatewayRuntime> {
  const egressStore = new SqliteEgressEventStore(options.database);
  const interactionStore = new SqlitePendingInteractionStore(options.database);
  const dedupStore = new SqliteIngressDedupStore(options.database);

  const egressStream = new EgressEventStream(egressStore);
  const interactions = new InteractionManager({
    store: interactionStore,
    egressStream,
    onResumeError: options.onError,
  });

  const extensions = new ExtensionSupervisor({
    parentScope: options.rootScope,
    faultSnapshotDir: resolve(options.dataDirectory, "extension-faults"),
    pingIntervalMs: options.extensionPingIntervalMs ?? DEFAULT_EXTENSION_PING_INTERVAL_MS,
    onDiagnosticError: options.onError,
  });

  const uploadCardsDir = resolve(options.dataDirectory, "character-cards");

  if (options.extensionSpecs !== undefined && options.extensionSpecs.length > 0) {
    for (const rawSpec of options.extensionSpecs) {
      const spec: ExtensionProcessSpec =
        rawSpec.extensionId === "style-pipeline"
          ? {
              ...rawSpec,
              env: {
                CHORUS_CHARACTER_CARDS_DIR: uploadCardsDir,
                ...(options.builtinCardsDirectory === undefined
                  ? {}
                  : { CHORUS_BUILTIN_CARDS_DIR: options.builtinCardsDirectory }),
                ...rawSpec.env,
              },
            }
          : rawSpec;
      try {
        await extensions.register(spec);
      } catch (error: unknown) {
        options.onError(error);
      }
    }
    await extensions.pingAll().catch(options.onError);
  }

  const unregisterWebConsumer = egressStream.registerConsumer({
    consumerId: WEB_UI_CONSUMER_ID,
    onHint: (hint) => {
      if (hint.kind === "turn_closed" || hint.kind === "failure_notice") {
        try {
          egressStream.ack(WEB_UI_CONSUMER_ID, hint.latestSeq);
        } catch (error: unknown) {
          options.onError(error);
        }
      }
    },
  });
  extensions.scope.onDispose("web-ui-cursor-consumer", () => {
    unregisterWebConsumer();
  });

  const gateway = new Ring0Gateway({
    eventLog: options.eventLog,
    dedupStore,
    egressStream,
    interactions,
    extensions,
  });

  const cardManager = new CharacterCardManager({ gateway });
  if (options.extensionSpecs?.some((spec) => spec.extensionId === "style-pipeline")) {
    await cardManager.listCards().catch(() => undefined);
  }

  const compiledContextCache = new Map<string, CompiledContextView>();
  const contextKey = (sessionId: string, turnId: string): string => `${sessionId}\u0000${turnId}`;

  const rememberCompiledContext = (
    sessionId: string,
    turnId: string,
    view: CompiledContextView,
  ): void => {
    if (compiledContextCache.size >= MAX_COMPILED_CONTEXT_CACHE) {
      const oldest = compiledContextCache.keys().next().value;
      if (oldest !== undefined) compiledContextCache.delete(oldest);
    }
    compiledContextCache.set(contextKey(sessionId, turnId), view);
  };

  const getCompiledContext = (sessionId: string, turnId: string): CompiledContextView | undefined =>
    compiledContextCache.get(contextKey(sessionId, turnId));

  const ackWebConsumer = (seq: number): void => {
    try {
      egressStream.ack(WEB_UI_CONSUMER_ID, seq);
    } catch (error: unknown) {
      options.onError(error);
    }
  };

  return {
    capabilities: WEB_CHANNEL_CAPABILITIES,
    egressStream,
    interactions,
    extensions,
    gateway,
    cardManager,
    rememberCompiledContext,
    getCompiledContext,
    ackWebConsumer,
    listCharacterCards: () => cardManager.listCards(),
    activateCharacterCard: (input) => cardManager.activateCard(input),
    debugSnapshot: () => ({
      extensions: extensions.snapshots(),
      cursors: egressStream.listConsumerDiagnostics(),
      faultSnapshots: extensions.faultSnapshots(),
      lastStyleTelemetry: options.telemetry?.latestStyleTelemetry() ?? null,
    }),
  };
}
