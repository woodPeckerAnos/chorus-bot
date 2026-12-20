import { describe, expect, it, vi } from "vitest";
import type {
  CapabilityManifestItem,
  Tier1RouterCard,
  WorkerStepUpdate,
} from "@chorus-bot/contracts";
import { DefaultResultProjector, type CapabilityRegistry } from "@chorus-bot/capabilities";
import { MemoryEventLog, MemoryStateStore } from "@chorus-bot/store";
import { DefaultSilentKernel } from "../kernel.js";
import { LegacyStep0DecisionGate } from "../legacy-step0-gate.js";
import type { Step0Decision, Step0Router } from "../silent-kernel.js";

function makeSpec(overrides: Partial<CapabilityManifestItem> = {}): CapabilityManifestItem {
  return {
    capId: "cap.bounded",
    domain: "testing",
    summaryForRouter: "bounded capability",
    latencyTier: "MEDIUM",
    defaultPosture: "BRIDGE",
    holdFallbackMs: 0,
    transport: { type: "local_ts", handlerKey: "bounded", allowedTools: ["run"] },
    executionPolicy: { timeoutMs: 1_000, cancellable: true, maxRetries: 0, stepCheckpoint: false },
    projectionRule: {
      targetSlot: "verified_facts",
      maxSummaryTokens: 150,
      storeArtifact: false,
      passthroughFields: [],
    },
    ...overrides,
  };
}

function registryFor(
  spec: CapabilityManifestItem,
  unavailable?: readonly Tier1RouterCard[],
): CapabilityRegistry {
  return {
    loadManifestFromYaml: async () => undefined,
    registerExecutor: () => undefined,
    registerProjector: () => undefined,
    registerSidecar: () => undefined,
    listRouterCards: () => [
      {
        capId: spec.capId,
        domain: spec.domain,
        summaryForRouter: spec.summaryForRouter,
        latencyTier: spec.latencyTier,
        defaultPosture: spec.defaultPosture,
        holdFallbackMs: spec.holdFallbackMs,
      },
    ],
    hasCapability: (capId) => capId === spec.capId,
    getSpec: () => structuredClone(spec),
    getExecutor: () => {
      throw new Error("本测试不调用执行器");
    },
    getProjector: () => new DefaultResultProjector(spec),
    listSidecars: () => [],
    ...(unavailable === undefined ? {} : { listUnavailableCards: () => unavailable }),
  };
}

function createKernel(registry: CapabilityRegistry, step0?: Step0Router) {
  const eventLog = new MemoryEventLog();
  const mindStates = new MemoryStateStore();
  const workerCallbacks = new Map<string, (update: WorkerStepUpdate) => Promise<void>>();
  const defaultRouter: Step0Router = {
    decide: async () => ({
      intentNature: "EXPLICIT_TOOL_REQUEST",
      posture: "BRIDGE",
      interruptCurrentSpeech: false,
      holdTimeoutMs: 0,
      actionsToSpawn: [
        {
          actionId: "legacy-fixture-id",
          capId: "cap.bounded",
          intent: "bounded fixture",
          triggerEvidence: "bounded fixture",
        },
      ],
      actionsToCancel: [],
      missingCapabilities: [],
    }),
  };
  let kernel: DefaultSilentKernel;
  kernel = new DefaultSilentKernel({
    eventLog,
    mindStates,
    registry,
    decisionGate: new LegacyStep0DecisionGate(step0 ?? defaultRouter, registry),
    orchestrator: {
      spawnAction: async (params) => {
        workerCallbacks.set(params.action.actionId, params.onWorkerUpdate);
      },
      cancelActions: async () => undefined,
    },
    sink: {
      onSpeechDirective: (request) => {
        queueMicrotask(() =>
          kernel.handleBotSpoke({
            sessionId: request.sessionId,
            turnId: request.turnId,
            actualSpokenText: "fixture",
            wasInterrupted: false,
            consumedSparkIds: [],
            speechKind: request.directive.kind === "ACK" ? "ack" : "utter",
            mindVersion: request.mindVersion,
            speechId: request.speechId,
          }),
        );
      },
    },
  });
  return { kernel, eventLog, mindStates, workerCallbacks };
}

