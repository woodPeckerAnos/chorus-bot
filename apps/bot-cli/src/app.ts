import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { EffectScope, type TurnDecisionObservation } from "@chorus-bot/contracts";
import {
  DefaultCapabilityRegistry,
  DefaultWorkerPool,
  LocalTsExecutor,
  McpAdapter,
} from "@chorus-bot/capabilities";
import {
  DefaultSilentKernel,
  DefaultSlowOrchestrator,
  DefaultTurnDecisionGate,
  type KernelEventSink,
} from "@chorus-bot/kernel";
import { EmotionSidecar } from "@chorus-bot/plugin-emotion";
import {
  MEMORY_RECALL_CAP_ID,
  MEMORY_RECALL_HANDLER_KEY,
  MEMORY_RECALL_TOOLS,
  MemoryRecallExecutor,
  MemoryRecallProjector,
  MemorySidecar,
} from "@chorus-bot/plugin-memory";
import { DefaultSpeechRunner, LlmTalker } from "@chorus-bot/speech";
import {
  LocalArtifactStore,
  openChorusDatabase,
  SqliteEventLog,
  SqliteMindStateStore,
} from "@chorus-bot/store";
import { createModelRouter } from "./model-router.js";
import { TextChannelGateway } from "./text-channel.js";

export interface CliBotOptions {
  readonly configDirectory: string;
  readonly dataDirectory: string;
  readonly write: (text: string) => void;
  readonly onError?: (error: unknown) => void;
  /** 只读决策观测，供确定性报告记录每次重入；不反向影响策略。 */
  readonly onTurnDecision?: (observation: TurnDecisionObservation) => void;
}

/** apps 是唯一组合根：双向回调在此连接，核心包仍保持编译期依赖边界。 */
export async function createCliBot(options: CliBotOptions) {
  await mkdir(options.dataDirectory, { recursive: true });
  const rootScope = new EffectScope("app:bot-cli");
  // fork 顺序的逆序即停机顺序：sessions → speech → plugins → capabilities。
  const capabilitiesScope = rootScope.fork("capabilities");
  const pluginsScope = rootScope.fork("plugins");
  const speechScope = rootScope.fork("speech");
  const kernelScope = rootScope.fork("sessions");
  const config = options.configDirectory;
  const reportError = options.onError ?? ((error: unknown) => console.error(error));
  const llm = await createModelRouter(resolve(config, "models.yaml"));
  const registry = new DefaultCapabilityRegistry({ parentScope: capabilitiesScope });
  await registry.loadManifestFromYaml(resolve(config, "capabilities.yaml"));
  const database = openChorusDatabase(resolve(options.dataDirectory, "chorus.db"));
  rootScope.onDispose("sqlite-main", () => database.close());
  const memory = new MemorySidecar({
    database: database.raw,
    llmClient: llm,
    onExtractionError: reportError,
    extractionSignal: pluginsScope.signal,
  });
  rootScope.onDispose("sidecar-memory", () => memory.dispose());

  const mcp = new McpAdapter();
  registry.registerExecutor("mcp_stdio", mcp);
  registry.registerExecutor("mcp_streamable_http", mcp);
  registry.registerExecutor("mcp_sse", mcp);
  const localExecutor = new LocalTsExecutor();
  const memoryRecallExecutor = new MemoryRecallExecutor({
    coldStore: memory.coldStore,
    onRecalled: (sessionId, payload) => memory.recordExplicitRecall(sessionId, payload),
  });
  localExecutor.register(
    MEMORY_RECALL_HANDLER_KEY,
    (input) => memoryRecallExecutor.runLocalHandler(input),
    MEMORY_RECALL_TOOLS,
  );
  registry.registerExecutor("local_ts", localExecutor);
  registry.registerProjector(MEMORY_RECALL_CAP_ID, new MemoryRecallProjector());

  registry.registerSidecar(memory);
  registry.registerSidecar(new EmotionSidecar());
  const eventLog = new SqliteEventLog(database);
  const mindStates = new SqliteMindStateStore(database);
  const artifacts = new LocalArtifactStore({
    directory: resolve(options.dataDirectory, "artifacts"),
    database,
  });
  const workers = new DefaultWorkerPool(registry, {
    artifactStore: artifacts,
    parentScope: capabilitiesScope,
  });
  const orchestrator = new DefaultSlowOrchestrator(llm, registry, workers);
  const gateway = new TextChannelGateway(options.write);
  const talker = new LlmTalker({
    client: llm,
    cacheableSystemPrefix: await readFile(resolve(config, "persona.md"), "utf8"),
  });

  let gate: DefaultSpeechRunner;
  const sink: KernelEventSink = {
    onSpeechDirective: (request) => gate.startDirective(request),
    onSpeechCancel: (sessionId, turnId, reason) => gate.cancelDirective(sessionId, turnId, reason),
    // 主动 Spark 仍走既有通道；普通 worker 不再直接调用该入口。
    onMindStateUpdated: (input) => gate.onMindStateUpdated(input),
  };
  const kernel = new DefaultSilentKernel({
    eventLog,
    mindStates,
    registry,
    orchestrator,
    decisionGate: new DefaultTurnDecisionGate(llm, { onFallback: reportError }),
    sink,
    parentScope: kernelScope,
    prefetchTimeoutMs: 80,
    ...(options.onTurnDecision === undefined ? {} : { onTurnDecision: options.onTurnDecision }),
    onBackgroundError: reportError,
  });
  gate = new DefaultSpeechRunner({
    gateway,
    talker,
    recentTurns: (sessionId) => eventLog.listRecentTurns(sessionId, 3),
    onBotSpoke: (delivery) => kernel.handleBotSpoke(delivery),
    onError: reportError,
    parentScope: speechScope,
  });

  return {
    kernel,
    gate,
    gateway,
    mindStates,
    eventLog,
    dispose: async () => {
      await rootScope.dispose("shutdown");
    },
  };
}
