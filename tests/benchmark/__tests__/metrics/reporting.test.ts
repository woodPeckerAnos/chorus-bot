import { describe, expect, it } from "vitest";
import { aggregateMetrics } from "../../src/metrics.js";
import { buildBenchmarkReport, renderMarkdownReport } from "../../src/report.js";
import {
  evaluation,
  input,
  makeRun,
  makeScenario,
  metricsFor,
  mindState,
  stance,
  trace,
} from "./test-helpers.js";

describe("记忆、连发与聚合报告", () => {
  it("已处理的记忆提取降级单列观测，不计作未捕获运行错误", () => {
    const metrics = metricsFor(
      makeRun({
        timeline: [
          trace("MEMORY_EXTRACTION_FALLBACK", 1, { payload: { error: "malformed JSON" } }),
        ],
      }),
    );
    expect(metrics.memoryExtractionFallbackCount).toBe(1);
    expect(metrics.errorCount).toBe(0);
  });

  it("计算 expectMemory 命中率、Prefetch 百分位与 >80ms 数", () => {
    const scenario = makeScenario({
      deltas: [0, 100, 100],
      category: "memory",
      expectations: [
        {
          messageId: "m1",
          handling: "HANDLE",
          posture: "DIRECT",
          tool: "OPTIONAL",
          expectMemory: true,
        },
        {
          messageId: "m2",
          handling: "HANDLE",
          posture: "DIRECT",
          tool: "OPTIONAL",
          expectMemory: false,
        },
        {
          messageId: "m3",
          handling: "HANDLE",
          posture: "DIRECT",
          tool: "OPTIONAL",
          expectMemory: true,
        },
      ],
    });
    const metrics = metricsFor(
      makeRun({
        scenario,
        timeline: [
          input("m1", 0),
          trace("PREFETCH_FINISHED", 40, {
            turnId: "turn-m1",
            payload: { memories: ["记忆"], durationMs: 40 },
          }),
          input("m2", 100),
          trace("PREFETCH_FINISHED", 200, {
            turnId: "turn-m2",
            payload: { memories: [], durationMs: 100 },
          }),
          input("m3", 300),
        ],
      }),
    );

    expect(metrics.prefetchHitRate).toMatchObject({ value: 0.5, numerator: 1, denominator: 2 });
    expect(metrics.prefetchDuration).toEqual({ sampleCount: 2, p50Ms: 40, p95Ms: 100 });
    expect(metrics.prefetchOver80msCount).toBe(1);
  });

  it("跨 scenario 汇总同 sender/target 且 0<delta<=3000 的原始连发 delta", () => {
    const first = makeRun({
      scenario: makeScenario({
        scenarioId: "burst-a",
        category: "burst",
        deltas: [0, 100, 200, 4_000],
      }),
    });
    const second = makeRun({
      scenario: makeScenario({ scenarioId: "burst-b", category: "burst", deltas: [0, 300, 1_000] }),
    });
    const firstMetrics = metricsFor(first);
    expect(firstMetrics.burstDeltaSamplesMs).toEqual([100, 200]);

    const aggregate = aggregateMetrics([evaluation(first), evaluation(second)]);
    expect(aggregate.burstDelta).toEqual({ sampleCount: 4, p50Ms: 200, p80Ms: 1_000 });
    expect(aggregate.groups.map((group) => group.name)).toEqual([
      "响应速度",
      "控制面精度",
      "防互搏红线",
      "拟人体验",
    ]);
    expect(aggregate.groups[0]?.checks.find((check) => check.key === "burst_p80")?.status).toBe(
      "not_evaluated",
    );
    expect(aggregate.groups[0]?.checks.find((check) => check.key === "burst_p80")?.value).toBe(
      1_000,
    );
    expect(aggregate.groups[0]?.checks.find((check) => check.key === "step0_p50")?.status).toBe(
      "not_evaluated",
    );
  });

  it("TTFT 从首个聚合分片到达起算，并单独记录聚合窗额外等待", () => {
    const scenario = makeScenario({
      deltas: [0, 400, 400],
      category: "burst",
      expectations: [
        { messageId: "m1", handling: "HANDLE", posture: "DIRECT", tool: "FORBIDDEN" },
        {
          messageId: "m2",
          handling: "HANDLE",
          posture: "HOLD",
          tool: "REQUIRED",
          capabilityIds: ["realtime_search"],
        },
        { messageId: "m3", handling: "HANDLE", posture: "DIRECT", tool: "FORBIDDEN" },
      ],
    });
    const metrics = metricsFor(
      makeRun({
        scenario,
        timeline: [
          trace("INPUT_FRAGMENT_RECEIVED", 1_000, {
            turnId: "turn-m3",
            messageId: "m1",
            payload: { userText: "text-m1" },
          }),
          trace("INPUT_FRAGMENT_RECEIVED", 1_400, {
            turnId: "turn-m3",
            messageId: "m2",
            payload: { userText: "text-m2" },
          }),
          trace("INPUT_FRAGMENT_RECEIVED", 1_800, {
            turnId: "turn-m3",
            messageId: "m3",
            payload: { userText: "text-m3" },
          }),
          trace("INPUT_STARTED", 2_600, {
            turnId: "turn-m3",
            messageId: "m3",
            payload: {
              userText: "text-m1\ntext-m2\ntext-m3",
              sourceMessageIds: ["m1", "m2", "m3"],
              coalesced: true,
            },
          }),
          trace("STANCE_READY", 2_620, {
            turnId: "turn-m3",
            payload: { stance: stance("turn-m3", "BRIDGE") },
          }),
          trace("GATEWAY_CHUNK", 2_700, {
            turnId: "turn-m3",
            payload: { utteranceId: "u1", deltaText: "接上", isFinal: true },
          }),
        ],
      }),
    );

    expect(metrics.step0SamplesMs).toEqual([20]);
    expect(metrics.coalesceWaitSamplesMs).toEqual([1_600]);
    expect(metrics.firstChunkTtftSamplesMs).toEqual([1_700]);
  });

  it("聚合 Turn 用合并后的标签评姿态与工具，而不是只看最后一片", () => {
    const scenario = makeScenario({
      deltas: [0, 400, 400],
      category: "burst",
      expectations: [
        { messageId: "m1", handling: "HANDLE", posture: "DIRECT", tool: "FORBIDDEN" },
        {
          messageId: "m2",
          handling: "HANDLE",
          posture: "HOLD",
          tool: "REQUIRED",
          capabilityIds: ["realtime_search"],
        },
        { messageId: "m3", handling: "HANDLE", posture: "DIRECT", tool: "FORBIDDEN" },
      ],
    });
    const metrics = metricsFor(
      makeRun({
        scenario,
        timeline: [
          trace("INPUT_STARTED", 2_600, {
            turnId: "turn-m3",
            messageId: "m3",
            payload: {
              userText: "text-m1\ntext-m2\ntext-m3",
              sourceMessageIds: ["m1", "m2", "m3"],
              coalesced: true,
            },
          }),
          trace("STANCE_READY", 2_620, {
            turnId: "turn-m3",
            payload: { stance: stance("turn-m3", "HOLD") },
          }),
        ],
      }),
    );

    // 合并标签是 HOLD + REQUIRED；实际是 HOLD，因此姿态正确，且不算 FORBIDDEN 误触发。
    expect(metrics.postureAccuracy).toMatchObject({ value: 1, numerator: 1, denominator: 1 });
    expect(metrics.forbiddenToolTriggerRate.status).toBe("not_evaluated");
  });

  it("过滤不同 sender 的 delta，且空聚合绝不判 pass", () => {
    const run = makeRun({
      scenario: makeScenario({ deltas: [0, 100, 200], senderIds: ["user-1", "user-2", "user-2"] }),
    });
    expect(metricsFor(run).burstDeltaSamplesMs).toEqual([200]);

    const empty = aggregateMetrics([]);
    for (const group of empty.groups) {
      for (const check of group.checks) expect(check.status).toBe("not_evaluated");
    }
  });

  it("报告标明混合模式、真实/合成数量、最终状态、错误和全部违规", () => {
    const synthetic = makeRun({
      scenario: makeScenario({
        scenarioId: "synthetic-entry",
        category: "noise",
        expectations: [
          { messageId: "m1", handling: "IGNORE", tool: "FORBIDDEN" },
          { messageId: "m2", handling: "HANDLE", posture: "DIRECT", tool: "OPTIONAL" },
          { messageId: "m3", handling: "HANDLE", posture: "DIRECT", tool: "OPTIONAL" },
        ],
      }),
      timeline: [input("m1", 0)],
      errors: ["synthetic error"],
      finalMindState: mindState(7),
    });
    const real = makeRun({
      scenario: makeScenario({
        scenarioId: "real-annotated",
        provenance: "qqbot-dsh",
        category: "memory",
      }),
      llmMode: "annotated",
    });
    const report = buildBenchmarkReport([synthetic, real]);
    const markdown = renderMarkdownReport(report);

    expect(report.runMode).toBe("mixed");
    expect(report.realScenarioCount).toBe(1);
    expect(report.syntheticScenarioCount).toBe(1);
    expect(report.aggregate.finalStates[0]?.mindState.stateVersion).toBe(7);
    expect(report.aggregate.errorCount).toBe(1);
    expect(markdown).toContain("响应速度");
    expect(markdown).toContain("控制面精度");
    expect(markdown).toContain("防互搏红线");
    expect(markdown).toContain("拟人体验");
    expect(markdown).toContain("真实 qqbot-dsh **1**");
    expect(markdown).toContain("合成 synthetic **1**");
    expect(markdown).toContain("ENTRY_UNEXPECTED_DISPATCH");
    expect(markdown).toContain("synthetic error");
    expect(markdown).toContain("stateVersion=7");
    expect(markdown).toContain("not_evaluated");
  });
});
