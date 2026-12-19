import { describe, expect, it } from "vitest";

import {
  CapabilityManifestItemSchema,
  DEFAULT_HTTP_PROBE_TIMEOUT_MS,
  DEFAULT_STDIO_PROBE_TIMEOUT_MS,
  defaultProbeTimeoutMs,
  resolveProbeTimeoutMs,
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

  it("keeps real-environment knobs optional and validates them when present", () => {
    const bare = CapabilityManifestItemSchema.parse(validManifest);
    expect(bare.enabled).toBeUndefined();
    expect(bare.executionPolicy.probeTimeoutMs).toBeUndefined();
    expect(bare.projectionRule.maxSummaryChars).toBeUndefined();
    expect(bare.projectionRule.maxFactsRetained).toBeUndefined();

    const configured = CapabilityManifestItemSchema.parse({
      ...validManifest,
      enabled: false,
      executionPolicy: { timeoutMs: 12_000, probeTimeoutMs: 4_000 },
      projectionRule: {
        targetSlot: "pending_sparks",
        maxSummaryChars: 120,
        maxFactsRetained: 5,
        storeArtifact: true,
      },
    });
    expect(configured.enabled).toBe(false);
    expect(configured.executionPolicy.probeTimeoutMs).toBe(4_000);
    expect(configured.projectionRule.maxSummaryChars).toBe(120);
    expect(configured.projectionRule.maxFactsRetained).toBe(5);
    expect(configured.projectionRule.storeArtifact).toBe(true);

    for (const invalid of [
      { enabled: "yes" },
      { executionPolicy: { timeoutMs: 1_000, probeTimeoutMs: 0 } },
      { projectionRule: { targetSlot: "verified_facts", maxSummaryChars: 0 } },
      { projectionRule: { targetSlot: "verified_facts", maxFactsRetained: 1.5 } },
    ]) {
      expect(CapabilityManifestItemSchema.safeParse({ ...validManifest, ...invalid }).success).toBe(
        false,
      );
    }
  });
});

describe("resolveProbeTimeoutMs", () => {
  const manifestFor = (transport: Record<string, unknown>, probeTimeoutMs?: number) =>
    CapabilityManifestItemSchema.parse({
      ...validManifest,
      transport,
      executionPolicy: {
        timeoutMs: 2_000,
        ...(probeTimeoutMs === undefined ? {} : { probeTimeoutMs }),
      },
    });

  it("按传输类型分档：远程 HTTP 8000ms，stdio 12000ms", () => {
    expect(DEFAULT_HTTP_PROBE_TIMEOUT_MS).toBe(8_000);
    expect(DEFAULT_STDIO_PROBE_TIMEOUT_MS).toBe(12_000);

    const http = manifestFor({
      type: "mcp_streamable_http",
      endpoint: "https://mcp.example.test/mcp",
      allowedTools: ["search"],
    });
    const sse = manifestFor({
      type: "mcp_sse",
      endpoint: "https://mcp.example.test/sse",
      allowedTools: ["search"],
    });
    const stdio = manifestFor({
      type: "mcp_stdio",
      command: "uvx",
      args: ["mcp-server-fetch"],
      allowedTools: ["fetch"],
    });

    expect(resolveProbeTimeoutMs(http)).toBe(8_000);
    expect(resolveProbeTimeoutMs(sse)).toBe(8_000);
    expect(resolveProbeTimeoutMs(stdio)).toBe(12_000);
    expect(defaultProbeTimeoutMs("mcp_stdio")).toBe(12_000);
    expect(defaultProbeTimeoutMs("local_ts")).toBe(8_000);
  });

  it("manifest 显式配置优先覆盖传输类型默认值", () => {
    const stdio = manifestFor(
      { type: "mcp_stdio", command: "node", allowedTools: ["search"] },
      3_000,
    );
    const http = manifestFor(
      {
        type: "mcp_streamable_http",
        endpoint: "https://mcp.example.test/mcp",
        allowedTools: ["search"],
      },
      1_500,
    );

    expect(resolveProbeTimeoutMs(stdio)).toBe(3_000);
    expect(resolveProbeTimeoutMs(http)).toBe(1_500);
  });
});
