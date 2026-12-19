import { describe, expect, it } from "vitest";
import type { CapabilityManifestItem, Tier1RouterCard } from "@chorus-bot/contracts";
import { DefaultResultProjector, type CapabilityRegistry } from "@chorus-bot/capabilities";
import { MemoryEventLog, MemoryStateStore } from "@chorus-bot/store";
import { DefaultSilentKernel } from "../kernel.js";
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
  unavailable: readonly Tier1RouterCard[] = [],
): CapabilityRegistry {
  return {
    loadManifestFromYaml: async () => undefined,
    registerExecutor: () => undefined,
    registerProjector: () => undefined,
    registerSidecar: () => undefined,
    listRouterCards: () => [],
    hasCapability: (capId) => capId === spec.capId,
    getSpec: () => structuredClone(spec),
    getExecutor: () => {
      throw new Error("本测试不调用执行器");
    },
    getProjector: () => new DefaultResultProjector(spec),
    listSidecars: () => [],
    ...(unavailable.length === 0 ? {} : { listUnavailableCards: () => unavailable }),
  };
}

function createKernel(registry: CapabilityRegistry, step0?: Step0Router) {
  const eventLog = new MemoryEventLog();
  const mindStates = new MemoryStateStore();
  const kernel = new DefaultSilentKernel({
    eventLog,
    mindStates,
    registry,
    step0: step0 ?? {
      decide: async () => {
        throw new Error("本测试不调用 Step0");
      },
    },
    orchestrator: {
      spawnAction: async () => {
        throw new Error("本测试不调用慢核");
      },
      cancelActions: async () => undefined,
    },
    sink: {
      onStanceReady: async () => undefined,
      onMindStateUpdated: async () => undefined,
    },
  });
  return { kernel, eventLog, mindStates };
}

describe("MindState 有界环形覆盖", () => {
  it("verifiedFacts 默认只保留最近 5 条", async () => {
    const spec = makeSpec();
    const { kernel, mindStates } = createKernel(registryFor(spec));

    for (let index = 1; index <= 8; index += 1) {
      await kernel.handleWorkerUpdate("session-1", {
        actionId: `action-${index}`,
        capId: spec.capId,
        status: "DONE",
        summary: `事实 ${index}`,
      });
    }

    expect((await mindStates.get("session-1")).verifiedFacts).toEqual([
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
    const { kernel, mindStates } = createKernel(registryFor(spec));

    for (let index = 1; index <= 5; index += 1) {
      await kernel.handleWorkerUpdate("session-1", {
        actionId: `action-${index}`,
        capId: spec.capId,
        status: "DONE",
        summary: `成品 ${index}`,
      });
    }

    const state = await mindStates.get("session-1");
    expect(state.pendingSparks.map((spark) => spark.summary)).toEqual(["成品 4", "成品 5"]);
    expect(state.verifiedFacts).toEqual([]);
  });

  it("失败摘要进入 MindState 前按码点硬截断", async () => {
    const spec = makeSpec();
    const { kernel, mindStates } = createKernel(registryFor(spec));

    await kernel.handleWorkerUpdate("session-1", {
      actionId: "action-failed",
      capId: spec.capId,
      status: "FAILED",
      summary: "错".repeat(1_000),
      errorCode: "EXECUTION_ERROR",
    });

    const [fact] = (await mindStates.get("session-1")).verifiedFacts;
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

  it("已登记但降级的能力会传给 Step 0，用于生成 missingCapabilities", async () => {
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

    expect(seen).toEqual([unavailable]);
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

    expect(seen).toEqual([undefined]);
  });
});
