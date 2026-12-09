import {
  getCurrentTurnTrace,
  type TurnLatencyTrace,
} from "@chorus-bot/contracts";
import { MockChannelGateway } from "@chorus-bot/speech/testing";
import { describe, expect, it } from "vitest";
import { ttftBucket } from "../benchmark/src/metrics.js";
import { createHarness, decision, waitUntil } from "./helpers/harness.js";

describe("TurnLatencyTrace E2E", () => {
  it("前台四段均非负，首块快照不串 Turn，TTFT 分桶边界确定", async () => {
    const snapshots: TurnLatencyTrace[] = [];
    const gateway = new MockChannelGateway({
      beforePush: () => {
        const trace = getCurrentTurnTrace();
        if (trace !== undefined) snapshots.push(structuredClone(trace));
      },
    });
    const harness = await createHarness({
      decisions: [decision("DIRECT")],
      gateway,
      useLlmTalker: true,
    });

    try {
      await harness.kernel.handleUserInput({
        sessionId: "trace-session",
        turnId: "trace-turn",
        userText: "给我一个确定性回答",
        modality: "text",
      });
      await waitUntil(() => snapshots.length > 0);
      const trace = snapshots[0];
      if (trace === undefined) throw new Error("首块缺少 TurnLatencyTrace");
      expect(trace).toMatchObject({
        sessionId: "trace-session",
        turnId: "trace-turn",
        step0Attempts: 1,
        step0FallbackUsed: false,
      });
      expect(trace.tStep0Start).toBeDefined();
      expect(trace.tStep0End).toBeDefined();
      expect(trace.tTalkerDispatch).toBeDefined();
      expect(trace.tLlmFirstRawSse).toBeDefined();
      expect(trace.tLlmFirstContent).toBeDefined();
      expect(trace.tGatewayFirstChunk).toBeDefined();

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
      expect(trace.tLlmFirstRawSse ?? 0).toBeLessThanOrEqual(trace.tLlmFirstContent ?? 0);

      expect(ttftBucket(999).key).toBe("lt_1s");
      expect(ttftBucket(1_000).key).toBe("1s_to_2s");
      expect(ttftBucket(2_000).key).toBe("2s_to_4s");
      expect(ttftBucket(4_000).key).toBe("4s_to_8s");
      expect(ttftBucket(8_000).key).toBe("gte_8s");
    } finally {
      await harness.dispose();
    }
  });
});
