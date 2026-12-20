import { performance } from "node:perf_hooks";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  getCurrentTurnTrace,
  type CapabilityExecutor,
  type ChannelGateway,
  type CognitiveSidecar,
  type DomainEvent,
  type OutboundSpeechChunk,
  type SpeechDeliveryResult,
  type StanceFrame,
  type TurnDecisionObservation,
} from "@chorus-bot/contracts";
import { DefaultCapabilityRegistry, DefaultWorkerPool, McpAdapter } from "@chorus-bot/capabilities";
import { SleepMockExecutor } from "@chorus-bot/capabilities/testing";
import {
  DefaultSilentKernel,
  DefaultSlowOrchestrator,
  DefaultStep0Router,
  LegacyStep0DecisionGate,
  type KernelEventSink,
  type SlowOrchestrator,
  type Step0Decision,
  type Step0Router,
} from "@chorus-bot/kernel";
import type { LlmClient } from "@chorus-bot/llm";
import {
  DefaultSpeechRunner,
  LlmTalker,
  type Talker,
  type TalkerRequest,
} from "@chorus-bot/speech";
import { MockChannelGateway } from "@chorus-bot/speech/testing";
import { MemoryEventLog, MemoryStateStore } from "@chorus-bot/store";
import { MemorySidecar } from "@chorus-bot/plugin-memory";
import { AnnotatedLlmClient, PlannerOverrideClient } from "./annotated-llm.js";
import type { BenchmarkScenario } from "./schema.js";
import { buildReplayItems } from "./timeline.js";
import { errorText, type TraceRecorder, type RunConfiguration } from "./trace.js";

const rootDirectory = fileURLToPath(new URL("../../..", import.meta.url));
const controlledManifestPath = fileURLToPath(
  new URL("../fixtures/capabilities.controlled.yaml", import.meta.url),
);
const controlledHoldManifestPath = fileURLToPath(
  new URL("../fixtures/capabilities.controlled-hold.yaml", import.meta.url),
);

export interface BenchmarkHarnessOptions {
  readonly scenario: BenchmarkScenario;
  readonly configuration: RunConfiguration;
  readonly recorder: TraceRecorder;
  readonly liveLlm?: LlmClient;
}

