import { describe, expect, it } from "vitest";
import { MockChannelGateway } from "@chorus-bot/speech/testing";
import { createHarness, decision, waitUntil } from "./helpers/harness.js";

describe("语音截断事后对账", () => {
  it("第 15 字 barge-in 后，EventLog 与记忆侧车只收到实际播出的截断文本", async () => {
    const gateway = new MockChannelGateway({
      modality: "voice",
      idlePushThresholdMs: 3000,
      // pushChunk 表示已交给 TTS，actualText 模拟真正出声仍有缓冲；打断时
      // 只有前 15 字已经播放，因此记忆绝不能按 TTS 队列或 Talker 草稿对账。
      actualText: (_utteranceId, pushedText, interrupted) =>
        interrupted ? pushedText.slice(0, 15) : pushedText,
    });
    const fullDraft =
      "这是一个用于验证语音打断后只对账真实播出内容的长句子。第二句包含未播出的私有草稿，不应进入记忆。第三句继续。";
    const harness = await createHarness({
      gateway,
      decisions: [decision("DIRECT")],
      talkerReplies: [
        async function* (request) {
          const [first = "", second = "", third = ""] = fullDraft.split("。");
          yield `${first}。`;
          await new Promise((resolve) => setTimeout(resolve, 20));
          yield `${second}。`;
          await new Promise<void>((resolve) => {
            if (request.signal.aborted) resolve();
            else request.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          yield `${third}。`;
        },
      ],
    });
    try {
      await harness.kernel.handleUserInput({
        sessionId: "voice-session",
        turnId: "voice-turn-1",
        userText: "给我讲一句长长的话。",
        modality: "voice",
      });
      await waitUntil(() => {
        const pushed = gateway.chunks.map((chunk) => chunk.deltaText).join("");
        return pushed.length >= 15;
      });
      await harness.gate.onUserBargeIn("voice-session");
      await harness.sidecar.waitForCommit(1);

      const pushed = gateway.chunks.map((chunk) => chunk.deltaText).join("");
      const expected = pushed.slice(0, 15);
      expect(expected).toHaveLength(15);
      expect(harness.sidecar.committed[0]).toEqual({
        sessionId: "voice-session",
        userText: "给我讲一句长长的话。",
        actualBotSpokenText: expected,
      });
      expect(harness.sidecar.committed[0]?.actualBotSpokenText).not.toContain("私有草稿");

      const events = await harness.eventLog.replay("voice-session");
      const botSpoke = events.find((event) => event.type === "BOT_SPOKE");
      expect(botSpoke).toMatchObject({
        type: "BOT_SPOKE",
        actualSpokenText: expected,
        wasInterrupted: true,
      });
      expect(
        events.some((event) => event.type === "BOT_SPOKE" && event.actualSpokenText === fullDraft),
      ).toBe(false);
      expect(harness.errors).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });
});
