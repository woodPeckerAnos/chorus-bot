import { describe, expect, it } from "vitest";
import type { BenchmarkScenario, TurnExpectation } from "../src/schema.js";
import type { ReviewOverride } from "../src/review.js";
import {
  applyReviewOverrides,
  buildReviewSheet,
  messageTextHash,
  parseCsv,
  parseReviewSheet,
  parseReviewedJsonl,
  reviewRowsToOverrides,
  serializeReviewedJsonl,
} from "../src/review.js";

/** 按列名改写复核表里的单元格，避免测试依赖列顺序。 */
function editSheet(
  csv: string,
  edits: Readonly<Record<string, Readonly<Record<string, string>>>>,
): string {
  const rows = parseCsv(csv).map((row) => [...row]);
  const header = rows[0] ?? [];
  const column = new Map(header.map((name, index) => [name, index]));
  for (const [messageId, cells] of Object.entries(edits)) {
    const row = rows.find((candidate) => candidate[column.get("消息ID") ?? -1] === messageId);
    if (row === undefined) throw new Error(`复核表里找不到消息 ${messageId}`);
    for (const [name, value] of Object.entries(cells)) {
      const index = column.get(name);
      if (index === undefined) throw new Error(`复核表里没有列 ${name}`);
      row[index] = value;
    }
  }
  return `${rows
    .map((row) =>
      row
        .map((cell) => (/[",\r\n]/u.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell))
        .join(","),
    )
    .join("\n")}\n`;
}

function scenario(
  expectations: readonly TurnExpectation[],
  provenance: BenchmarkScenario["provenance"] = "qqbot-dsh",
): BenchmarkScenario {
  return {
    schemaVersion: 1,
    scenarioId: "qq-intent-01",
    category: "intent",
    provenance,
    sessionId: "s_1",
    description: "复核测试",
    messages: [
      {
        id: "m1",
        timestamp: "2026-01-01T00:00:00.000Z",
        deltaMs: 0,
        senderId: "u1",
        senderRole: "target",
        kind: "text",
        text: "今天金价咋回事",
        address: "bot_mentioned",
      },
      {
        id: "b1",
        timestamp: "2026-01-01T00:00:01.000Z",
        deltaMs: 1000,
        senderId: "bot",
        senderRole: "bot",
        kind: "text",
        text: '先说已知部分，"引号"，以及逗号',
        address: "group_unaddressed",
      },
      {
        id: "m2",
        timestamp: "2026-01-01T00:00:02.000Z",
        deltaMs: 1000,
        senderId: "u1",
        senderRole: "target",
        kind: "text",
        text: "算了，不用查了",
        address: "bot_mentioned",
      },
      {
        id: "m3",
        timestamp: "2026-01-01T00:00:03.000Z",
        deltaMs: 1000,
        senderId: "u1",
        senderRole: "target",
        kind: "text",
        text: "今天热死了",
        address: "bot_mentioned",
      },
    ],
    expectations,
  };
}

