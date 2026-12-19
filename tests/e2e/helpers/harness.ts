import { fileURLToPath } from "node:url";
import type { CognitiveSidecar } from "@chorus-bot/contracts";
import { DefaultCapabilityRegistry, DefaultWorkerPool } from "@chorus-bot/capabilities";
import { SleepMockExecutor } from "@chorus-bot/capabilities/testing";
import {
  DefaultSilentKernel,
  DefaultSlowOrchestrator,
  DefaultStep0Router,
  type KernelEventSink,
  type Step0Decision,
} from "@chorus-bot/kernel";
import { FakeLlmClient } from "@chorus-bot/llm";
import { DefaultSpeechGate, LlmTalker, type TalkerRequest } from "@chorus-bot/speech";
import { MockChannelGateway, MockTalker, type MockTalkerHandler } from "@chorus-bot/speech/testing";
import { MemoryEventLog, MemoryStateStore } from "@chorus-bot/store";

const manifestPath = fileURLToPath(new URL("../fixtures/capabilities.yaml", import.meta.url));

export interface CommittedTurn {
  readonly sessionId: string;
  readonly userText: string;
  readonly actualBotSpokenText: string;
}

export class RecordingSidecar implements CognitiveSidecar {
  public readonly sidecarId = "e2e-recorder";
  public readonly committed: CommittedTurn[] = [];
  public readonly prefetchInputs: string[] = [];
  private readonly waiters: Array<() => void> = [];

  public async prefetch(
    input: Parameters<CognitiveSidecar["prefetch"]>[0],
  ): Promise<readonly string[]> {
    this.prefetchInputs.push(input.userText);
    return ["热记忆：用户偏好自然、简洁的回答。"];
  }

  public async onTurnCommitted(input: CommittedTurn): Promise<Readonly<Record<string, unknown>>> {
    this.committed.push(structuredClone(input));
    for (const resolve of this.waiters.splice(0)) resolve();
    return { lastCommittedText: input.actualBotSpokenText };
  }

  public async waitForCommit(count = 1): Promise<void> {
    while (this.committed.length < count) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }
}

export function decision(
  posture: Step0Decision["posture"],
  overrides: Partial<Step0Decision> = {},
): Step0Decision {
  return {
    intentNature: "CHAT_OR_VENT",
    posture,
    interruptCurrentSpeech: false,
    holdTimeoutMs: 0,
    actionsToSpawn: [],
    actionsToCancel: [],
    missingCapabilities: [],
    ...overrides,
  };
}

export interface HarnessOptions {
  readonly decisions: readonly Step0Decision[];
  readonly workerDelayMs?: number;
  readonly talkerReplies?: readonly (readonly string[] | MockTalkerHandler)[];
  readonly voice?: boolean;
  readonly gateway?: MockChannelGateway;
  /** 打点 E2E 走真实 LlmTalker + Fake transport，其余竞态测试继续使用可控 MockTalker。 */
  readonly useLlmTalker?: boolean;
}

export async function createHarness(options: HarnessOptions) {
  const eventLog = new MemoryEventLog();
  const mindStates = new MemoryStateStore();
  const registry = new DefaultCapabilityRegistry();
  await registry.loadManifestFromYaml(manifestPath);

  const executor = new SleepMockExecutor({
    delayMs: options.workerDelayMs ?? 10,
    tools: [
      {
        name: "search",
        description: "Return a deterministic price",
        inputSchema: { type: "object", properties: { delayMs: { type: "number" } } },
      },
      {
        name: "create",
        description: "Return a deterministic creative artifact",
        inputSchema: { type: "object", properties: { delayMs: { type: "number" } } },
      },
    ],
    receipt: ({ spec }) =>
      spec.capId === "quick_search"
        ? {
            summary: "已确认实时价格 {{slot_price}}。",
            rawPayload: { price: "584.20 CNY", sourceTime: "2026-12-06T16:00:00+08:00" },
          }
        : {
            summary: "插画《雨夜和弦》已经完成。",
            rawPayload: { artifactUrl: "memory://artifacts/rainy-chorus.png" },
          },
  });
  registry.registerExecutor("local_ts", executor);
  const sidecar = new RecordingSidecar();
  registry.registerSidecar(sidecar);
  const workers = new DefaultWorkerPool(registry);

  const llm = new FakeLlmClient({
    structured: [...options.decisions],
    onToolPlan: (request) => {
      const tool = request.tools[0];
      if (tool === undefined) throw new Error("E2E 未暴露预期工具。");
      return {
        toolCalls: [
          {
            id: `call-${request.tools.length}`,
            name: tool.name,
            arguments: { delayMs: options.workerDelayMs ?? 10 },
          },
        ],
      };
    },
    onStreamChat: () => ["确定性", "回答。"],
  });

  const gateway =
    options.gateway ??
    new MockChannelGateway({
      modality: options.voice ? "voice" : "text",
      idlePushThresholdMs: options.voice ? 3000 : 15_000,
    });
  const talker = new MockTalker([
    ...(options.talkerReplies ?? []),
    ...Array.from({ length: 20 }, () => defaultReply),
  ]);
  const selectedTalker = options.useLlmTalker === true ? new LlmTalker({ client: llm }) : talker;
  const errors: unknown[] = [];
  let gate: DefaultSpeechGate;
  const sink: KernelEventSink = {
    onStanceReady: (input) => gate.onStanceFrame(input),
    onMindStateUpdated: (input) => gate.onMindStateUpdated(input),
  };
  const orchestrator = new DefaultSlowOrchestrator(llm, registry, workers);
  const kernel = new DefaultSilentKernel({
    eventLog,
    mindStates,
    step0: new DefaultStep0Router(llm),
    orchestrator,
    registry,
    sink,
    prefetchTimeoutMs: 80,
    onBackgroundError: (error) => errors.push(error),
  });
  gate = new DefaultSpeechGate({
    gateway,
    talker: selectedTalker,
    recentTurns: (sessionId) => eventLog.listRecentTurns(sessionId, 3),
    onBotSpoke: (delivery) => kernel.handleBotSpoke(delivery),
    onError: (error) => errors.push(error),
  });

  return {
    kernel,
    gate,
    eventLog,
    mindStates,
    registry,
    workers,
    executor,
    llm,
    gateway,
    talker,
    sidecar,
    errors,
    dispose: async () => gate.dispose(),
  };
}

async function* defaultReply(request: TalkerRequest): AsyncIterable<string> {
  if (request.mindState.verifiedFacts.some((fact) => fact.includes("价格"))) {
    yield "现在价格是 {{slot_price}}。";
    return;
  }
  if (request.mindState.pendingSparks.length > 0 && request.stance.posture === "DIRECT") {
    yield request.mindState.pendingSparks[0]?.summary ?? "成品完成了。";
    return;
  }
  if (request.stance.posture === "BRIDGE") {
    yield "我先接着聊，结果尚未确认。";
    return;
  }
  yield "好的，我在听。";
}

export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("waitUntil 超时。");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
