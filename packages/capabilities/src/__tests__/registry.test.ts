import { fileURLToPath } from "node:url";

import type {
  CapabilityExecutor,
  CognitiveSidecar,
  ResultProjector,
} from "@chorus-bot/contracts";
import { describe, expect, it } from "vitest";

import { DefaultResultProjector } from "../default-projector.js";
import { DefaultCapabilityRegistry } from "../registry.js";

const fixture = (name: string): string =>
  fileURLToPath(new URL(`./fixtures/${name}.yaml`, import.meta.url));

describe("DefaultCapabilityRegistry", () => {
  it("validates the complete YAML document and only exposes Tier 1 cards", async () => {
    const registry = new DefaultCapabilityRegistry();
    await registry.loadManifestFromYaml(fixture("valid"));

    expect(registry.hasCapability("weather")).toBe(true);
    expect(registry.hasCapability("missing")).toBe(false);
    expect(registry.getSpec("weather").holdFallbackMs).toBe(1800);
    expect(registry.getSpec("weather").executionPolicy.cancellable).toBe(true);
    expect(registry.getSpec("research").projectionRule.passthroughFields).toEqual([]);

    const cards = registry.listRouterCards();
    expect(cards).toHaveLength(2);
    expect(cards[0]).toEqual({
      capId: "weather",
      domain: "environment",
      summaryForRouter: "Read verified weather",
      latencyTier: "FAST",
      defaultPosture: "DIRECT",
      holdFallbackMs: 1800,
    });
    expect(cards[0]).not.toHaveProperty("transport");
    expect(cards[0]).not.toHaveProperty("executionPolicy");
    expect(cards[0]).not.toHaveProperty("projectionRule");
    expect(Object.isFrozen(cards)).toBe(true);
    expect(Object.isFrozen(cards[0])).toBe(true);
  });

  it("detects duplicate capIds atomically and rejects invalid items", async () => {
    const duplicates = new DefaultCapabilityRegistry();
    await expect(duplicates.loadManifestFromYaml(fixture("duplicate"))).rejects.toThrow(
      "Duplicate capability capId: weather",
    );
    expect(duplicates.listRouterCards()).toEqual([]);

    const invalid = new DefaultCapabilityRegistry();
    await expect(invalid.loadManifestFromYaml(fixture("invalid"))).rejects.toThrow();
    expect(invalid.hasCapability("broken")).toBe(false);

    const existing = new DefaultCapabilityRegistry();
    await existing.loadManifestFromYaml(fixture("valid"));
    await expect(existing.loadManifestFromYaml(fixture("valid"))).rejects.toThrow(
      "Duplicate capability capId: weather",
    );
    expect(existing.listRouterCards()).toHaveLength(2);
  });

  it("deep-copies specs and resolves executors, projectors and sidecars", async () => {
    const registry = new DefaultCapabilityRegistry();
    await registry.loadManifestFromYaml(fixture("valid"));

    const copy = registry.getSpec("weather");
    copy.summaryForRouter = "mutated";
    copy.transport.allowedTools.push("secret");
    expect(registry.getSpec("weather").summaryForRouter).toBe("Read verified weather");
    expect(registry.getSpec("weather").transport.allowedTools).toEqual(["forecast"]);

    const executor: CapabilityExecutor = {
      listToolSchemas: async () => [],
      execute: async () => {
        throw new Error("not used");
      },
    };
    registry.registerExecutor("local_ts", executor);
    expect(registry.getExecutor("weather")).toBe(executor);
    expect(() => registry.getExecutor("research")).toThrow("mcp_sse");

    expect(registry.getProjector("weather")).toBeInstanceOf(DefaultResultProjector);
    const projector: ResultProjector = {
      projectToFacts: () => ({ facts: [], passthroughSlots: {} }),
      projectToSpark: () => null,
    };
    registry.registerProjector("weather", projector);
    expect(registry.getProjector("weather")).toBe(projector);

    const sidecar: CognitiveSidecar = {
      sidecarId: "sidecar.test",
      prefetch: async () => ["prefetched"],
      onTurnCommitted: async () => ({ ok: true }),
    };
    registry.registerSidecar(sidecar);
    expect(registry.listSidecars()).toEqual([sidecar]);
    expect(() => registry.registerSidecar(sidecar)).toThrow("Duplicate cognitive sidecar");
  });
});
