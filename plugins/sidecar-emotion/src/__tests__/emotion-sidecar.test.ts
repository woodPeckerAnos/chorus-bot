import { describe, expect, it } from "vitest";

import { EmotionSidecar, type EmotionState } from "../emotion-sidecar.js";

const fixedNow = (): Date => new Date("2026-01-02T03:04:05.000Z");

function emotionPatch(patch: Readonly<Record<string, unknown>>): EmotionState {
  const namespace = patch.emotionalState as Readonly<Record<string, unknown>>;
  return namespace.emotion as EmotionState;
}

describe("EmotionSidecar", () => {
  it("returns a deterministic namespaced emotionalState patch", async () => {
    const sidecar = new EmotionSidecar({ now: fixedNow });
    const patch = await sidecar.onTurnCommitted({
      sessionId: "happy",
      userText: "谢谢你，真是太棒了！",
      actualBotSpokenText: "不客气",
    });
    const state = emotionPatch(patch);

    expect(state).toEqual({
      mood: "happy",
      valence: 0.274,
      arousal: 0.189,
      affinity: 0.055,
      affinityBand: "neutral",
      lastEvent: "praise",
      turnCount: 1,
      updatedAt: "2026-01-02T03:04:05.000Z",
    });
    expect(patch).not.toHaveProperty("mood");
    expect(patch).not.toHaveProperty("affinity");
    expect(Object.isFrozen(state)).toBe(true);
    expect(sidecar.getState("happy")).toBe(state);
  });

  it("transitions through affection, anger and gradual recovery", async () => {
    const sidecar = new EmotionSidecar({ now: fixedNow });
    const affection = emotionPatch(
      await sidecar.onTurnCommitted({
        sessionId: "state-machine",
        userText: "我很喜欢你",
        actualBotSpokenText: "我也很开心",
      }),
    );
    expect(affection.mood).toBe("happy");
    expect(affection.affinity).toBe(0.09);

    const angry = emotionPatch(
      await sidecar.onTurnCommitted({
        sessionId: "state-machine",
        userText: "你真讨厌，闭嘴",
        actualBotSpokenText: "抱歉",
      }),
    );
    expect(angry.mood).toBe("angry");
    expect(angry.affinity).toBe(-0.03);
    expect(angry.valence).toBeLessThan(0);

    await sidecar.onTurnCommitted({
      sessionId: "state-machine",
      userText: "嗯",
      actualBotSpokenText: "好的",
    });
    const recovered = emotionPatch(
      await sidecar.onTurnCommitted({
        sessionId: "state-machine",
        userText: "知道了",
        actualBotSpokenText: "嗯",
      }),
    );
    expect(recovered.mood).toBe("calm");
  });

  it("clamps affinity and keeps sessions independent", async () => {
    const sidecar = new EmotionSidecar({ now: fixedNow });
    for (let index = 0; index < 30; index += 1) {
      await sidecar.onTurnCommitted({
        sessionId: "close",
        userText: "爱你",
        actualBotSpokenText: "收到",
      });
    }
    expect(sidecar.getState("close").affinity).toBe(1);
    expect(sidecar.getState("close").affinityBand).toBe("close");
    expect(sidecar.getState("other").affinity).toBe(0);
    expect(sidecar.getState("other").mood).toBe("calm");
  });

  it("does not use bot warmth as user affection and supports cancellation", async () => {
    const sidecar = new EmotionSidecar({ now: fixedNow });
    const state = emotionPatch(
      await sidecar.onTurnCommitted({
        sessionId: "spoken-only",
        userText: "嗯",
        actualBotSpokenText: "谢谢你",
      }),
    );
    expect(state.affinity).toBe(0);
    expect(state.lastEvent).toBe("neutral");
    expect(state.valence).toBe(0.08);

    const controller = new AbortController();
    controller.abort();
    expect(
      await sidecar.prefetch({
        sessionId: "spoken-only",
        userText: "",
        signal: controller.signal,
      }),
    ).toEqual([]);
    expect(
      (
        await sidecar.prefetch({
          sessionId: "spoken-only",
          userText: "",
          signal: new AbortController().signal,
        })
      )[0],
    ).toContain("好感度=0.00");
  });
});
