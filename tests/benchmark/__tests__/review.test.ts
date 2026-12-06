import { describe, expect, it } from "vitest";
import type { BenchmarkScenario, TurnExpectation } from "../src/schema.js";
import {
  applyReviewOverrides,
  buildReviewSheet,
  parseCsv,
  parseReviewSheet,
  parseReviewedJsonl,
  reviewRowsToOverrides,
  serializeReviewedJsonl,
} from "../src/review.js";

function scenario(expectations: readonly TurnExpectation[], provenance: BenchmarkScenario["provenance"] = "qqbot-dsh"): BenchmarkScenario {
  return {
    schemaVersion: 1,
    scenarioId: "qq-intent-01",
    category: "intent",
    provenance,
    sessionId: "s_1",
    description: "复核测试",
    messages: [
      {
        id: "m1", timestamp: "2026-01-01T00:00:00.000Z", deltaMs: 0,
        senderId: "u1", senderRole: "target", kind: "text", text: "今天金价咋回事", address: "bot_mentioned",
      },
      {
        id: "b1", timestamp: "2026-01-01T00:00:01.000Z", deltaMs: 1000,
        senderId: "bot", senderRole: "bot", kind: "text", text: "先说已知部分，\"引号\"，以及逗号", address: "group_unaddressed",
      },
      {
        id: "m2", timestamp: "2026-01-01T00:00:02.000Z", deltaMs: 1000,
        senderId: "u1", senderRole: "target", kind: "text", text: "算了，不用查了", address: "bot_mentioned",
      },
      {
        id: "m3", timestamp: "2026-01-01T00:00:03.000Z", deltaMs: 1000,
        senderId: "u1", senderRole: "target", kind: "text", text: "今天热死了", address: "bot_mentioned",
      },
    ],
    expectations,
  };
}

const baseExpectations: readonly TurnExpectation[] = [
  { messageId: "m1", handling: "HANDLE", posture: "BRIDGE", tool: "REQUIRED", capabilityIds: ["realtime_search"], workerProfile: "MEDIUM", remember: true },
  { messageId: "m2", handling: "HANDLE", posture: "PREEMPT", tool: "FORBIDDEN", capabilityIds: [], workerProfile: "FAST", remember: true },
  { messageId: "m3", handling: "HANDLE", posture: "DIRECT", tool: "FORBIDDEN", capabilityIds: [], workerProfile: "FAST", remember: true },
];

