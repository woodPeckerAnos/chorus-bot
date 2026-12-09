import {
  createTurnLatencyTrace,
  runWithTurnTrace,
} from "@chorus-bot/contracts";
import { describe, expect, it } from "vitest";
import { DeterministicOutputGuard } from "../output-gate/output-guard.js";
import { StreamingOutputGuard } from "../output-gate/streaming-output-guard.js";
import { makeMindState, makeStance } from "./helpers.js";

function makeGuard(
  slots: Readonly<Record<string, string>> = {},
  stance = makeStance(),
): StreamingOutputGuard {
  return new StreamingOutputGuard(
    new DeterministicOutputGuard(),
    stance,
    makeMindState({ passthroughSlots: slots }),
  );
}

function collect(guard: StreamingOutputGuard, chunks: readonly string[]): string {
  let text = "";
  for (const chunk of chunks) {
    text += guard.push(chunk);
  }
  return text + guard.flush();
}

describe("StreamingOutputGuard", () => {
  it("普通字符无需句号或后续 chunk 就立即输出", () => {
    const guard = makeGuard();
    expect(guard.push("没有标点的首块")).toBe("没有标点的首块");
    expect(guard.push("，第二块也立即输出")).toBe("，第二块也立即输出");
    expect(guard.flush()).toBe("");
    expect(guard.violationReasons).toEqual([]);
  });

  it("合法 slot 支持逐字符和任意二分的 chunk 边界", () => {
    const raw = "前{{slot_city}}中{{slot_code}}后";
    const slots = { slot_city: "上海", code: "A-1" };
    const expected = "前上海中A-1后";

    expect(collect(makeGuard(slots), Array.from(raw))).toBe(expected);
    for (let split = 0; split <= raw.length; split += 1) {
      const guard = makeGuard(slots);
      expect(collect(guard, [raw.slice(0, split), raw.slice(split)])).toBe(
        expected,
      );
      expect(guard.violationReasons).toEqual([]);
    }
  });

  it("畸形双花括号与非法槽位字符立即按普通文本释放", () => {
    const malformed = [
      "{{ ",
      "{{\n",
      "{{x}}",
      "{plain}",
      "{{slot_bad name}}",
      "{{slot_中文}}",
      "{{slot_bad\nname}}",
    ];
    for (const raw of malformed) {
      const guard = makeGuard();
      expect(guard.push(raw)).toBe(raw);
      expect(guard.flush()).toBe("");
    }
  });

  it("slot 候选默认最多暂存 48 字符，超长候选不水合且立即完整释放", () => {
    const nameAtLimit = "a".repeat(39);
    const atLimit = `{{slot_${nameAtLimit}}}`;
    expect(atLimit.length).toBe(48);
    expect(collect(makeGuard({ [`slot_${nameAtLimit}`]: "成功" }), [atLimit])).toBe(
      "成功",
    );

    const nameOverLimit = "a".repeat(40);
    const overLimit = `{{slot_${nameOverLimit}}}`;
    expect(overLimit.length).toBe(49);
    const guard = makeGuard({ [`slot_${nameOverLimit}`]: "不应水合" });
    expect(guard.push(overLimit.slice(0, 48))).toBe("");
    expect(guard.push(overLimit.slice(48))).toBe(overLimit);
    expect(guard.flush()).toBe("");
    // 第 49 个字符（最后一个右花括号）令完整候选原样释放，不做水合。
    expect(collect(makeGuard(), [overLimit])).toBe(overLimit);
  });

  it("自定义上限生效，且普通长正文不受上限影响", () => {
    const guard = new StreamingOutputGuard(
      new DeterministicOutputGuard(),
      makeStance(),
      makeMindState(),
      { maxBufferedChars: 8 },
    );
    expect(guard.push("{{slot_")).toBe("");
    expect(guard.push("a")).toBe("");
    expect(guard.push("b")).toBe("{{slot_ab");
    expect(guard.flush()).toBe("");
    expect(collect(makeGuard(), ["x".repeat(1_000)])).toHaveLength(1_000);
  });

  it("flush 原样释放所有不完整候选且不丢字", () => {
    const partials = ["{", "{{", "{{slot_", "{{slot_name", "abc{", "{{slot_a}"];
    for (const raw of partials) {
      const guard = makeGuard();
      expect(collect(guard, [raw])).toBe(raw);
      expect(guard.flush()).toBe("");
    }
  });

  it("缺失、未知和不安全的完整合法 slot 均不泄露原占位符", () => {
    const guard = makeGuard({
      slot_city: "上海",
      slot_empty: "",
      slot_unsafe: "unsafe{{value",
    });
    const text = collect(guard, [
      "A{{slot_missing}}B{{slot_unknown}}C{{slot_empty}}D{{slot_unsafe}}E{{slot_city}}F",
    ]);
    expect(text).toBe("ABCDE上海F");
    expect(text).not.toContain("{{");
    expect(guard.violationReasons).toContain("MISSING_SLOT:slot_missing");
    expect(guard.violationReasons).toContain("MISSING_SLOT:slot_unknown");
    expect(guard.violationReasons).toContain("MISSING_SLOT:slot_empty");
    expect(guard.violationReasons).toContain("UNSAFE_SLOT_VALUE:slot_unsafe");
  });

  it("承诺、能力否认和猜事实只旁路记录，不阻塞或删除正文", () => {
    const guard = makeGuard(
      {},
      makeStance({
        posture: "BRIDGE",
        forbidClaimingIncapacity: false,
        forbidGuessingFacts: false,
      }),
    );
    const raw = "我保证明天通知你。我查不了这个。大概是上海。正常正文";
    expect(guard.push(raw)).toBe(raw);
    expect(guard.flush()).toBe("");
    expect(guard.violationReasons).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^FORBIDDEN_PROMISE:/u),
        expect.stringMatching(/^CLAIMING_INCAPACITY:/u),
        expect.stringMatching(/^GUESSING_FACTS:/u),
      ]),
    );
  });

  it("水合值中的违禁短句也只旁路记录，不删除水合正文", () => {
    const value = "我保证明天通知你。";
    const guard = makeGuard(
      { slot_notice: value },
      makeStance({ posture: "BRIDGE" }),
    );
    expect(guard.push("{{slot_notice}}")).toBe(value);
    expect(guard.flush()).toBe("");
    expect(guard.violationReasons).toEqual(
      expect.arrayContaining([expect.stringMatching(/^FORBIDDEN_PROMISE:/u)]),
    );
  });

  it("用 Math.max 记录 slot 暂存高水位，无追踪上下文时正常 no-op", () => {
    const trace = createTurnLatencyTrace("session-1", "turn-1");
    const guard = makeGuard({ slot_city: "上海" });
    runWithTurnTrace(trace, () => {
      expect(guard.push("{{slot_")).toBe("");
      expect(guard.push("city}}")).toBe("上海");
      expect(guard.push("{")).toBe("");
      expect(guard.flush()).toBe("{");
    });
    // 最后一个 `}` 到达时直接水合；实际驻留候选的高水位是完整长度减一。
    expect(trace.outputGuardBufferedChars).toBe("{{slot_city}}".length - 1);

    expect(collect(makeGuard(), ["{{slot_city}}"])).toBe("");
  });
});
