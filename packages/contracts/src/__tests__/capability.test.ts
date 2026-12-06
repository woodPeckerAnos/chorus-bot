import { describe, expect, it } from "vitest";

import {
  CapabilityManifestItemSchema,
  TransportConfigSchema,
} from "../capability.js";

const validManifest = {
  capId: "capability-1",
  domain: "research",
  summaryForRouter: "Searches a trusted source",
  latencyTier: "MEDIUM",
  defaultPosture: "BRIDGE",
  transport: {
    type: "local_ts",
    handlerKey: "research.search",
    allowedTools: ["search"],
  },
  executionPolicy: {
    timeoutMs: 2_000,
  },
  projectionRule: {
    targetSlot: "verified_facts",
  },
};

describe("TransportConfigSchema", () => {
  it("defaults stdio args to an empty list", () => {
    const transport = TransportConfigSchema.parse({
      type: "mcp_stdio",
      command: "node",
      allowedTools: ["search"],
    });

    expect(transport).toEqual({
      type: "mcp_stdio",
      command: "node",
      args: [],
      allowedTools: ["search"],
    });
  });

  it("rejects empty tool allowlists", () => {
    expect(
      TransportConfigSchema.safeParse({
        type: "local_ts",
        handlerKey: "research.search",
        allowedTools: [],
      }).success,
    ).toBe(false);
  });

  it("rejects malformed remote endpoints and unknown transports", () => {
    expect(
      TransportConfigSchema.safeParse({
        type: "mcp_sse",
        endpoint: "not-a-url",
        allowedTools: ["search"],
      }).success,
    ).toBe(false);
    expect(
      TransportConfigSchema.safeParse({
        type: "unknown_transport",
        allowedTools: ["search"],
      }).success,
    ).toBe(false);
  });
});

describe("CapabilityManifestItemSchema", () => {
  it("fills hold, execution, and projection defaults", () => {
    const manifest = CapabilityManifestItemSchema.parse(validManifest);

    expect(manifest).toEqual({
      ...validManifest,
      holdFallbackMs: 1800,
      executionPolicy: {
        timeoutMs: 2_000,
        cancellable: true,
        maxRetries: 0,
        stepCheckpoint: false,
      },
      projectionRule: {
        targetSlot: "verified_facts",
        maxSummaryTokens: 150,
        storeArtifact: false,
        passthroughFields: [],
      },
    });
  });

  it("rejects blank routing identities", () => {
    expect(
      CapabilityManifestItemSchema.safeParse({
        ...validManifest,
        capId: "",
      }).success,
    ).toBe(false);
    expect(
      CapabilityManifestItemSchema.safeParse({
        ...validManifest,
        summaryForRouter: "",
      }).success,
    ).toBe(false);
  });

  it("rejects unsafe execution and projection numbers", () => {
    expect(
      CapabilityManifestItemSchema.safeParse({
        ...validManifest,
        holdFallbackMs: -1,
      }).success,
    ).toBe(false);
    expect(
      CapabilityManifestItemSchema.safeParse({
        ...validManifest,
        executionPolicy: { timeoutMs: 0 },
      }).success,
    ).toBe(false);
    expect(
      CapabilityManifestItemSchema.safeParse({
        ...validManifest,
        executionPolicy: { timeoutMs: 2_000, maxRetries: -1 },
      }).success,
    ).toBe(false);
    expect(
      CapabilityManifestItemSchema.safeParse({
        ...validManifest,
        projectionRule: {
          targetSlot: "verified_facts",
          maxSummaryTokens: 0,
        },
      }).success,
    ).toBe(false);
  });

  it("rejects unknown projection targets", () => {
    expect(
      CapabilityManifestItemSchema.safeParse({
        ...validManifest,
        projectionRule: { targetSlot: "raw_prompt" },
      }).success,
    ).toBe(false);
  });
});
