import type { TurnLatencyTrace } from "@chorus-bot/contracts";
import { expect } from "vitest";
import type { BotSpokeDelivery } from "../../speech-gate.js";
import { DefaultSpeechRunner } from "../../speech-runner.js";
import { MockChannelGateway, type MockTalker } from "../../testing.js";
import { FakeScheduler } from "../helpers.js";

export function createGate(
  talker: MockTalker,
  options: {
    gateway?: MockChannelGateway;
    onBotSpoke?: (delivery: BotSpokeDelivery) => Promise<void>;
  } = {},
) {
  const gateway = options.gateway ?? new MockChannelGateway({ idlePushThresholdMs: 100 });
  const scheduler = new FakeScheduler();
  const deliveries: BotSpokeDelivery[] = [];
  const sink =
    options.onBotSpoke ??
    (async (delivery: BotSpokeDelivery): Promise<void> => {
      deliveries.push(delivery);
    });
  const gate = new DefaultSpeechRunner({
    gateway,
    talker,
    scheduler,
    recentTurns: () => [],
    onBotSpoke: sink,
  });
  return { gate, gateway, scheduler, deliveries };
}

export function expectNonNegativeLatencySegments(trace: TurnLatencyTrace): void {
  const segments = [
    (trace.tStep0End ?? 0) - trace.tIngress,
    (trace.tTalkerDispatch ?? 0) - (trace.tStep0End ?? 0) - trace.holdWaitMs,
    (trace.tLlmFirstContent ?? 0) - (trace.tTalkerDispatch ?? 0),
    (trace.tGatewayFirstChunk ?? 0) - (trace.tLlmFirstContent ?? 0),
  ];
  for (const segment of segments) {
    expect(Number.isFinite(segment)).toBe(true);
    expect(segment).toBeGreaterThanOrEqual(0);
  }
}