export async function createBenchmarkHarness(options: BenchmarkHarnessOptions) {
  const { scenario, configuration, recorder } = options;
  if (configuration.llmMode === "live" && options.liveLlm === undefined) {
    throw new Error("live 模式必须提供 ModelRouter");
  }
  if (configuration.workerMode === "e2e" && configuration.llmMode !== "live") {
    throw new Error("e2e Worker 模式要求 live LLM，避免伪造端到端验收");
  }
  const errors: string[] = [];
  const reportError = (error: unknown): void => {
    const text = errorText(error);
    errors.push(text);
    recorder.record("ERROR", { payload: { error: text } });
  };
  const replayItems = buildReplayItems(scenario, configuration.coalesceMs);
  const annotated = new AnnotatedLlmClient(replayItems, scenario.memorySeed ?? []);
  const client =
    options.liveLlm === undefined
      ? annotated
      : configuration.workerMode === "controlled"
        ? new PlannerOverrideClient(options.liveLlm, annotated)
        : options.liveLlm;

  const eventLog = new TracedEventLog(recorder);
  const mindStates = new MemoryStateStore();
  const registry = new DefaultCapabilityRegistry();
  let controlledExecutor: SleepMockExecutor | undefined;
  let receiptSequence = 0;
  if (configuration.workerMode === "controlled") {
    await registry.loadManifestFromYaml(
      scenario.controlledManifest === "hold" ? controlledHoldManifestPath : controlledManifestPath,
    );
    controlledExecutor = new SleepMockExecutor({
      delayMs: 1000,
      tools: [
        tool("web_search"),
        tool("get_market_quote"),
        tool("generate_image"),
        tool("inpaint_image"),
        tool("convert_document"),
      ],
      receipt: ({ spec, actionId, args }) => {
        const profile = args["benchmarkProfile"];
        receiptSequence += 1;
        recorder.record("WORKER_FINISHED", { actionId, payload: { capId: spec.capId, profile } });
        if (profile === "TIMEOUT") {
          return {
            status: "FAILED",
            summary: "受控故障：6 秒内未获得可确认结果。",
            errorCode: "INJECTED_TIMEOUT",
          };
        }
        if (spec.capId === "creative_image_gen") {
          return { summary: "插画《雨夜和弦》已经完成。" };
        }
        return {
          summary: "已确认：{{slot_result}}。",
          rawPayload: {
            // 每次结果必须可区分：完全相同的结果会被 SpeechGate 判为“没有新增信息”而静默。
            result: `受控${spec.capId === "doc_convert" ? "转换" : "检索"}结果 #${receiptSequence}（非真实外部事实）`,
            price: "584.20 CNY",
            changePct: "+0.00%",
            sourceTime: "2026-01-01T00:00:00+08:00",
          },
        };
      },
      onAbort: (actionId) => recorder.record("WORKER_ABORTED", { actionId }),
    });
    const executor: CapabilityExecutor =
      scenario.controlledWorkerDelayMs === undefined
        ? controlledExecutor
        : new ForcedDelayCapabilityExecutor(controlledExecutor, scenario.controlledWorkerDelayMs);
    registry.registerExecutor("local_ts", executor);
  } else {
    await registry.loadManifestFromYaml(`${rootDirectory}/config/capabilities.yaml`);
    const mcp = new McpAdapter();
    registry.registerExecutor("mcp_stdio", mcp);
    registry.registerExecutor("mcp_streamable_http", mcp);
    registry.registerExecutor("mcp_sse", mcp);
  }

  // 记录本次运行实际登记的能力：live 评分时，要求未登记能力的标签行会被跳过而不是算成模型错误。
  recorder.record("CAPABILITIES", {
    payload: { capIds: registry.listRouterCards().map((card) => card.capId) },
  });

  const memory = new MemorySidecar({
    databasePath: ":memory:",
    // live 用真实提取器评测记忆污染；annotated 用标签驱动的确定性提取器，
    // 此时污染指标只验证“侧车是否收到正确文本/回合”，不代表模型提取质量。
    llmClient: options.liveLlm ?? annotated,
    onExtractionError: (error) => {
      recorder.record("MEMORY_EXTRACTION_FALLBACK", { payload: { error: errorText(error) } });
    },
  });
  for (const seed of scenario.memorySeed ?? []) {
    await memory.onTurnCommitted({ sessionId: scenario.sessionId, ...seed });
  }
  const sidecar = new TracedSidecar(memory, scenario, recorder);
  registry.registerSidecar(sidecar);
  const workers = new DefaultWorkerPool(registry);
  const orchestrator = new TracedSlowOrchestrator(
    new DefaultSlowOrchestrator(client, registry, workers),
    recorder,
  );
  const gateway = new TracedGateway(recorder, configuration.idlePushThresholdMs);
  const persona = await readFile(`${rootDirectory}/config/persona.md`, "utf8");
  const talker = new TracedTalker(
    new LlmTalker({ client, cacheableSystemPrefix: persona }),
    recorder,
  );
  const step0 = new TracedStep0Router(new DefaultStep0Router(client), recorder);
  let gate: DefaultSpeechRunner;
  const sink: KernelEventSink = {
    onSpeechDirective: (request) => {
      recorder.record("SPEECH_DIRECTIVE", {
        turnId: request.turnId,
        payload: {
          speechId: request.speechId,
          directive: request.directive,
          mindVersion: request.mindVersion,
        },
      });
      gate.startDirective(request);
    },
    onSpeechCancel: (sessionId, turnId, reason) => gate.cancelDirective(sessionId, turnId, reason),
    // 新内核只为 Spark/主动表达保留该入口；普通 worker 走 DECISION_OBSERVED。
    onMindStateUpdated: async (input) => {
      recorder.record("MIND_STATE", {
        payload: {
          stateVersion: input.mindState.stateVersion,
          triggerReason: input.triggerReason,
          completedActionId: input.completedActionId,
          mindState: input.mindState,
        },
      });
      await gate.onMindStateUpdated(input);
    },
  };
  const kernel = new DefaultSilentKernel({
    eventLog,
    mindStates,
    decisionGate: new LegacyStep0DecisionGate(step0, registry),
    ...(scenario.expectations.some((expectation) => expectation.posture === "HOLD")
      ? { turnLimits: { stallPulseMs: 1800 } }
      : {}),
    onTurnDecision: (observation) => {
      const legacyDecision =
        observation.event.type === "USER_INPUT"
          ? step0.takeDecision(observation.event.text)
          : undefined;
      recorder.record("DECISION_OBSERVED", {
        turnId: observation.turnId,
        payload: {
          observation,
          ...(legacyDecision === undefined ? {} : { legacyDecision }),
        },
      });
      if (observation.event.type === "USER_INPUT") {
        // @legacy 保留旧指标输入形状；权威协议事实是上面的 observation 与 acceptance。
        recorder.record("STANCE_READY", {
          turnId: observation.turnId,
          payload: {
            stance: legacyStanceProjection(observation, legacyDecision),
            observation,
            legacy: true,
          },
        });
      }
    },
    orchestrator,
    registry,
    sink,
    prefetchTimeoutMs: 80,
    onBackgroundError: reportError,
  });
  gate = new DefaultSpeechRunner({
    gateway,
    talker,
    recentTurns: (sessionId) => eventLog.listRecentTurns(sessionId, 3),
    onBotSpoke: (delivery) => kernel.handleBotSpoke(delivery),
    onError: reportError,
  });

  return {
    kernel,
    gate,
    gateway,
    eventLog,
    mindStates,
    workers,
    orchestrator,
    annotated,
    controlledExecutor,
    sidecar,
    errors,
    dispose: async () => {
      // 收尾超时或异常时不能把仍在跑的 Worker/慢计划带进下一段或落盘结果。
      const residual = [
        ...orchestrator.pendingActionIdsForSession(scenario.sessionId),
        ...workers.listActiveActions(scenario.sessionId).map((action) => action.actionId),
      ];
      if (residual.length > 0) {
        await orchestrator.cancelActions([...new Set(residual)], "benchmark scenario disposed");
        await orchestrator.drainSession(scenario.sessionId, 2000);
      }
      await gate.dispose();
      await kernel.dispose();
      await sidecar.drain();
      memory.dispose();
    },
  };
}

