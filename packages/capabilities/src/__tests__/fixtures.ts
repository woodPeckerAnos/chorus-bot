import type { CapabilityManifestItem } from "@chorus-bot/contracts";

export function makeSpec(capId = "cap.test"): CapabilityManifestItem {
  return {
    capId,
    domain: "testing",
    summaryForRouter: `${capId} summary`,
    latencyTier: "FAST",
    defaultPosture: "DIRECT",
    holdFallbackMs: 100,
    transport: {
      type: "local_ts",
      handlerKey: "test-handler",
      allowedTools: ["sleep", "echo"],
    },
    executionPolicy: {
      timeoutMs: 1_000,
      cancellable: true,
      maxRetries: 0,
      stepCheckpoint: false,
    },
    projectionRule: {
      targetSlot: "verified_facts",
      maxSummaryTokens: 20,
      storeArtifact: false,
      passthroughFields: [],
    },
  };
}

export function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}
