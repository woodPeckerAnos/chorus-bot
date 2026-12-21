import type {
  ChannelGateway,
  MindState,
  OutboundSpeechChunk,
  OutboundThoughtChunk,
  SpeechDeliveryResult,
  StanceFrame,
} from "@chorus-bot/contracts";
import { LlmContentSafetyError } from "@chorus-bot/llm";
import { describe, expect, it } from "vitest";
import {
  DefaultSpeechGate,
  type BotSpokeDelivery,
  type SpeechTurnFailure,
  type Talker,
} from "../speech-gate.js";

function sampleMindState(): MindState {
  return {
    sessionId: "s-safety",
    stateVersion: 1,
    updatedAt: "2026-12-21T00:00:00.000Z",
    emotionalState: {},
    recalledMemories: [],
    priorityDirectives: [],
    pragmaticTelemetry: [],
    verifiedFacts: [],
    pendingSparks: [],
    passthroughSlots: { slot_city: "Tokyo" },
  };
}

function sampleStance(turnId: string): StanceFrame {
  return {
    turnId,
    stateVersion: 1,
    posture: "DIRECT",
    holdTimeoutMs: 0,
    interruptCurrentSpeech: false,
    inflightActions: [],
    missingCapabilities: [],
    forbidClaimingIncapacity: true,
    forbidGuessingFacts: true,
  };
}

function createRecordingGateway(): {
  readonly gateway: ChannelGateway;
  readonly thoughts: OutboundThoughtChunk[];
  readonly speeches: OutboundSpeechChunk[];
  readonly abortReasons: string[];
} {
  const thoughts: OutboundThoughtChunk[] = [];
  const speeches: OutboundSpeechChunk[] = [];
  const abortReasons: string[] = [];
  const buffers = new Map<string, { turnId: string; text: string }>();

  const gateway: ChannelGateway = {
    channelId: "test-ch",
    modality: "text",
    idlePushThresholdMs: 15_000,
    async beginUtterance(utteranceId, turnId) {
      buffers.set(utteranceId, { turnId, text: "" });
    },
    async pushChunk(chunk) {
      speeches.push(chunk);
      const entry = buffers.get(chunk.utteranceId);
      if (entry !== undefined) entry.text += chunk.deltaText;
    },
    async pushThoughtChunk(chunk) {
      thoughts.push(chunk);
    },
    async abortUtterance(utteranceId, reason): Promise<SpeechDeliveryResult> {
      abortReasons.push(reason);
      const entry = buffers.get(utteranceId) ?? { turnId: "unknown", text: "" };
      buffers.delete(utteranceId);
      return {
        utteranceId,
        turnId: entry.turnId,
        actualSpokenText: entry.text,
        wasInterrupted: true,
      };
    },
    async finishUtterance(utteranceId): Promise<SpeechDeliveryResult> {
      const entry = buffers.get(utteranceId) ?? { turnId: "unknown", text: "" };
      buffers.delete(utteranceId);
      return {
        utteranceId,
        turnId: entry.turnId,
        actualSpokenText: entry.text,
        wasInterrupted: false,
      };
    },
  };

  return { gateway, thoughts, speeches, abortReasons };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for speech delivery");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("SpeechGate 思维链分轨与内容安全拦截", () => {
  it("OutputGuard 仅作用于 speech_delta，绝不拦截或篡改 thought_delta", async () => {
    const rec = createRecordingGateway();
    const deliveries: BotSpokeDelivery[] = [];
    const talker: Talker = {
      async *streamReply() {
        yield "";
      },
      async *streamReplyEvents() {
        // 刻意在 thought 中包含未定义槽位和禁词短句：必须原样透传给 pushThoughtChunk。
        yield { type: "thought", text: "内部推理：我保证先看看 {{slot_unknown}} 是否存在" };
        yield { type: "speech", text: "目前在 {{slot_city}}。" };
      },
    };

    const gate = new DefaultSpeechGate({
      gateway: rec.gateway,
      talker,
      recentTurns: () => [],
      onBotSpoke: async (delivery) => {
        deliveries.push(delivery);
      },
    });

    await gate.onStanceFrame({
      sessionId: "s-safety",
      userText: "在哪",
      stance: sampleStance("turn-thought"),
      mindState: sampleMindState(),
    });
    await waitFor(() => deliveries.length === 1);
    await gate.dispose();

    expect(rec.thoughts).toHaveLength(1);
    expect(rec.thoughts[0]?.deltaText).toBe("内部推理：我保证先看看 {{slot_unknown}} 是否存在");
    expect(rec.thoughts[0]?.chunkIndex).toBe(0);
    // speech 正常水合 {{slot_city}}，不混入任何 thought 文本。
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.actualSpokenText).toBe("目前在 Tokyo。");
  });

  it("流式中途被安全策略掐断归类为 OUTPUT_BLOCKED 并丢弃半截草稿", async () => {
    const rec = createRecordingGateway();
    const deliveries: BotSpokeDelivery[] = [];
    const failures: SpeechTurnFailure[] = [];

    const talker: Talker = {
      async *streamReply() {
        yield "半截草稿内容";
        throw new LlmContentSafetyError("mid-stream safety block", {
          phase: "output",
          partialText: "半截草稿内容",
        });
      },
    };

    const gate = new DefaultSpeechGate({
      gateway: rec.gateway,
      talker,
      recentTurns: () => [],
      onBotSpoke: async (delivery) => {
        deliveries.push(delivery);
      },
      onTurnFailure: (failure) => {
        failures.push(failure);
      },
      onError: () => undefined,
    });

    await gate.onStanceFrame({
      sessionId: "s-safety",
      userText: "测试中途风控",
      stance: sampleStance("turn-out-block"),
      mindState: sampleMindState(),
    });
    await waitFor(() => deliveries.length === 1 && failures.length === 1);
    await gate.dispose();

    expect(rec.abortReasons).toContain("OUTPUT_BLOCKED");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      code: "OUTPUT_BLOCKED",
      retryable: false,
      partialDiscarded: true,
    });
    // 半截草稿必须被丢弃，不能写入正常 assistant 历史。
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.actualSpokenText).toBe("");
    expect(deliveries[0]?.visibility).toBe("quarantined");
    expect(deliveries[0]?.quarantineReason).toBe("OUTPUT_BLOCKED");
  });
});