async function dispatchAndSettle(
  harness: ReturnType<typeof createKernel>,
  turnId: string,
  update: Omit<WorkerStepUpdate, "actionId">,
): Promise<void> {
  await harness.kernel.handleUserInput({
    sessionId: "session-1",
    turnId,
    userText: "bounded fixture",
    modality: "text",
  });
  await vi.waitFor(() => expect(harness.workerCallbacks.has(`${turnId}:worker:1`)).toBe(true));
  const actionId = `${turnId}:worker:1`;
  await harness.workerCallbacks.get(actionId)!({ ...update, actionId });
  await vi.waitFor(async () => {
    const events = await harness.eventLog.replay("session-1");
    expect(events.some((event) => event.type === "TURN_SETTLED" && event.turnId === turnId)).toBe(
      true,
    );
  });
}

describe("MindState 有界环形覆盖", () => {
  it("verifiedFacts 默认只保留最近 5 条", async () => {
    const spec = makeSpec();
    const harness = createKernel(registryFor(spec));
    for (let index = 1; index <= 8; index += 1) {
      await dispatchAndSettle(harness, `turn-${index}`, {
        capId: spec.capId,
        status: "DONE",
        summary: `事实 ${index}`,
      });
    }
    expect((await harness.mindStates.get("session-1")).verifiedFacts).toEqual([
      "事实 4",
      "事实 5",
      "事实 6",
      "事实 7",
      "事实 8",
    ]);
  });

  it("maxFactsRetained 可按能力收紧，pendingSparks 同样有界", async () => {
    const spec = makeSpec({
      projectionRule: {
        targetSlot: "pending_sparks",
        maxSummaryTokens: 150,
        maxFactsRetained: 2,
        storeArtifact: false,
        passthroughFields: [],
      },
    });
    const harness = createKernel(registryFor(spec));
    for (let index = 1; index <= 5; index += 1) {
      await dispatchAndSettle(harness, `turn-${index}`, {
        capId: spec.capId,
        status: "DONE",
        summary: `成品 ${index}`,
      });
    }
    const state = await harness.mindStates.get("session-1");
    expect(state.pendingSparks.map((spark) => spark.summary)).toEqual(["成品 4", "成品 5"]);
    expect(state.verifiedFacts).toEqual([]);
  });

  it("失败摘要进入 MindState 前按码点硬截断", async () => {
    const spec = makeSpec();
    const harness = createKernel(registryFor(spec));
    await dispatchAndSettle(harness, "turn-failed", {
      capId: spec.capId,
      status: "FAILED",
      summary: "错".repeat(1_000),
      errorCode: "EXECUTION_ERROR",
    });
    const [fact] = (await harness.mindStates.get("session-1")).verifiedFacts;
    expect(fact).toBeDefined();
    expect(Array.from(fact ?? "").length).toBeLessThanOrEqual(330);
    expect(fact).toContain("已截断");
  });
});

describe("Step 0 不可用能力清单", () => {
  const unavailable: readonly Tier1RouterCard[] = [
    {
      capId: "creative_image_gen",
      domain: "图像创作",
      summaryForRouter: "绘制插画",
      latencyTier: "LONG",
      defaultPosture: "BRIDGE",
      holdFallbackMs: 0,
    },
  ];
  const directDecision: Step0Decision = {
    intentNature: "CHAT_OR_VENT",
    posture: "DIRECT",
    interruptCurrentSpeech: false,
    holdTimeoutMs: 0,
    actionsToSpawn: [],
    actionsToCancel: [],
    missingCapabilities: [],
  };

  it("已登记但降级的能力会传给 legacy Step 0 夹具", async () => {
    const seen: Array<readonly Tier1RouterCard[] | undefined> = [];
    const step0: Step0Router = {
      decide: async (params) => {
        seen.push(params.unavailableCapabilities);
        return directDecision;
      },
    };
    const { kernel } = createKernel(registryFor(makeSpec(), unavailable), step0);
    await kernel.handleUserInput({
      sessionId: "session-1",
      turnId: "turn-1",
      userText: "帮我画一张图",
      modality: "text",
    });
    await vi.waitFor(() => expect(seen).toEqual([unavailable]));
    await kernel.dispose();
  });

  it("注册表未实现清单时保持向后兼容", async () => {
    const seen: Array<readonly Tier1RouterCard[] | undefined> = [];
    const step0: Step0Router = {
      decide: async (params) => {
        seen.push(params.unavailableCapabilities);
        return directDecision;
      },
    };
    const { kernel } = createKernel(registryFor(makeSpec()), step0);
    await kernel.handleUserInput({
      sessionId: "session-1",
      turnId: "turn-1",
      userText: "随便聊聊",
      modality: "text",
    });
    await vi.waitFor(() => expect(seen).toEqual([undefined]));
    await kernel.dispose();
  });
});
