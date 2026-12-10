import type { StanceFrame } from "@chorus-bot/contracts";
import { describe, expect, it } from "vitest";
import {
  InputCoalescer,
  type ChannelInput,
  type LogicalTurnMetadata,
} from "../../apps/bot-cli/src/input-coalescer.js";
import { waitUntil } from "./helpers/harness.js";

function stance(turnId: string): StanceFrame {
  return {
    turnId,
    stateVersion: 0,
    posture: "DIRECT",
    holdTimeoutMs: 0,
    interruptCurrentSpeech: false,
    inflightActions: [],
    missingCapabilities: [],
    forbidClaimingIncapacity: true,
    forbidGuessingFacts: false,
  };
}

function input(turnId: string, userText: string, senderId = "sender-a"): ChannelInput {
  return { sessionId: "session-coalesce", turnId, userText, modality: "text", senderId };
}

describe("InputCoalescer", () => {
  it("同一 sender 的连发只 dispatch 一次，换行拼接且所有分片收到同一 stance", async () => {
    const calls: { input: ChannelInput; metadata: LogicalTurnMetadata }[] = [];
    const coalescer = new InputCoalescer({
      windowMs: 20,
      dispatch: async (dispatchInput, metadata) => {
        calls.push({ input: { ...dispatchInput, senderId: "sender-a" }, metadata });
        await new Promise((resolve) => setTimeout(resolve, 20));
        return stance(dispatchInput.turnId);
      },
    });

    const first = coalescer.push(input("turn-1", "第一片"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = coalescer.push(input("turn-2", "第二片"));
    expect(calls).toHaveLength(0);
    await waitUntil(() => calls.length === 1);
    const [firstStance, secondStance] = await Promise.all([first, second]);

    expect(firstStance).toBe(secondStance);
    expect(calls[0]?.input.userText).toBe("第一片\n第二片");
    expect(calls[0]?.input.turnId).toBe("turn-2");
    expect(calls[0]?.metadata.sourceTurnIds).toEqual(["turn-1", "turn-2"]);
    expect(calls[0]?.metadata.sourceTexts).toEqual(["第一片", "第二片"]);
    expect(calls[0]?.metadata.coalesceWaitMs).toBeGreaterThanOrEqual(15);
    expect(coalescer.pendingTurnCount).toBe(0);
  });

  it("session + sender 隔离，0ms 消融立即 dispatch，退出 flush 不丢尾", async () => {
    const dispatched: string[] = [];
    const coalescer = new InputCoalescer({
      windowMs: 50,
      dispatch: async (dispatchInput) => {
        dispatched.push(dispatchInput.userText);
        return stance(dispatchInput.turnId);
      },
    });
    const first = coalescer.push(input("turn-a", "甲", "sender-a"));
    const second = coalescer.push(input("turn-b", "乙", "sender-b"));
    await coalescer.flushAll();
    await Promise.all([first, second]);
    expect(dispatched).toHaveLength(2);
    expect(dispatched).not.toContain("甲\n乙");

    const immediate = new InputCoalescer({
      windowMs: 0,
      dispatch: async (dispatchInput) => {
        dispatched.push(dispatchInput.userText);
        return stance(dispatchInput.turnId);
      },
    });
    await immediate.push(input("turn-zero", "立即"));
    expect(dispatched.at(-1)).toBe("立即");
    expect(immediate.pendingTurnCount).toBe(0);
  });
});
