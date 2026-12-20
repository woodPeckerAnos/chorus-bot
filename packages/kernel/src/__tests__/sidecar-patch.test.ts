import { describe, expect, it } from "vitest";
import type { CognitiveSidecar } from "@chorus-bot/contracts";
import { DefaultCapabilityRegistry } from "@chorus-bot/capabilities";
import { MemoryEventLog, MemoryStateStore } from "@chorus-bot/store";
import { DefaultSilentKernel } from "../kernel.js";

describe("SilentKernel 侧车命名空间补丁", () => {
  it("只写自己的 emotionalState 命名空间并移除包装层", async () => {
    const registry = new DefaultCapabilityRegistry();
    const sidecar: CognitiveSidecar = {
      sidecarId: "emotion",
      prefetch: async () => [],
      onTurnCommitted: async () => ({
        emotionalState: { emotion: { mood: "happy", affinity: 0.2 } },
      }),
    };
    registry.registerSidecar(sidecar);
    const eventLog = new MemoryEventLog();
    const mindStates = new MemoryStateStore();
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

    await kernel.handleBotSpoke({
      sessionId: "sidecar-session",
      turnId: "sidecar-turn",
      actualSpokenText: "实际说出的内容",
      wasInterrupted: false,
      consumedSparkIds: [],
    });
    const deadline = Date.now() + 1000;
    let state = await mindStates.get("sidecar-session");
    while (state.emotionalState["emotion"] === undefined && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      state = await mindStates.get("sidecar-session");
    }

    expect(state.emotionalState["emotion"]).toEqual({ mood: "happy", affinity: 0.2 });
    expect(state.emotionalState["emotion"]).not.toHaveProperty("emotionalState");
  });

  it("standalone ACK 保持真实 speechKind，且不触发 Epoch/记忆侧车提交", async () => {
    const registry = new DefaultCapabilityRegistry();
    const committed: string[] = [];
    registry.registerSidecar({
      sidecarId: "emotion",
      prefetch: async () => [],
      onTurnCommitted: async (input) => {
        committed.push(input.actualBotSpokenText);
        return {};
      },
    });
    const eventLog = new MemoryEventLog();
    const mindStates = new MemoryStateStore();
    const kernel = new DefaultSilentKernel({
      eventLog,
      mindStates,
      registry,
      decisionGate: {
        decide: async () => ({ speech: { kind: "SILENT" }, work: [], rationale: "unused" }),
      },
      orchestrator: { spawnAction: async () => undefined, cancelActions: async () => undefined },
      sink: {},
    });
    await kernel.handleBotSpoke({
      sessionId: "sidecar-session",
      turnId: "standalone-ack",
      actualSpokenText: "只是过渡",
      speechKind: "ack",
      wasInterrupted: false,
      consumedSparkIds: [],
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const events = await eventLog.replay("sidecar-session");
    expect(events.find((event) => event.type === "BOT_SPOKE")).toMatchObject({ speechKind: "ack" });
    expect(committed).toEqual([]);
    await kernel.dispose();
  });
});
