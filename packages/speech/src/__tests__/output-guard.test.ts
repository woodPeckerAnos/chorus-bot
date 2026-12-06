import { describe, expect, it } from "vitest";
import { DeterministicOutputGuard } from "../output-gate/output-guard.js";
import { makeMindState, makeStance } from "./helpers.js";

describe("DeterministicOutputGuard", () => {
  it("确定性水合 slot，并检测缺失槽与未知占位符", () => {
    const guard = new DeterministicOutputGuard();
    const valid = guard.validateAndHydrate({
      rawText: "城市={{slot_city}}，编号={{slot_code}}。",
      stance: makeStance(),
      mindState: makeMindState({
        passthroughSlots: { slot_city: "上海", code: "A-1" },
      }),
    });
    expect(valid).toEqual({ ok: true, text: "城市=上海，编号=A-1。" });

    const invalid = guard.validateAndHydrate({
      rawText: "{{slot_city}}/{{slot_missing}}/{{unknown}}/{{slot_broken",
      stance: makeStance(),
      mindState: makeMindState({ passthroughSlots: { slot_city: "上海" } }),
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.text).toBe("上海///");
    expect(invalid.text).not.toMatch(/\{\{|\}\}/u);
    expect(invalid.violationReason).toContain("MISSING_SLOT:slot_missing");
    expect(invalid.violationReason).toContain("UNKNOWN_PLACEHOLDER:unknown");
    expect(invalid.violationReason).toContain("INCOMPLETE_PLACEHOLDER");
  });

  it("BRIDGE 强禁承诺、能力否认和猜事实，并保留安全短句", () => {
    const guard = new DeterministicOutputGuard();
    const result = guard.validateAndHydrate({
      rawText: "我会稍后提醒你。我查不了这个。大概是上海。已确认的信息足够清楚。",
      stance: makeStance({
        posture: "BRIDGE",
        forbidClaimingIncapacity: false,
        forbidGuessingFacts: false,
      }),
      mindState: makeMindState(),
    });
    expect(result.ok).toBe(false);
    expect(result.text).toBe("已确认的信息足够清楚。");
    expect(result.violationReason).toContain("FORBIDDEN_PROMISE");
    expect(result.violationReason).toContain("CLAIMING_INCAPACITY");
    expect(result.violationReason).toContain("GUESSING_FACTS");
  });

  it("能力否认规则受 stance 控制，承诺规则始终生效", () => {
    const guard = new DeterministicOutputGuard();
    const stance = makeStance({
      posture: "DIRECT",
      forbidClaimingIncapacity: false,
      forbidGuessingFacts: false,
    });
    const allowed = guard.validateAndHydrate({
      rawText: "我查不了这个。",
      stance,
      mindState: makeMindState(),
    });
    expect(allowed.ok).toBe(true);

    const promise = guard.validateAndHydrate({
      rawText: "我保证明天通知你。",
      stance,
      mindState: makeMindState(),
    });
    expect(promise.ok).toBe(false);
    expect(promise.text).toBe("");
  });
});
