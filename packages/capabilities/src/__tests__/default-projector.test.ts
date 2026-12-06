import type { WorkerStepUpdate } from "@chorus-bot/contracts";
import { describe, expect, it } from "vitest";

import { DefaultResultProjector, limitSummary } from "../default-projector.js";
import { makeSpec } from "./fixtures.js";

function done(summary: string, rawPayload?: Record<string, unknown>): WorkerStepUpdate {
  return {
    actionId: "action-1",
    capId: "cap.test",
    status: "DONE",
    summary,
    ...(rawPayload ? { rawPayload } : {}),
  };
}

describe("DefaultResultProjector", () => {
  it("routes verified facts and maps nested passthrough fields stably", () => {
    const spec = makeSpec();
    spec.projectionRule.passthroughFields = [
      "weather.regions[0].name",
      "weather.regions[0]",
      "missing",
    ];
    const projector = new DefaultResultProjector(spec);
    const update = done("  Shanghai weather  ", {
      weather: { regions: [{ temp: 20, name: "上海" }] },
    });

    expect(projector.projectToFacts(update)).toEqual({
      facts: ["Shanghai weather"],
      passthroughSlots: {
        "weather.regions[0].name": "上海",
        "weather.regions[0]": '{"name":"上海","temp":20}',
      },
    });
    expect(update.summary).toBe("  Shanghai weather  ");
    expect(projector.projectToSpark(update)).toBeNull();
  });

  it("limits summaries by a Unicode-safe token budget", () => {
    expect(limitSummary("abcdefgh🙂", 2)).toBe("abcdefgh");
    expect(limitSummary("天气不错", 2)).toBe("天气");

    const spec = makeSpec();
    spec.projectionRule.maxSummaryTokens = 2;
    const projector = new DefaultResultProjector(spec);
    expect(projector.projectToFacts(done("abcdefghi")).facts).toEqual(["abcdefgh"]);
  });

  it("creates pending sparks only from DONE and propagates artifact URLs", () => {
    const spec = makeSpec();
    spec.projectionRule.targetSlot = "pending_sparks";
    spec.projectionRule.storeArtifact = true;
    const now = new Date("2026-01-02T03:04:05.000Z");
    const projector = new DefaultResultProjector(spec, { now: () => now });
    const update = done("New research", { artifactUrl: "/artifacts/result.txt" });

    expect(projector.projectToFacts(update).facts).toEqual([]);
    expect(projector.projectToSpark(update)).toEqual({
      sparkId: "cap.test:action-1",
      capId: "cap.test",
      summary: "New research",
      urgency: "OPPORTUNISTIC",
      artifactUrl: "/artifacts/result.txt",
      createdAt: now.toISOString(),
    });
    expect(projector.projectToSpark({ ...update, status: "STEP_CLUE" })).toBeNull();
    expect(projector.projectToFacts({ ...update, status: "FAILED" }).passthroughSlots).toEqual({});
  });
});
