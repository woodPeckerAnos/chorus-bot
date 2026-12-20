import {
  createTurnLatencyTrace,
  runWithTurnTrace,
  type TurnDecisionInput,
} from "@chorus-bot/contracts";
import { FakeLlmClient } from "@chorus-bot/llm";
import { describe, expect, it, vi } from "vitest";
import {
  DefaultTurnDecisionGate,
  TURN_DECISION_GATE_SYSTEM_PROMPT,
} from "../turn-decision-gate.js";

function input(overrides: Partial<TurnDecisionInput> = {}): TurnDecisionInput {
  return {
    event: { type: "USER_INPUT", text: "你好", atMs: 0 },
    turnContext: { userMessage: "你好", recentHistory: [], spokenInThisTurn: [] },
    mindState: { verifiedFacts: [] },
    meter: {
      elapsedSinceUserMs: 0,
      elapsedSinceLastSpeechMs: null,
      reentryCount: 1,
      maxReentries: 6,
      recallHopCount: 0,
      maxRecallHops: 3,
      ackCount: 0,
      utterCount: 0,
      maxUtterances: 2,
      activeWorkers: [],
      mindVersion: 0,
      lastSpokenMindVersion: 0,
      unspokenFactIds: [],
      triedRecallQueries: [],
      recallExhausted: false,
    },
    constraints: { allowedWorkKinds: [], allowedCapabilities: [] },
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe("DefaultTurnDecisionGate", () => {
  it("System Prompt 在纠错重试间逐字节静态，动态事实只进入 user message", async () => {
    let calls = 0;
    const llm = new FakeLlmClient({
      onStructured: () => {
        calls += 1;
        if (calls === 1) throw new Error("invalid json fixture");
        return { speech: { kind: "SILENT" }, work: [], rationale: "已收敛" };
      },
    });
    const trace = createTurnLatencyTrace("s", "t");
    const request = input({
      mindState: {
        verifiedFacts: [
          {
            factId: "memory:dynamic",
            text: "只应出现在动态 user 快照中的完整正文",
            workerId: "w",
            kind: "memory_recall",
            mindVersion: 1,
          },
        ],
      },
    });
    const decision = await runWithTurnTrace(trace, () =>
      new DefaultTurnDecisionGate(llm).decide(request),
    );
    expect(decision.speech.kind).toBe("SILENT");
    expect(llm.structuredRequests).toHaveLength(2);
    for (const call of llm.structuredRequests) {
      expect(call.systemPrompt).toBe(TURN_DECISION_GATE_SYSTEM_PROMPT);
      expect(call.systemPrompt).not.toContain("只应出现在动态 user 快照中");
      expect(call.messages[0]?.content).toContain("只应出现在动态 user 快照中");
    }
    expect(llm.structuredRequests[1]?.messages).toHaveLength(2);
    expect(trace.decisionAttempts).toBe(0); // 由 TurnCoordinator 记录重入，而非 Gate 自行伪造。
    expect(trace.step0Attempts).toBe(2); // 实际结构化 LLM 请求次数（含纠错）。
    expect(trace.decisionFallbackUsed).toBe(false);
  });

  it("越权 work 最多纠错一次，仍失败则确定性安全降级且不派发任务", async () => {
    const onFallback = vi.fn();
    const llm = new FakeLlmClient({
      onStructured: () => ({
        speech: { kind: "SILENT" },
        work: [{ kind: "MEMORY_RECALL", queries: ["越权查询"] }],
        rationale: "故意越权",
      }),
    });
    const trace = createTurnLatencyTrace("s", "t");
    const decision = await runWithTurnTrace(trace, () =>
      new DefaultTurnDecisionGate(llm, { onFallback }).decide(input()),
    );
    expect(llm.structuredRequests).toHaveLength(2);
    expect(decision.work).toEqual([]);
    expect(decision.speech).toEqual({ kind: "UTTER", mode: "initial", requiredFactIds: [] });
    expect(trace.decisionFallbackUsed).toBe(true);
    expect(trace.decisionFallbackCount).toBe(1);
    expect(onFallback).toHaveBeenCalledTimes(1);
  });
});