describe("复核表", () => {
  it("只导出真实场景，按优先级标注，并保留引号/逗号/换行", () => {
    const csv = buildReviewSheet([
      scenario(baseExpectations),
      { ...scenario(baseExpectations, "synthetic"), scenarioId: "synthetic-intent-01" },
    ]);
    const rows = parseReviewSheet(csv);
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.priority)).toEqual(["高", "高", "低"]);
    expect(rows[0]?.previousBotText).toBe("（无）");
    expect(rows[1]?.previousBotText).toContain("\"引号\"");
    expect(rows[1]?.previousBotText).toContain("逗号");
    expect(rows[0]?.current.tool).toBe("REQUIRED");
    expect(rows[0]?.current.capabilityIds).toEqual(["realtime_search"]);
  });

  it("CSV 解析支持引号内换行与 BOM", () => {
    const rows = parseCsv("\uFEFFa,\"b\nc\",\"d\"\"e\"\r\n1,2,3\n");
    expect(rows).toEqual([["a", "b\nc", "d\"e"], ["1", "2", "3"]]);
  });

  it("confirm 只标记已复核，change 覆盖填写的字段，未填行不产生覆盖", () => {
    const csv = buildReviewSheet([scenario(baseExpectations)]);
    const edited = csv
      .replace(/^(qq-intent-01,intent,m1,1,高,[^,]*,BRIDGE,REQUIRED,realtime_search,MEDIUM,,true),/mu, "$1,confirm,,,,,,,,")
      .replace(/^(qq-intent-01,intent,m2,2,高,[^,]*,PREEMPT,FORBIDDEN,,FAST,,true),/mu, "$1,change,DIRECT,,,,,,,改口其实是新话题,")
      .replace(/^(qq-intent-01,intent,m3,3,低,[^,]*,DIRECT,FORBIDDEN,,FAST,,true),/mu, "$1,,,,,,,,,,");
    const converted = reviewRowsToOverrides(parseReviewSheet(edited));
    expect(converted.problems).toEqual([]);
    expect(converted.unreviewedCount).toBe(1);
    expect(converted.overrides).toHaveLength(2);

    const applied = applyReviewOverrides([scenario(baseExpectations)], converted.overrides);
    const [first, second, third] = applied.scenarios[0]?.expectations ?? [];
    expect(first?.reviewed).toBe(true);
    expect(first?.posture).toBe("BRIDGE");
    expect(second?.reviewed).toBe(true);
    expect(second?.posture).toBe("DIRECT");
    expect(second?.note).toBe("human-reviewed: 改口其实是新话题");
    expect(third?.reviewed).toBeUndefined();
  });

  it("工具/姿态/能力一致性：HOLD 无工具告警，REQUIRED 缺能力报错，失效记录告警", () => {
    const holdWithoutTool = applyReviewOverrides([scenario(baseExpectations)], [
      { scenarioId: "qq-intent-01", messageId: "m3", verdict: "changed", posture: "HOLD" },
    ]);
    expect(holdWithoutTool.warnings.join("\n")).toContain("HOLD 但未要求工具");
    expect(() => applyReviewOverrides([scenario(baseExpectations)], [
      { scenarioId: "qq-intent-01", messageId: "m3", verdict: "changed", tool: "REQUIRED" },
    ])).toThrow(/必须指定能力/u);
    expect(() => applyReviewOverrides([scenario(baseExpectations)], [
      { scenarioId: "qq-intent-01", messageId: "m3", verdict: "changed", tool: "REQUIRED", capabilityIds: ["weather_api"] },
    ])).toThrow(/未登记的能力/u);
    const stale = applyReviewOverrides([scenario(baseExpectations)], [
      { scenarioId: "qq-intent-01", messageId: "gone", verdict: "confirmed" },
    ]);
    expect(stale.warnings.join("\n")).toContain("找不到该消息");
  });

  it("改工具标签时自动清掉不再需要的能力，并可稳定序列化", () => {
    const applied = applyReviewOverrides([scenario(baseExpectations)], [
      { scenarioId: "qq-intent-01", messageId: "m1", verdict: "changed", tool: "FORBIDDEN", posture: "DIRECT", reviewer: "alice" },
    ]);
    const first = applied.scenarios[0]?.expectations[0];
    expect(first?.tool).toBe("FORBIDDEN");
    expect(first?.capabilityIds).toBeUndefined();
    expect(first?.reviewer).toBe("alice");

    const jsonl = serializeReviewedJsonl([
      { scenarioId: "b", messageId: "m2", verdict: "confirmed" },
      { scenarioId: "a", messageId: "m1", verdict: "confirmed" },
    ]);
    expect(jsonl.split("\n")[0]).toContain('"scenarioId":"a"');
    expect(parseReviewedJsonl(jsonl).overrides).toHaveLength(2);
    expect(parseReviewedJsonl("not json\n").problems).toHaveLength(1);
  });

  it("复核表回填已有结论，重复导出不会丢失进度", () => {
    const overrides = [
      { scenarioId: "qq-intent-01", messageId: "m1", verdict: "confirmed" as const },
      { scenarioId: "qq-intent-01", messageId: "m2", verdict: "changed" as const, posture: "DIRECT" as const, note: "新话题" },
    ];
    const rows = parseReviewSheet(buildReviewSheet([scenario(baseExpectations)], overrides));
    expect(rows.map((row) => row.verdict)).toEqual(["confirm", "change", ""]);
    expect(rows[1]?.posture).toBe("DIRECT");
    expect(rows[1]?.note).toBe("新话题");
  });
});
