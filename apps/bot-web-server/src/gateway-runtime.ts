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
  EgressEventStream,
  ExtensionSupervisor,
  InteractionManager,
  Ring0Gateway,
  type CompiledContextView,
  type ExtensionProcessSpec,
  type IngressSubmitOutcome,
  type SilentKernel,
} from "@chorus-bot/kernel";
import type { BotSpokeDelivery, SpeechConversationTurn } from "@chorus-bot/speech";
import {
  SqliteEgressEventStore,
  SqliteIngressDedupStore,
  SqlitePendingInteractionStore,
  type EventLogStore,
  type SqliteDatabase,
} from "@chorus-bot/store";
import {
  CharacterCardManager,
  type ActivateCharacterCardInput,
  type ActivateCharacterCardOutcome,
  type CharacterCardListResponse,
} from "./card-manager.js";
import type { GatewayTurnSubmitResult } from "./app-types.js";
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
 * 从 ContextCompiler 产出的 LlmMessage[] 投影为内核/表达层共用的净历史视图与当前轮编译文本。
 * 保证 quarantined 毒丸墓碑、thread_log 只读边界、历史思维链剥离全部在实时链路生效。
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
 * 组合根与 Ring0Gateway 的实时对话主链路桥接：
 * 1. 上行统一走 `Ring0Gateway.submitIngress`（幂等去重 + `hook.preprocess_input` + `ContextCompiler`）；
 * 2. 实时历史读取统一走 `ContextCompiler` 净视图；
 * 3. 下行完结统一走 `Ring0Gateway.commitSpeech`（`hook.render_egress` + `egress_events` 落盘 + `web-ui` 游标推进）。
 */
export function createGatewayLiveBridge(deps: {
  readonly runtime: WebGatewayRuntime;
  readonly eventLog: EventLogStore;
  readonly kernel: SilentKernel;
  readonly telemetry?: TelemetryRecorder;
  readonly touchSession: (sessionId: string) => void;
}) {
  const { runtime, eventLog, kernel, telemetry, touchSession } = deps;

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
    const shouldCommitThroughGateway =
      delivery.visibility !== "quarantined" &&
      delivery.speechKind !== "ack" &&
      delivery.actualSpokenText.trim().length > 0;
    if (shouldCommitThroughGateway) {
      const committed = await runtime.gateway.commitSpeech({
        sessionId: delivery.sessionId,
        turnId: delivery.turnId,
        text: delivery.actualSpokenText,
        capabilities: runtime.capabilities,
        wasInterrupted: delivery.wasInterrupted,
        ...(delivery.speechKind === undefined ? {} : { speechKind: delivery.speechKind }),
        skipEventLogAppend: true,
      });
      runtime.ackWebConsumer(committed.event.seq);
      await kernel.handleBotSpoke({
        ...delivery,
        actualSpokenText: committed.render.result.text,
        skipEgressPublish: true,
      });
      return;
    }
    await kernel.handleBotSpoke(delivery);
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
    const { compiledUserText, compiledHistory } = extractCompiledTurnView(outcome);
    const acceptance = await kernel.handleUserInput({
      sessionId: outcome.envelope.sessionId,
      turnId: outcome.turnId,
      userText: compiledUserText,
      modality: "text",
      inputEnvelope: outcome.envelope,
      skipUserEventAppend: true,
      precompiledHistory: compiledHistory,
      ...(outcome.compiledContext !== undefined && outcome.compiledContext.ambientNotes.length > 0
        ? { ambientNotes: outcome.compiledContext.ambientNotes }
        : {}),
    });
    return {
      duplicated: false,
      turnId: outcome.turnId,
      state: acceptance.state,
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
 * 全部子进程与清理项均挂载在 rootScope 子域下，保证停机时一致回收。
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
      // 为 style-pipeline 注入持久化角色卡目录环境变量，保证子进程崩溃重建后仍可读取已上传卡片。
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
        // 单个外层扩展启动失败不影响核心 Web 进程存活（Fail-Open）。
        options.onError(error);
      }
    }
    // 启动后做一次轻量 ping 采集初始 RSS，让 Inspector [Extensions] 面板立即可见真实内存占用。
    await extensions.pingAll().catch(options.onError);
  }

  // 注册 Web 主消费者游标，并挂载在 extensions 子域下，停机时自动注销且不污染 rootScope 标签。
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
  // 启动期预同步一次当前激活角色卡元数据，保证首轮即可在遥测与调试面板暴露真实文件名。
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
