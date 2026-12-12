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
import { MemorySidecar } from "@chorus-bot/plugin-memory";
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
  const mcp = new McpAdapter();
  registry.registerExecutor("mcp_stdio", mcp);
  registry.registerExecutor("mcp_streamable_http", mcp);
  registry.registerExecutor("mcp_sse", mcp);
  registry.registerExecutor("local_ts", new LocalTsExecutor());

  const memory = new MemorySidecar({
    databasePath: resolve(options.dataDirectory, "memory.db"),
    llmClient: llm,
    onExtractionError: reportError,
  });
  registry.registerSidecar(memory);
  registry.registerSidecar(new EmotionSidecar());

  // 组合根只开一条连接：事件日志、MindState 与产物索引必须看到彼此的写入。
  const database = openChorusDatabase(resolve(options.dataDirectory, "chorus.db"));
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
