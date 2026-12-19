import { describe, expect, it } from "vitest";
import type { BenchmarkScenario } from "../src/schema.js";
import { validateScenario } from "../src/schema.js";
import { buildReplayItems, replayDelay, shouldDispatchToKernel } from "../src/timeline.js";

const scenario: BenchmarkScenario = {
  schemaVersion: 1,
  scenarioId: "burst-test",
  category: "burst",
  provenance: "synthetic",
  sessionId: "session-test",
  description: "三条连发合并，噪音切断分组",
  messages: [
    message("m1", 0, "卧槽"),
    message("m2", 500, "今天金价咋回事"),
    message("m3", 900, "突然拉这么高", "text", 400),
    message("m4", 2000, "[图片]", "image", 1100),
    message("m5", 2600, "然后呢", "text", 600),
  ],
  expectations: [
    { messageId: "m1", handling: "HANDLE", posture: "DIRECT", tool: "FORBIDDEN" },
    {
      messageId: "m2",
      handling: "HANDLE",
      posture: "HOLD",
      tool: "REQUIRED",
      capabilityIds: ["realtime_search"],
    },
    {
      messageId: "m3",
      handling: "HANDLE",
      posture: "HOLD",
      tool: "REQUIRED",
      capabilityIds: ["realtime_search"],
    },
    { messageId: "m4", handling: "IGNORE", tool: "FORBIDDEN" },
    { messageId: "m5", handling: "HANDLE", posture: "DIRECT", tool: "FORBIDDEN" },
  ],
};

describe("Benchmark 时间轴", () => {
  it("保留真实 delta，只压缩超过 30 秒的冷场", () => {
    expect(replayDelay(0)).toBe(0);
    expect(replayDelay(1800)).toBe(1800);
    expect(replayDelay(30_000)).toBe(30_000);
    expect(replayDelay(30_001)).toBe(20_000);
    expect(replayDelay(86_400_000)).toBe(20_000);
    expect(replayDelay(2000, 1000, 50)).toBe(50);
  });

  it("默认逐条回放，开启窗口后只聚合相邻同发送者 HANDLE", () => {
    expect(buildReplayItems(scenario, 0)).toHaveLength(5);
    const items = buildReplayItems(scenario, 800);
    const handles = items.filter((item) => item.kind === "HANDLE");
    expect(handles.map((item) => item.messages.map((message) => message.id))).toEqual([
      ["m1", "m2", "m3"],
      ["m5"],
    ]);
    expect(items.find((item) => item.kind === "IGNORE")?.messages[0]?.id).toBe("m4");
  });

  it("入口协议独立清洗，不读取黄金答案", () => {
    const image = scenario.messages.find((item) => item.id === "m4");
    const text = scenario.messages.find((item) => item.id === "m1");
    expect(image === undefined ? true : shouldDispatchToKernel(image)).toBe(false);
    expect(text === undefined ? true : shouldDispatchToKernel(text)).toBe(true);
    expect(
      text === undefined ? true : shouldDispatchToKernel({ ...text, address: "group_unaddressed" }),
    ).toBe(false);
    expect(text === undefined ? true : shouldDispatchToKernel({ ...text, kind: "mixed" })).toBe(
      true,
    );
    expect(
      text === undefined
        ? true
        : shouldDispatchToKernel({ ...text, kind: "reply", text: "[引用]" }),
    ).toBe(false);
    expect(
      text === undefined
        ? true
        : shouldDispatchToKernel({ ...text, kind: "reply", text: "[引用]\n你怎么看" }),
    ).toBe(true);
    // 只有引用、没有新文本：被引用的正文不是用户自己的话，不派发。
    expect(
      text === undefined
        ? true
        : shouldDispatchToKernel({ ...text, kind: "reply", text: "[引用] 别人问：今天天气怎么样" }),
    ).toBe(false);
    expect(
      text === undefined
        ? true
        : shouldDispatchToKernel({
            ...text,
            kind: "mixed",
            text: "[引用] [图片]\n这张图里的字是什么",
          }),
    ).toBe(true);
  });

  it("schema 拒绝错误 delta 与缺失标签", () => {
    expect(() => validateScenario(scenario)).not.toThrow();
    expect(() =>
      validateScenario({
        ...scenario,
        messages: scenario.messages.map((item) =>
          item.id === "m2" ? { ...item, deltaMs: 1 } : item,
        ),
      }),
    ).toThrow(/deltaMs/u);
    expect(() =>
      validateScenario({ ...scenario, expectations: scenario.expectations.slice(1) }),
    ).toThrow(/缺少标签/u);
  });
});

function message(
  id: string,
  offsetMs: number,
  text: string,
  kind: "text" | "image" = "text",
  deltaMs = offsetMs,
) {
  const timestamp = new Date(Date.parse("2026-01-01T00:00:00.000Z") + offsetMs).toISOString();
  return {
    id,
    timestamp,
    deltaMs,
    senderId: "user-1",
    senderRole: "target" as const,
    kind,
    text,
    address: "private" as const,
  };
}