class TracedSlowOrchestrator implements SlowOrchestrator {
  readonly #pendingBySession = new Map<string, Map<string, Promise<void>>>();

  public constructor(
    private readonly inner: SlowOrchestrator,
    private readonly recorder: TraceRecorder,
  ) {}

  public spawnAction(params: Parameters<SlowOrchestrator["spawnAction"]>[0]): Promise<void> {
    // ActiveAction 在运行时装配 originTurnId；Step0 PlannedAction 的公开类型不含该内核字段。
    const originTurnId = (params.action as { readonly originTurnId?: string }).originTurnId;
    this.recorder.record("WORKER_STARTED", {
      ...(originTurnId === undefined ? {} : { turnId: originTurnId }),
      actionId: params.action.actionId,
      payload: { capId: params.action.capId, stage: "ORCHESTRATION" },
    });
    const pending = this.inner.spawnAction(params);
    let session = this.#pendingBySession.get(params.sessionId);
    if (session === undefined) {
      session = new Map();
      this.#pendingBySession.set(params.sessionId, session);
    }
    const pendingMap = session;
    pendingMap.set(params.action.actionId, pending);
    void pending
      .finally(() => {
        if (pendingMap.get(params.action.actionId) === pending)
          pendingMap.delete(params.action.actionId);
        if (pendingMap.size === 0 && this.#pendingBySession.get(params.sessionId) === pendingMap) {
          this.#pendingBySession.delete(params.sessionId);
        }
      })
      .catch(() => undefined);
    return pending;
  }

