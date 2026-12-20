import type { SparkItem } from "@chorus-bot/contracts";
import { DefaultCapabilityRegistry } from "@chorus-bot/capabilities";
import { MemoryEventLog, MemoryStateStore } from "@chorus-bot/store";
import { describe, expect, it } from "vitest";

import { DefaultSilentKernel } from "../kernel.js";

function createKernel() {
  const eventLog = new MemoryEventLog();
  const mindStates = new MemoryStateStore();
  const registry = new DefaultCapabilityRegistry();
  const kernel = new DefaultSilentKernel({
    eventLog,
    mindStates,
    registry,
    decisionGate: {
      decide: async () => ({
        speech: { kind: "SILENT" },
        work: [],
        rationale: "本测试不调用决策门",
      }),
    },
    orchestrator: {
      spawnAction: async () => {
        throw new Error("本测试不调用慢核");
      },
      cancelActions: async () => undefined,
    },
    sink: {
      onMindStateUpdated: async () => undefined,
    },
  });
  return { kernel, eventLog, mindStates };
}

function spark(overrides: Partial<SparkItem> & { sparkId: string }): SparkItem {
  return {
    capId: "creative_image_gen",
    summary: "插画已经完成",
    urgency: "IDLE_PUSH",
    createdAt: "2026-12-12T08:00:00.000Z",
    ...overrides,
  };
}

async function botSpokeEvents(
  eventLog: MemoryEventLog,
  sessionId: string,
): Promise<
  readonly Extract<Awaited<ReturnType<MemoryEventLog["replay"]>>[number], { type: "BOT_SPOKE" }>[]
> {
  const events = await eventLog.replay(sessionId);
  return events.filter(
    (event): event is Extract<typeof event, { type: "BOT_SPOKE" }> => event.type === "BOT_SPOKE",
  );
}

describe("SilentKernel BOT_SPOKE 固化 artifactUrls", () => {
  it("消费带图 Spark 时落盘去重后的安全 URL，并照常清空 pendingSparks", async () => {
    const { kernel, eventLog, mindStates } = createKernel();
    const sessionId = "artifact-session";
    await mindStates.update(sessionId, (current) => ({
      ...current,
      pendingSparks: [
        spark({ sparkId: "spark-1", artifactUrl: "/api/artifacts/a1" }),
        spark({ sparkId: "spark-2", artifactUrl: "https://cdn.example.test/a2.png" }),
        spark({ sparkId: "spark-3" }),
        spark({ sparkId: "spark-4", artifactUrl: "http://insecure.example.test/a4.png" }),
        spark({ sparkId: "spark-5", artifactUrl: "javascript:alert(1)" }),
        spark({ sparkId: "spark-6", artifactUrl: "/api/artifacts/a1" }),
        spark({ sparkId: "spark-7", artifactUrl: "  " }),
      ],
    }));

    await kernel.handleBotSpoke({
      sessionId,
      turnId: "turn-1",
      actualSpokenText: "插画好了，给你看看。",
      wasInterrupted: false,
      consumedSparkIds: [
        "spark-1",
        "spark-2",
        "spark-3",
        "spark-4",
        "spark-5",
        "spark-6",
        "spark-7",
      ],
    });

    const spoken = await botSpokeEvents(eventLog, sessionId);
    expect(spoken).toHaveLength(1);
    // 按消费顺序去重；非 https / 非同源产物地址与空串一律不落盘。
    expect(spoken[0]?.artifactUrls).toEqual([
      "/api/artifacts/a1",
      "https://cdn.example.test/a2.png",
    ]);
    // 防重复播报语义不变：已消费 Spark 全部从 MindState 移除。
    expect((await mindStates.get(sessionId)).pendingSparks).toEqual([]);
  });

  it("无图 Spark 不产生多余空项，未消费 Spark 原样保留", async () => {
    const { kernel, eventLog, mindStates } = createKernel();
    const sessionId = "plain-session";
    await mindStates.update(sessionId, (current) => ({
      ...current,
      pendingSparks: [
        spark({ sparkId: "spark-1" }),
        spark({ sparkId: "spark-2", artifactUrl: "/api/artifacts/a2" }),
      ],
    }));

    await kernel.handleBotSpoke({
      sessionId,
      turnId: "turn-1",
      actualSpokenText: "好的。",
      wasInterrupted: false,
      consumedSparkIds: ["spark-1"],
    });

    const spoken = await botSpokeEvents(eventLog, sessionId);
    expect(spoken[0]).not.toHaveProperty("artifactUrls");
    const state = await mindStates.get(sessionId);
    expect(state.pendingSparks.map((item) => item.sparkId)).toEqual(["spark-2"]);
  });

  it("历史事件缺省 artifactUrls 时仍可正常重放（向后兼容）", async () => {
    const { kernel, eventLog } = createKernel();
    const sessionId = "legacy-session";

    await eventLog.append({
      type: "BOT_SPOKE",
      eventId: "legacy-1",
      sessionId,
      timestamp: "2026-12-12T08:00:00.000Z",
      turnId: "turn-0",
      actualSpokenText: "旧记录",
      wasInterrupted: false,
      consumedSparkIds: ["spark-legacy"],
    });
    await kernel.handleBotSpoke({
      sessionId,
      turnId: "turn-1",
      actualSpokenText: "新记录",
      wasInterrupted: false,
      consumedSparkIds: [],
    });

    const spoken = await botSpokeEvents(eventLog, sessionId);
    expect(spoken).toHaveLength(2);
    expect(spoken[0]?.artifactUrls).toBeUndefined();
    expect(spoken[1]?.artifactUrls).toBeUndefined();
  });
});
