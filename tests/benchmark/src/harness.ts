/**
 * Benchmark 回放测试栈（已切换至 FreehandExecutiveLoop + BackgroundJobRegistry + DecoupledSpeechQueue）。
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { DefaultCapabilityRegistry, McpAdapter } from "@chorus-bot/capabilities";
import {
  EffectScope,
  type CapabilityExecutor,
  type ChannelGateway,
  type DomainEvent,
  type OutboundSpeechChunk,
  type SpeechDeliveryResult,
  type WorkerStepUpdate,
} from "@chorus-bot/contracts";
import { BackgroundJobRegistry, FreehandExecutiveLoop } from "@chorus-bot/kernel";
import type { LlmClient } from "@chorus-bot/llm";
import { MemorySidecar } from "@chorus-bot/plugin-memory";
import { DecoupledSpeechQueue, LlmTalker } from "@chorus-bot/speech";
import { MockChannelGateway } from "@chorus-bot/speech/testing";
import { MemoryEventLog, MemoryStateStore } from "@chorus-bot/store";
import { AnnotatedLlmClient, WORKER_DELAY_MS } from "./annotated-llm.js";
import type { BenchmarkScenario, WorkerProfile } from "./schema.js";
import { buildReplayItems } from "./timeline.js";
import { errorText, type RunConfiguration, type TraceRecorder } from "./trace.js";

const rootDirectory = fileURLToPath(new URL("../../..", import.meta.url));
const controlledManifestPath = fileURLToPath(
  new URL("../fixtures/capabilities.controlled.yaml", import.meta.url),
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
  const errors: string[] = [];
  const reportError = (error: unknown): void => {
    const text = errorText(error);
    errors.push(text);
    recorder.record("ERROR", { payload: { error: text } });
  };

  const scope = new EffectScope(`benchmark:${scenario.scenarioId}`);
  const items = buildReplayItems(scenario, configuration.coalesceMs);
  const annotated = new AnnotatedLlmClient(items, scenario.memorySeed ?? []);
  const client: LlmClient = configuration.llmMode === "live" ? options.liveLlm! : annotated;

  const eventLog = new TracedEventLog(recorder);
  const mindStates = new MemoryStateStore();
  const registry = new DefaultCapabilityRegistry({ parentScope: scope });
  await registry.loadManifestFromYaml(
    configuration.workerMode === "e2e"
      ? `${rootDirectory}/config/capabilities.yaml`
      : controlledManifestPath,
  );

  if (configuration.workerMode === "e2e") {
    const mcp = new McpAdapter();
    registry.registerExecutor("mcp_stdio", mcp);
    registry.registerExecutor("mcp_streamable_http", mcp);
    registry.registerExecutor("mcp_sse", mcp);
  } else {
    const controlled = new ControlledBenchmarkExecutor(recorder);
    registry.registerExecutor("local_ts", controlled);
    registry.registerExecutor("mcp_stdio", controlled);
    registry.registerExecutor("mcp_streamable_http", controlled);
    registry.registerExecutor("mcp_sse", controlled);
  }

  const memory = new MemorySidecar({
    databasePath: ":memory:",
    llmClient: client,
    onExtractionError: reportError,
  });
  for (const seed of scenario.memorySeed ?? []) {
    await memory.onTurnCommitted({
      sessionId: scenario.sessionId,
      userText: seed.userText,
      actualBotSpokenText: seed.actualBotSpokenText,
    });
  }

  const gateway = new TracedGateway(recorder, configuration.idlePushThresholdMs);
  const persona = await readFile(`${rootDirectory}/config/persona.md`, "utf8");
  const talker = new LlmTalker({ client, cacheableSystemPrefix: persona });

  let executive!: FreehandExecutiveLoop;
  const jobs = new BackgroundJobRegistry({
    registry,
    parentScope: scope,
    onEvent: (sessionId, event) => {
      if (event.type === "JOB_FINISHED") {
        recorder.record("WORKER_FINISHED", {
          actionId: event.jobId,
          payload: { capId: event.capability, status: "DONE", summary: event.output },
        });
      } else if (event.type === "JOB_FAILED" || event.type === "JOB_TIMEOUT") {
        recorder.record("WORKER_FINISHED", {
          actionId: event.jobId,
          payload: { capId: event.capability, status: "FAILED" },
        });
      }
      executive.enqueueEvent(sessionId, event);
    },
    onJobsChanged: (_sid, list) => {
      for (const job of list) {
        if (job.status === "running") {
          annotated.registerDispatchedJob(job.jobId);
        } else if (job.status === "cancelled") {
          recorder.record("WORKER_ABORTED", { actionId: job.jobId, payload: { capId: job.capability } });
        }
      }
    },
  });

  const speechQueue = new DecoupledSpeechQueue({
    gateway,
    talker,
    recentTurns: (sessionId) => eventLog.listRecentTurns(sessionId, 6),
    onBotSpoke: async (delivery) => {
      await eventLog.append({
        type: "BOT_SPOKE",
        eventId: `bot:${delivery.turnId}:${Date.now()}`,
        sessionId: delivery.sessionId,
        timestamp: new Date().toISOString(),
        turnId: delivery.turnId,
        actualSpokenText: delivery.actualSpokenText,
        wasInterrupted: delivery.wasInterrupted,
        consumedSparkIds: delivery.consumedSparkIds,
      });
    },
    onError: (err) => reportError(err),
    parentScope: scope,
  });

  executive = new FreehandExecutiveLoop({
    llmClient: client,
    parentScope: scope,
    jobBridge: jobs,
    talkerBridge: {
      speak: async (directive, signal) => {
        recorder.record("SPEECH_DIRECTIVE", {
          turnId: directive.turnId,
          payload: { directive: { kind: "UTTER", intent: directive.intent } },
        });
        return await speechQueue.speak({
          sessionId: directive.sessionId,
          turnId: directive.turnId,
          directive,
          mindState: await mindStates.get(directive.sessionId),
          ...(signal === undefined ? {} : { signal }),
        });
      },
    },
    onError: (error) => reportError(error),
  });

  const submitUserInput = async (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly userText: string;
    readonly modality: "text" | "voice";
  }) => {
    await eventLog.append({
      type: "USER_SPOKE",
      eventId: `user:${input.turnId}`,
      sessionId: input.sessionId,
      timestamp: new Date().toISOString(),
      turnId: input.turnId,
      text: input.userText,
      modality: input.modality,
    });
    executive.enqueueEvent(input.sessionId, {
      type: "USER_SPOKE",
      turnId: input.turnId,
      text: input.userText,
    });
    return { turnId: input.turnId, status: executive.getSessionState(input.sessionId).status };
  };

  return {
    executive,
    jobs,
    speechQueue,
    gateway,
    eventLog,
    mindStates,
    annotated,
    errors,
    submitUserInput,
    dispose: async () => {
      await scope.dispose("benchmark scenario disposed");
      memory.dispose();
    },
  };
}

class ControlledBenchmarkExecutor implements CapabilityExecutor {
  public constructor(private readonly recorder: TraceRecorder) {}

  public async listToolSchemas() {
    return [{ name: "run", description: "controlled benchmark tool", inputSchema: { type: "object" } }];
  }

  public async execute(input: {
    readonly actionId: string;
    readonly spec: { readonly capId: string };
    readonly toolName: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly signal: AbortSignal;
  }): Promise<WorkerStepUpdate> {
    this.recorder.record("WORKER_STARTED", {
      actionId: input.actionId,
      payload: { capId: input.spec.capId },
    });
    const rawProfile = input.args["benchmarkProfile"];
    const profile: WorkerProfile =
      rawProfile === "FAST" ||
      rawProfile === "MEDIUM" ||
      rawProfile === "LONG" ||
      rawProfile === "TIMEOUT"
        ? rawProfile
        : "FAST";
    const delayMs =
      typeof input.args["delayMs"] === "number" ? input.args["delayMs"] : WORKER_DELAY_MS[profile];
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, delayMs);
      input.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
    if (input.signal.aborted) {
      return {
        actionId: input.actionId,
        capId: input.spec.capId,
        status: "CANCELLED",
        summary: "cancelled",
      };
    }
    if (profile === "TIMEOUT") {
      return {
        actionId: input.actionId,
        capId: input.spec.capId,
        status: "FAILED",
        summary: "受控执行超时",
        errorCode: "TIMEOUT",
      };
    }
    const query = typeof input.args["query"] === "string" ? input.args["query"] : "";
    return {
      actionId: input.actionId,
      capId: input.spec.capId,
      status: "DONE",
      summary:
        input.spec.capId === "creative_image_gen"
          ? `雨夜和弦成品已完成（${query}）`
          : `受控检索结果：${query || "已确认最新数据"}`,
    };
  }
}

class TracedEventLog extends MemoryEventLog {
  public constructor(private readonly recorder: TraceRecorder) {
    super();
  }

  public override async append(event: DomainEvent): Promise<number> {
    const seqId = await super.append(event);
    this.recorder.record("DOMAIN_EVENT", {
      ...("turnId" in event ? { turnId: event.turnId } : {}),
      payload: { event },
    });
    return seqId;
  }

  public async seedBotMessage(sessionId: string, turnId: string, text: string): Promise<void> {
    await super.append({
      type: "BOT_SPOKE",
      eventId: `seed-bot:${turnId}`,
      sessionId,
      timestamp: new Date().toISOString(),
      turnId,
      actualSpokenText: text,
      wasInterrupted: false,
      consumedSparkIds: [],
    });
  }

  public async appendHistory(event: DomainEvent): Promise<number> {
    return await super.append(event);
  }
}

class TracedGateway implements ChannelGateway {
  public readonly channelId = "benchmark-text";
  public readonly modality = "text" as const;
  public readonly idlePushThresholdMs: number;
  readonly #inner: MockChannelGateway;
  readonly #open = new Set<string>();

  public constructor(
    private readonly recorder: TraceRecorder,
    idlePushThresholdMs: number,
  ) {
    this.idlePushThresholdMs = idlePushThresholdMs;
    this.#inner = new MockChannelGateway({ modality: "text", idlePushThresholdMs });
  }

  public get openUtteranceCount(): number {
    return this.#open.size;
  }

  public async beginUtterance(utteranceId: string, turnId: string): Promise<void> {
    this.#open.add(utteranceId);
    this.recorder.record("GATEWAY_BEGIN", { turnId, payload: { utteranceId } });
    await this.#inner.beginUtterance(utteranceId, turnId);
  }

  public async pushChunk(chunk: OutboundSpeechChunk): Promise<void> {
    this.recorder.record("GATEWAY_CHUNK", {
      turnId: chunk.turnId,
      payload: { utteranceId: chunk.utteranceId, deltaText: chunk.deltaText },
    });
    await this.#inner.pushChunk(chunk);
  }

  public async abortUtterance(utteranceId: string, reason: string): Promise<SpeechDeliveryResult> {
    this.#open.delete(utteranceId);
    const result = await this.#inner.abortUtterance(utteranceId, reason);
    this.recorder.record("GATEWAY_ABORT", {
      turnId: result.turnId,
      payload: { utteranceId, reason, actualSpokenText: result.actualSpokenText },
    });
    return result;
  }

  public async finishUtterance(utteranceId: string): Promise<SpeechDeliveryResult> {
    this.#open.delete(utteranceId);
    const result = await this.#inner.finishUtterance(utteranceId);
    this.recorder.record("GATEWAY_FINISH", {
      turnId: result.turnId,
      payload: { utteranceId, actualSpokenText: result.actualSpokenText },
    });
    return result;
  }
}