const baseExpectations: readonly TurnExpectation[] = [
  {
    messageId: "m1",
    handling: "HANDLE",
    posture: "BRIDGE",
    tool: "REQUIRED",
    capabilityIds: ["realtime_search"],
    workerProfile: "MEDIUM",
    remember: true,
  },
  {
    messageId: "m2",
    handling: "HANDLE",
    posture: "DIRECT",
    expectedInterrupt: true,
    expectedCancel: true,
    tool: "FORBIDDEN",
    capabilityIds: [],
    workerProfile: "FAST",
    remember: true,
  },
  {
    messageId: "m3",
    handling: "HANDLE",
    posture: "DIRECT",
    tool: "FORBIDDEN",
    capabilityIds: [],
    workerProfile: "FAST",
    remember: true,
  },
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
    expect(rows[1]?.previousBotText).toContain('"引号"');
    expect(rows[1]?.previousBotText).toContain("逗号");
    expect(rows[0]?.current.tool).toBe("REQUIRED");
    expect(rows[0]?.current.capabilityIds).toEqual(["realtime_search"]);
  });

  it("引用正文与用户自己的话分列，引用内容可见", () => {
    const quoted = scenario(baseExpectations);
    const withQuote: BenchmarkScenario = {
      ...quoted,
      messages: quoted.messages.map((message) =>
        message.id === "m2" ? { ...message, text: "[引用] 旧回复里说：别再查了\n那算了" } : message,
      ),
    };
    const row = parseReviewSheet(buildReviewSheet([withQuote]))[1];
    expect(row?.quotedText).toBe("旧回复里说：别再查了");
    expect(row?.userText).toBe("那算了");
  });

  it("CSV 解析支持引号内换行与 BOM", () => {
    const rows = parseCsv('\uFEFFa,"b\nc","d""e"\r\n1,2,3\n');
    expect(rows).toEqual([
      ["a", "b\nc", 'd"e'],
      ["1", "2", "3"],
    ]);
  });

  it("confirm 只标记已复核，change 覆盖填写的字段，未填行不产生覆盖", () => {
    const edited = editSheet(buildReviewSheet([scenario(baseExpectations)]), {
      m1: { 复核结论: "confirm" },
      m2: { 复核结论: "change", 新姿态: "DIRECT", 备注: "改口其实是新话题" },
      m3: { 复核结论: "" },
    });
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
    const holdWithoutTool = applyReviewOverrides(
      [scenario(baseExpectations)],
      [{ scenarioId: "qq-intent-01", messageId: "m3", verdict: "changed", posture: "HOLD" }],
    );
    expect(holdWithoutTool.warnings.join("\n")).toContain("HOLD 但未要求工具");
    expect(() =>
      applyReviewOverrides(
        [scenario(baseExpectations)],
        [{ scenarioId: "qq-intent-01", messageId: "m3", verdict: "changed", tool: "REQUIRED" }],
      ),
    ).toThrow(/必须指定能力/u);
    expect(() =>
      applyReviewOverrides(
        [scenario(baseExpectations)],
        [
          {
            scenarioId: "qq-intent-01",
            messageId: "m3",
            verdict: "changed",
            tool: "REQUIRED",
            capabilityIds: ["weather_api"],
          },
        ],
      ),
    ).toThrow(/未登记的能力/u);
    const stale = applyReviewOverrides(
      [scenario(baseExpectations)],
      [{ scenarioId: "qq-intent-01", messageId: "gone", verdict: "confirmed" }],
    );
    expect(stale.warnings.join("\n")).toContain("找不到该消息");
  });

  it("改工具标签时自动清掉不再需要的能力，并可稳定序列化", () => {
    const applied = applyReviewOverrides(
      [scenario(baseExpectations)],
      [
        {
          scenarioId: "qq-intent-01",
          messageId: "m1",
          verdict: "changed",
          tool: "FORBIDDEN",
          posture: "DIRECT",
          reviewer: "alice",
        },
      ],
    );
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

  it("表格软件写出的 TRUE/FALSE 可以解析，confirm 行的不同新值按 change 处理", () => {
    const csv = editSheet(buildReviewSheet([scenario(baseExpectations)]), {
      m3: { 复核结论: "change", 新写入记忆: "TRUE" },
      m2: { 复核结论: "confirm", 新写入记忆: "FALSE" },
      m1: { 复核结论: "confirm" },
    });
    const converted = reviewRowsToOverrides(parseReviewSheet(csv));
    expect(converted.problems).toEqual([]);
    const byMessage = new Map(converted.overrides.map((item) => [item.messageId, item]));
    expect(byMessage.get("m3")).toMatchObject({ verdict: "changed", remember: true });
    expect(byMessage.get("m2")).toMatchObject({ verdict: "changed", remember: false });
    expect(converted.warnings.filter((item) => item.includes("按 change 处理"))).toHaveLength(1);
    expect(byMessage.get("m1")?.verdict).toBe("confirmed");
  });

  it("正文在复核后变化的记录不会应用，并在复核表里标成需重新确认", () => {
    const previous: ReviewOverride = {
      scenarioId: "qq-intent-01",
      messageId: "m2",
      verdict: "changed",
      posture: "DIRECT",
      textSha256: messageTextHash("复核时看到的旧正文"),
    };
    const overrides = [previous];
    const applied = applyReviewOverrides([scenario(baseExpectations)], overrides);
    expect(applied.staleCount).toBe(1);
    expect(applied.scenarios[0]?.expectations[1]?.posture).toBe("DIRECT");
    expect(applied.scenarios[0]?.expectations[1]?.reviewed).toBeUndefined();
    expect(applied.warnings.join("\n")).toContain("需要重新确认");

    const row = parseReviewSheet(buildReviewSheet([scenario(baseExpectations)], overrides))[1];
    expect(row?.stale).toBe(true);
    expect(row?.previousVerdict).toBe("change");
    expect(row?.previousNewValues).toContain("姿态=DIRECT");
    expect(row?.verdict).toBe("");

    const fresh = applyReviewOverrides(
      [scenario(baseExpectations)],
      [{ ...previous, textSha256: messageTextHash("算了，不用查了") }],
    );
    expect(fresh.staleCount).toBe(0);
    expect(fresh.scenarios[0]?.expectations[1]?.posture).toBe("DIRECT");
  });

  it("keep 沿用上次结论；没有上次结论或同时填了新值时报错", () => {
    const previous: ReviewOverride[] = [
      {
        scenarioId: "qq-intent-01",
        messageId: "m2",
        verdict: "changed",
        posture: "DIRECT",
        textSha256: "old",
      },
      { scenarioId: "qq-intent-01", messageId: "m1", verdict: "confirmed", note: "看过" },
    ];
    const csv = editSheet(buildReviewSheet([scenario(baseExpectations)]), {
      m1: { 复核结论: "keep" },
      m2: { 复核结论: "keep", 备注: "仍然这样改" },
      m3: { 复核结论: "keep" },
    });
    const converted = reviewRowsToOverrides(parseReviewSheet(csv), previous);
    expect(converted.problems).toEqual(["qq-intent-01/m3: keep 行没有可沿用的上次结论"]);
    const byMessage = new Map(converted.overrides.map((item) => [item.messageId, item]));
    expect(byMessage.get("m1")).toEqual({
      scenarioId: "qq-intent-01",
      messageId: "m1",
      verdict: "confirmed",
      note: "看过",
    });
    expect(byMessage.get("m2")).toEqual({
      scenarioId: "qq-intent-01",
      messageId: "m2",
      verdict: "changed",
      posture: "DIRECT",
      note: "仍然这样改",
    });

    const withNewValues = editSheet(buildReviewSheet([scenario(baseExpectations)]), {
      m2: { 复核结论: "keep", 新姿态: "BRIDGE" },
    });
    expect(
      reviewRowsToOverrides(parseReviewSheet(withNewValues), previous).problems.join("\n"),
    ).toContain("keep 行不应填写新值");
  });

  it("复核表回填已有结论，重复导出不会丢失进度", () => {
    const overrides = [
      { scenarioId: "qq-intent-01", messageId: "m1", verdict: "confirmed" as const },
      {
        scenarioId: "qq-intent-01",
        messageId: "m2",
        verdict: "changed" as const,
        posture: "DIRECT" as const,
        note: "新话题",
      },
    ];
    const rows = parseReviewSheet(buildReviewSheet([scenario(baseExpectations)], overrides));
    expect(rows.map((row) => row.verdict)).toEqual(["confirm", "change", ""]);
    expect(rows[1]?.posture).toBe("DIRECT");
    expect(rows[1]?.note).toBe("新话题");
  });
});
