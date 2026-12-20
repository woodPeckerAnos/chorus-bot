import { fileURLToPath } from "node:url";
import type {
  CognitiveSidecar,
  GateDecision,
  TurnDecisionGate,
  TurnDecisionInput,
} from "@chorus-bot/contracts";
import { DefaultCapabilityRegistry, DefaultWorkerPool } from "@chorus-bot/capabilities";
import { SleepMockExecutor } from "@chorus-bot/capabilities/testing";
import {
  DefaultSilentKernel,
  DefaultSlowOrchestrator,
  type KernelEventSink,
  type Step0Decision,
  type TurnCoordinatorLimits,
} from "@chorus-bot/kernel";
import { FakeLlmClient } from "@chorus-bot/llm";
import { DefaultSpeechRunner, LlmTalker, type TalkerRequest } from "@chorus-bot/speech";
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

/** 仅迁移旧 E2E 夹具：旧姿态不再存在，HOLD/BRIDGE 都只映射为“先工作”，不创建超时。 */
class HarnessDecisionGate implements TurnDecisionGate {
  readonly #decisions: Step0Decision[];

  public constructor(decisions: readonly Step0Decision[]) {
    this.#decisions = [...decisions];
  }

  public async decide(input: TurnDecisionInput): Promise<GateDecision> {
    if (input.event.type === "USER_INPUT") {
      const old = this.#decisions.shift();
      const actions = old?.actionsToSpawn ?? [];
      const work: GateDecision["work"] = actions.map((action) => ({
        kind: "SPAWN_WORKER",
        capability: action.capId,
        input: { intent: action.intent },
      }));
      const shouldWait = actions.length > 0 && old?.posture !== "DIRECT";
      return {
        speech: shouldWait
          ? { kind: "SILENT" }
          : { kind: "UTTER", mode: "initial", requiredFactIds: [] },
        work,
        rationale: "legacy fixture mapped to speech/work protocol",
      };
    }
    if (input.event.type === "STALL_PULSE" && input.meter.ackCount === 0) {
      return {
        speech: { kind: "ACK", maxChars: 40, focusHint: "仍在等待已确认结果" },
        work: [],
        rationale: "non-preemptive stall acknowledgement fixture",
      };
    }
    const unspoken = [...input.meter.unspokenFactIds];
    if (unspoken.length > 0 && input.meter.utterCount < input.meter.maxUtterances) {
      return {
        speech: {
          kind: "UTTER",
          mode: input.meter.utterCount === 0 ? "initial" : "delta_update",
          requiredFactIds: unspoken,
        },
        work: [],
        rationale: "speak newly committed fixture facts",
      };
    }
    if (
      input.event.type === "WORKER_FAILED" &&
      input.meter.utterCount === 0 &&
      input.meter.maxUtterances > 0
    ) {
      return {
        speech: { kind: "UTTER", mode: "initial", requiredFactIds: [] },
        work: [],
        rationale: "graceful worker failure response fixture",
      };
    }
    return { speech: { kind: "SILENT" }, work: [], rationale: "fixture converged" };
  }
}

export interface HarnessOptions {
  readonly decisions: readonly Step0Decision[];
  readonly workerDelayMs?: number;
  readonly talkerReplies?: readonly (readonly string[] | MockTalkerHandler)[];
  readonly voice?: boolean;
  readonly gateway?: MockChannelGateway;
  readonly useLlmTalker?: boolean;
  readonly turnLimits?: TurnCoordinatorLimits;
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
  let gate: DefaultSpeechRunner;
  const sink: KernelEventSink = {
    onSpeechDirective: (request) => gate.startDirective(request),
    onSpeechCancel: (sessionId, turnId, reason) => gate.cancelDirective(sessionId, turnId, reason),
    onMindStateUpdated: (input) => gate.onMindStateUpdated(input),
  };
  const orchestrator = new DefaultSlowOrchestrator(llm, registry, workers);
  const kernel = new DefaultSilentKernel({
    eventLog,
    mindStates,
    decisionGate: new HarnessDecisionGate(options.decisions),
    orchestrator,
    registry,
    sink,
    prefetchTimeoutMs: 80,
    ...(options.turnLimits === undefined ? {} : { turnLimits: options.turnLimits }),
    onBackgroundError: (error) => errors.push(error),
  });
  gate = new DefaultSpeechRunner({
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
    dispose: async () => {
      await kernel.dispose();
      await gate.dispose();
      await workers.dispose();
    },
  };
}

async function* defaultReply(request: TalkerRequest): AsyncIterable<string> {
  if (request.speechDirective?.kind === "ACK") {
    yield "我还在等确认信息。";
    return;
  }
  if (request.mindState.verifiedFacts.some((fact) => fact.includes("价格"))) {
    yield "现在价格是 {{slot_price}}。";
    return;
  }
  if (request.mindState.pendingSparks.length > 0 && request.speechDirective?.kind === "UTTER") {
    yield request.mindState.pendingSparks[0]?.summary ?? "成品完成了。";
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
