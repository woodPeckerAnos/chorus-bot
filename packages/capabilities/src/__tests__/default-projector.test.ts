import type { WorkerStepUpdate } from "@chorus-bot/contracts";
import { describe, expect, it } from "vitest";

import {
  DefaultResultProjector,
  isAllowedArtifactUrl,
  limitSummary,
  sanitizeProjectedText,
  TRUNCATION_SUFFIX,
  truncateChars,
} from "../default-projector.js";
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

  it("creates pending sparks only from DONE and propagates allowed artifact URLs", () => {
    const spec = makeSpec();
    spec.projectionRule.targetSlot = "pending_sparks";
    spec.projectionRule.storeArtifact = true;
    const now = new Date("2026-01-02T03:04:05.000Z");
    const projector = new DefaultResultProjector(spec, { now: () => now });
    const update = done("New research", { artifactUrl: "/api/artifacts/result-1" });

    expect(projector.projectToFacts(update).facts).toEqual([]);
    expect(projector.projectToSpark(update)).toEqual({
      sparkId: "cap.test:action-1",
      capId: "cap.test",
      summary: "New research",
      urgency: "OPPORTUNISTIC",
      artifactUrl: "/api/artifacts/result-1",
      createdAt: now.toISOString(),
    });
    expect(projector.projectToSpark({ ...update, status: "STEP_CLUE" })).toBeNull();
    expect(projector.projectToFacts({ ...update, status: "FAILED" }).passthroughSlots).toEqual({});
  });

  it("only lets same-origin artifacts and https images into sparks", () => {
    const spec = makeSpec();
    spec.projectionRule.targetSlot = "pending_sparks";
    spec.projectionRule.storeArtifact = true;
    const projector = new DefaultResultProjector(spec);

    for (const rejected of [
      "/artifacts/session/result.png",
      "/api/artifacts/../secret",
      "http://cdn.example.test/a.png",
      "javascript:alert(1)",
      "data:image/png;base64,AAAA",
    ]) {
      expect(projector.projectToSpark(done("done", { artifactUrl: rejected }))).not.toHaveProperty(
        "artifactUrl",
      );
    }
    expect(
      projector.projectToSpark(done("done", { artifactUrl: "https://cdn.example.test/a.png" })),
    ).toHaveProperty("artifactUrl", "https://cdn.example.test/a.png");
    // 显式传入的 artifactUrl（内核从 rawPayload 读出）同样要过白名单。
    expect(projector.projectToSpark(done("done"), "javascript:alert(1)")).not.toHaveProperty(
      "artifactUrl",
    );
    expect(isAllowedArtifactUrl("/api/artifacts/abc-123_XYZ")).toBe(true);
    expect(isAllowedArtifactUrl("/api/artifacts/abc/../x")).toBe(false);
  });

  it("hard-truncates single facts at maxSummaryChars with a fixed suffix", () => {
    const spec = makeSpec();
    spec.projectionRule.maxSummaryTokens = 1_000;
    spec.projectionRule.maxSummaryChars = 10;
    const projector = new DefaultResultProjector(spec);

    expect(projector.projectToFacts(done("0123456789")).facts).toEqual(["0123456789"]);
    expect(projector.projectToFacts(done("0123456789ABCDEF")).facts).toEqual([
      `0123456789${TRUNCATION_SUFFIX}`,
    ]);
    // 码点安全：emoji 不会被切成半个代理对。
    expect(truncateChars("🙂🙂🙂", 2)).toBe(`🙂🙂${TRUNCATION_SUFFIX}`);
  });

  it("strips Base64 residue and HTML blocks before projection", () => {
    const spec = makeSpec();
    spec.projectionRule.maxSummaryTokens = 1_000;
    const projector = new DefaultResultProjector(spec);
    const base64 = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0NTY3ODkw".repeat(8);
    const raw = [
      "<script>alert('x')</script>",
      '<div class="article">正文开始</div>',
      `data:image/png;base64,${base64}`,
      base64,
      "正文结束",
    ].join("\n");

    const [fact] = projector.projectToFacts(done(raw)).facts;
    expect(fact).toContain("正文开始");
    expect(fact).toContain("正文结束");
    expect(fact).not.toContain("base64");
    expect(fact).not.toContain("<div");
    expect(fact).not.toContain("alert");
    expect(fact).not.toContain("QUJDREVG");
    expect(sanitizeProjectedText("  a   b  ")).toBe("a b");
  });
});
