import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  DefaultCapabilityRegistry,
  DefaultWorkerPool,
  LocalTsExecutor,
  McpAdapter,
} from "@chorus-bot/capabilities";
import {
  DefaultSilentKernel,
  DefaultSlowOrchestrator,
  DefaultStep0Router,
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
import { DefaultSpeechGate, LlmTalker } from "@chorus-bot/speech";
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
}

/** apps 是唯一组合根：在这里连接双向回调，核心包之间仍保持编译期隔离。 */
export async function createCliBot(options: CliBotOptions) {
  await mkdir(options.dataDirectory, { recursive: true });
  const config = options.configDirectory;
  const reportError = options.onError ?? ((error: unknown) => console.error(error));
  const llm = await createModelRouter(resolve(config, "models.yaml"));
  const registry = new DefaultCapabilityRegistry();
  await registry.loadManifestFromYaml(resolve(config, "capabilities.yaml"));
  // 组合根只开一条连接：事件日志、MindState、产物索引与 V2 记忆 6 表共享 chorus.db。
  const database = openChorusDatabase(resolve(options.dataDirectory, "chorus.db"));
  const memory = new MemorySidecar({
    database: database.raw,
    llmClient: llm,
    onExtractionError: reportError,
  });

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
  const workers = new DefaultWorkerPool(registry, { artifactStore: artifacts });
  const orchestrator = new DefaultSlowOrchestrator(llm, registry, workers);
  const gateway = new TextChannelGateway(options.write);
  const talker = new LlmTalker({
    client: llm,
    cacheableSystemPrefix: await readFile(resolve(config, "persona.md"), "utf8"),
  });

  let gate: DefaultSpeechGate;
  const sink: KernelEventSink = {
    onStanceReady: (input) => gate.onStanceFrame(input),
    onMindStateUpdated: (input) => gate.onMindStateUpdated(input),
  };
  const kernel = new DefaultSilentKernel({
    eventLog,
    mindStates,
    registry,
    orchestrator,
    step0: new DefaultStep0Router(llm),
    sink,
    prefetchTimeoutMs: 80,
    onBackgroundError: reportError,
  });
  gate = new DefaultSpeechGate({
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
    mindStates,
    eventLog,
    dispose: async () => {
      await gate.dispose();
      memory.dispose();
      database.close();
    },
  };
}