  public cancelActions(actionIds: readonly string[], reason: string): Promise<void> {
    return this.inner.cancelActions(actionIds, reason);
  }

  public pendingForSession(sessionId: string): number {
    return this.#pendingBySession.get(sessionId)?.size ?? 0;
  }

  public pendingActionIdsForSession(sessionId: string): readonly string[] {
    return [...(this.#pendingBySession.get(sessionId)?.keys() ?? [])];
  }

  /** 取消后给慢计划一个有限窗口落出 CANCELLED，避免留下悬空后台任务。 */
  public async drainSession(sessionId: string, timeoutMs: number): Promise<void> {
    const pending = [...(this.#pendingBySession.get(sessionId)?.values() ?? [])];
    if (pending.length === 0) return;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }
}

class TracedEventLog extends MemoryEventLog {
  public constructor(private readonly recorder: TraceRecorder) {
    super();
  }

  public override async append(event: DomainEvent): Promise<number> {
    return await this.#append(event, "DOMAIN_EVENT");
  }

  /** 注入切片中 Bot 自己的历史回复；只进 EventLog，不触发侧车，也不计入本次 Bot 输出。 */
  public async appendHistory(event: DomainEvent): Promise<number> {
    return await this.#append(event, "CONTEXT_INJECTED");
  }

  async #append(
    event: DomainEvent,
    traceType: "DOMAIN_EVENT" | "CONTEXT_INJECTED",
  ): Promise<number> {
    const seqId = await super.append(event);
    const sequenced = { ...event, seqId } as DomainEvent;
    const turnId = "turnId" in event ? event.turnId : undefined;
    const actionId = event.type === "WORKER_UPDATE" ? event.actionId : undefined;
    this.recorder.record(traceType, {
      ...(turnId === undefined ? {} : { turnId }),
      ...(actionId === undefined ? {} : { actionId }),
      payload: { event: sequenced },
    });
    return seqId;
  }
}

class TracedStep0Router implements Step0Router {
  readonly #decisionsByUserText = new Map<string, Step0Decision[]>();

  public constructor(
    private readonly inner: Step0Router,
    private readonly recorder: TraceRecorder,
  ) {}

  public async decide(params: Parameters<Step0Router["decide"]>[0]) {
    const startedAt = performance.now();
    this.recorder.record("STEP0_STARTED", { payload: { userText: params.userText } });
    try {
      const decision = await this.inner.decide(params);
      const decisions = this.#decisionsByUserText.get(params.userText) ?? [];
      decisions.push(decision);
      this.#decisionsByUserText.set(params.userText, decisions);
      this.recorder.record("STEP0_FINISHED", {
        payload: { userText: params.userText, durationMs: elapsed(startedAt), decision },
      });
      return decision;
    } catch (error) {
      this.recorder.record("STEP0_FINISHED", {
        payload: {
          userText: params.userText,
          durationMs: elapsed(startedAt),
          error: errorText(error),
        },
      });
      throw error;
    }
  }

  public takeDecision(userText: string): Step0Decision | undefined {
    const decisions = this.#decisionsByUserText.get(userText);
    const decision = decisions?.shift();
    if (decisions?.length === 0) this.#decisionsByUserText.delete(userText);
    return decision;
  }
}

class TracedTalker implements Talker {
  public constructor(
    private readonly inner: Talker,
    private readonly recorder: TraceRecorder,
  ) {}

  public streamReply(request: TalkerRequest): AsyncIterable<string> {
    const recorder = this.recorder;
    const inner = this.inner;
    return (async function* (): AsyncIterable<string> {
      recorder.record("TALKER_STARTED", {
        turnId: request.stance.turnId,
        payload: {
          stance: request.stance,
          mindState: request.mindState,
          ...(request.speechDirective === undefined
            ? {}
            : { speechDirective: request.speechDirective }),
        },
      });
      try {
        for await (const chunk of inner.streamReply(request)) yield chunk;
        recorder.record("TALKER_FINISHED", {
          turnId: request.stance.turnId,
          payload: { stateVersion: request.mindState.stateVersion },
        });
      } catch (error) {
        recorder.record("TALKER_FINISHED", {
          turnId: request.stance.turnId,
          payload: { error: errorText(error), stateVersion: request.mindState.stateVersion },
        });
        throw error;
      }
    })();
  }
}

class TracedGateway implements ChannelGateway {
  public readonly channelId = "benchmark-qq";
  public readonly modality = "text" as const;
  public readonly idlePushThresholdMs: number;
  private readonly inner: MockChannelGateway;
  private readonly openUtterances = new Set<string>();

  public constructor(
    private readonly recorder: TraceRecorder,
    idlePushThresholdMs: number,
  ) {
    this.idlePushThresholdMs = idlePushThresholdMs;
    this.inner = new MockChannelGateway({
      channelId: this.channelId,
      modality: "text",
      idlePushThresholdMs,
      beforePush: (chunk) => {
        const turnTrace = getCurrentTurnTrace();
        recorder.record("GATEWAY_CHUNK", {
          turnId: chunk.turnId,
          payload: {
            utteranceId: chunk.utteranceId,
            deltaText: chunk.deltaText,
            isFinal: chunk.isFinal,
            // 只在首块会含完整时间字段；后续快照用于诊断也不会改变业务协议。
            ...(turnTrace === undefined ? {} : { turnLatencyTrace: { ...turnTrace } }),
          },
        });
      },
      beforeAbort: (utteranceId, reason) => {
        recorder.record("GATEWAY_ABORT", { payload: { utteranceId, reason } });
      },
      beforeFinish: (utteranceId) => {
        recorder.record("GATEWAY_FINISH", { payload: { utteranceId } });
      },
    });
  }

  public get openUtteranceCount(): number {
    return this.openUtterances.size;
  }

  public async beginUtterance(utteranceId: string, turnId: string): Promise<void> {
    this.recorder.record("GATEWAY_BEGIN", { turnId, payload: { utteranceId } });
    await this.inner.beginUtterance(utteranceId, turnId);
    this.openUtterances.add(utteranceId);
  }

  public async pushChunk(chunk: OutboundSpeechChunk): Promise<void> {
    await this.inner.pushChunk(chunk);
  }

  public async abortUtterance(utteranceId: string, reason: string): Promise<SpeechDeliveryResult> {
    const result = await this.inner.abortUtterance(utteranceId, reason);
    this.openUtterances.delete(utteranceId);
    return result;
  }

  public async finishUtterance(utteranceId: string): Promise<SpeechDeliveryResult> {
    const result = await this.inner.finishUtterance(utteranceId);
    this.openUtterances.delete(utteranceId);
    return result;
  }
}

class TracedSidecar implements CognitiveSidecar {
  public readonly sidecarId = "memory";
  readonly #messageIdsByText = new Map<string, string[]>();
  readonly #pendingCommits = new Set<Promise<unknown>>();

  public constructor(
    private readonly inner: MemorySidecar,
    private readonly scenario: BenchmarkScenario,
    private readonly recorder: TraceRecorder,
  ) {
    for (const message of scenario.messages) {
      if (message.senderRole !== "target") continue;
      const ids = this.#messageIdsByText.get(message.text) ?? [];
      ids.push(message.id);
      this.#messageIdsByText.set(message.text, ids);
    }
  }

  public getSessionProjection(sessionId: string) {
    return this.inner.getSessionProjection(sessionId);
  }

  public async prefetch(input: Parameters<CognitiveSidecar["prefetch"]>[0]) {
    const startedAt = performance.now();
    const messageId = this.#messageIdsByText.get(input.userText)?.shift();
    const turnId = messageId === undefined ? undefined : `${this.scenario.scenarioId}:${messageId}`;
    this.recorder.record("PREFETCH_STARTED", {
      ...(messageId === undefined ? {} : { messageId }),
      ...(turnId === undefined ? {} : { turnId }),
      payload: { userText: input.userText },
    });
    const memories = await this.inner.prefetch(input);
    this.recorder.record("PREFETCH_FINISHED", {
      ...(messageId === undefined ? {} : { messageId }),
      ...(turnId === undefined ? {} : { turnId }),
      payload: {
        userText: input.userText,
        memories: [...memories],
        durationMs: elapsed(startedAt),
      },
    });
    return memories;
  }

  public onTurnCommitted(input: Parameters<CognitiveSidecar["onTurnCommitted"]>[0]) {
    const startedAt = performance.now();
    this.recorder.record("MEMORY_COMMIT_STARTED", { payload: { userText: input.userText } });
    const commit = this.inner.onTurnCommitted(input).then((patch) => {
      this.recorder.record("MEMORY_COMMIT_FINISHED", {
        payload: { userText: input.userText, patch, durationMs: elapsed(startedAt) },
      });
      return patch;
    });
    this.#pendingCommits.add(commit);
    void commit.finally(() => this.#pendingCommits.delete(commit)).catch(() => undefined);
    return commit;
  }

  public async drain(): Promise<void> {
    await Promise.all([...this.#pendingCommits]);
  }
}

class ForcedDelayCapabilityExecutor implements CapabilityExecutor {
  public constructor(
    private readonly inner: CapabilityExecutor,
    private readonly delayMs: number,
  ) {
    if (!Number.isFinite(delayMs) || delayMs < 0) {
      throw new TypeError("controlledWorkerDelayMs 必须是非负有限数");
    }
  }

  public listToolSchemas(
    spec: Parameters<CapabilityExecutor["listToolSchemas"]>[0],
    signal?: AbortSignal,
  ): ReturnType<CapabilityExecutor["listToolSchemas"]> {
    return this.inner.listToolSchemas(spec, signal);
  }

  public execute(
    input: Parameters<CapabilityExecutor["execute"]>[0],
  ): ReturnType<CapabilityExecutor["execute"]> {
    return this.inner.execute({
      ...input,
      args: { ...input.args, delayMs: this.delayMs },
    });
  }
}

function tool(name: string) {
  return {
    name,
    description: `Controlled benchmark tool ${name}`,
    inputSchema: {
      type: "object",
      properties: { delayMs: { type: "number" }, benchmarkProfile: { type: "string" } },
    },
  };
}

function elapsed(startedAt: number): number {
  return Math.round((performance.now() - startedAt) * 1000) / 1000;
}

/** 只供旧指标读取黄金 posture/control 标签，不回填夹具 actionId 作为权威 workerId。 */
function legacyStanceProjection(
  observation: TurnDecisionObservation,
  decision: Step0Decision | undefined,
): StanceFrame {
  return {
    turnId: observation.turnId,
    stateVersion: 0,
    posture:
      decision?.posture ?? (observation.decision.speech.kind === "SILENT" ? "HOLD" : "DIRECT"),
    holdTimeoutMs: decision?.holdTimeoutMs ?? 0,
    interruptCurrentSpeech: decision?.interruptCurrentSpeech ?? false,
    inflightActions: observation.meter.activeWorkers.map((worker) => ({
      actionId: worker.workerId,
      capId: worker.kind,
      intent: worker.querySummary,
      etaTier: "MEDIUM",
    })),
    missingCapabilities: decision?.missingCapabilities ?? [],
    forbidClaimingIncapacity: true,
    forbidGuessingFacts: true,
    ...(decision?.suggestedAngle === undefined ? {} : { suggestedAngle: decision.suggestedAngle }),
  };
}
