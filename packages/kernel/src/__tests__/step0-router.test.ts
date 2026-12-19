import { describe, expect, it, vi } from "vitest";
import {
  createTurnLatencyTrace,
  getCurrentTurnTrace,
  runWithTurnTrace,
  type Tier1RouterCard,
} from "@chorus-bot/contracts";
import { FakeLlmClient } from "@chorus-bot/llm";
import { DefaultStep0Router, sanitizeStep0Decision, tryFastPreFilter } from "../step0-router.js";
import { Step0DecisionSchema, type Step0Decision } from "../silent-kernel.js";

const cards: readonly Tier1RouterCard[] = [
  {
    capId: "search",
    domain: "信息检索",
    summaryForRouter: "查询实时天气与新闻",
    latencyTier: "FAST",
    defaultPosture: "HOLD",
    holdFallbackMs: 1800,
  },
];

function decision(overrides: Partial<Step0Decision> = {}): Step0Decision {
  return {
    intentNature: "CHAT_OR_VENT",
    posture: "DIRECT",
    interruptCurrentSpeech: false,
    holdTimeoutMs: 0,
    actionsToSpawn: [],
    actionsToCancel: [],
    missingCapabilities: [],
    ...overrides,
  };
}

function action(overrides: Partial<Step0Decision["actionsToSpawn"][number]> = {}) {
  return {
    actionId: "search-1",
    capId: "search",
    intent: "查询天气",
    triggerEvidence: "查一下天气",
    ...overrides,
  };
}

describe("Step 0 deterministic prefilter and sanitizer", () => {
  it("真值表行 1：有活跃任务时纯取消 DIRECT+interrupt，且不会调用 LLM", async () => {
    const llm = new FakeLlmClient();
    for (const phrase of ["别查了！", "算了不用了"]) {
      const result = await new DefaultStep0Router(llm).decide({
        userText: phrase,
        recentTurns: [],
        activeActions: [{ actionId: "active-1", capId: "search", intent: "旧查询" }],
        routerCards: cards,
      });
      expect(result).toMatchObject({
        intentNature: "PURE_CANCEL",
        posture: "DIRECT",
        interruptCurrentSpeech: true,
        actionsToCancel: ["active-1"],
        actionsToSpawn: [],
      });
    }
    expect(llm.structuredRequests).toHaveLength(0);
  });

  it("真值表行 3：无活跃任务时明确停止短语 DIRECT+interrupt，不取消任何动作", () => {
    for (const phrase of ["别说了", "停", "不用了"]) {
      expect(tryFastPreFilter({ userText: phrase, activeActions: [] })).toMatchObject({
        intentNature: "PURE_CANCEL",
        posture: "DIRECT",
        interruptCurrentSpeech: true,
        actionsToCancel: [],
        actionsToSpawn: [],
      });
    }
  });

  it("真值表行 5：无活跃任务时极短附和与纯符号直接 DIRECT，不打断", () => {
    for (const userText of ["好的", "哈哈哈", "👍👍", "？？！", "ok"]) {
      expect(tryFastPreFilter({ userText, activeActions: [] })).toMatchObject({
        intentNature: "CHAT_OR_VENT",
        posture: "DIRECT",
        interruptCurrentSpeech: false,
        actionsToSpawn: [],
      });
    }
  });

  it("旧任务在途时纯格式续问保持 DIRECT，不取消也不重复检索", () => {
    expect(
      tryFastPreFilter({
        userText: "请整理成三行\n把温度范围也写上",
        activeActions: [{ actionId: "active-1" }],
      }),
    ).toMatchObject({
      intentNature: "CHAT_OR_VENT",
      posture: "DIRECT",
      actionsToSpawn: [],
      actionsToCancel: [],
    });
    expect(
      tryFastPreFilter({
        userText: "帮我查天气并整理成三行",
        activeActions: [{ actionId: "active-1" }],
      }),
    ).toBeNull();
  });

  it("引用背景中的模糊指代接茬保持 DIRECT，明确新检索不被拦截", () => {
    expect(
      tryFastPreFilter({
        userText: "[引用] 一些历史背景\n这个出处是何时",
        activeActions: [],
      }),
    ).toMatchObject({ posture: "DIRECT", actionsToSpawn: [] });
    expect(
      tryFastPreFilter({
        userText: "[引用] [图片]\n以这位为基础补图",
        activeActions: [],
      }),
    ).toMatchObject({ posture: "DIRECT", actionsToSpawn: [] });
    expect(
      tryFastPreFilter({
        userText: "[引用] [文件]\n转成文档",
        activeActions: [],
      }),
    ).toMatchObject({ posture: "DIRECT", actionsToSpawn: [] });
    expect(
      tryFastPreFilter({
        userText: "[引用] 一些历史背景\n帮我查一下这个出处",
        activeActions: [],
      }),
    ).toBeNull();
  });

  it("取消词必须整句匹配，不能误伤让步句或新请求", () => {
    for (const userText of ["太烂的就算了", "算了先帮我查天气", "不用了，换个新查询"]) {
      expect(
        tryFastPreFilter({
          userText,
          activeActions: [{ actionId: "active-1" }],
        }),
      ).toBeNull();
    }
  });

  it("真值表 R2/R1：CHAT/PURE_CANCEL 一票否决新工具；纯叫停强制 DIRECT+interrupt", () => {
    const spawned = [action()];
    expect(
      sanitizeStep0Decision(
        decision({
          posture: "BRIDGE",
          actionsToSpawn: spawned,
        }),
        ["search"],
        "查一下天气",
      ),
    ).toMatchObject({
      posture: "DIRECT",
      interruptCurrentSpeech: false,
      actionsToSpawn: [],
    });

    expect(
      sanitizeStep0Decision(
        decision({
          intentNature: "PURE_CANCEL",
          posture: "BRIDGE",
          interruptCurrentSpeech: false,
          actionsToSpawn: spawned,
          actionsToCancel: ["old-1"],
        }),
        ["search"],
        "算了别查了",
      ),
    ).toMatchObject({
      posture: "DIRECT",
      interruptCurrentSpeech: true,
      actionsToSpawn: [],
      actionsToCancel: ["old-1"],
    });
  });

  it("真值表行 2：活跃中明确改口，补齐取消集、强制 interrupt，姿态保留新任务的 BRIDGE/HOLD", () => {
    const result = sanitizeStep0Decision(
      decision({
        intentNature: "EXPLICIT_TOOL_REQUEST",
        posture: "BRIDGE",
        actionsToSpawn: [action({ triggerEvidence: "改成查询天气" })],
      }),
      ["search"],
      "先查其它城市\n不对，还是改成查询天气",
      cards,
      [{ actionId: "old-1", capId: "search", intent: "旧查询" }],
    );
    expect(result.posture).toBe("BRIDGE");
    expect(result.interruptCurrentSpeech).toBe(true);
    expect(result.actionsToSpawn).toHaveLength(1);
    expect(result.actionsToCancel).toEqual(["old-1"]);
  });

  it("真值表 R1：取消集非空时强制 interrupt=true，即使模型漏标", () => {
    const result = sanitizeStep0Decision(
      decision({
        intentNature: "EXPLICIT_TOOL_REQUEST",
        posture: "HOLD",
        holdTimeoutMs: 1500,
        interruptCurrentSpeech: false,
        actionsToSpawn: [action()],
        actionsToCancel: ["old-1"],
      }),
      ["search"],
      "查一下天气",
      cards,
      [{ actionId: "old-1", capId: "search", intent: "旧查询" }],
    );
    expect(result.interruptCurrentSpeech).toBe(true);
    expect(result.posture).toBe("HOLD");
    expect(result.actionsToCancel).toEqual(["old-1"]);
  });

  it("真值表行 4：无取消证据的空闲重试按能力默认姿态，编造取消 ID 被权威过滤", () => {
    const result = sanitizeStep0Decision(
      decision({
        intentNature: "EXPLICIT_TOOL_REQUEST",
        posture: "DIRECT",
        actionsToSpawn: [action({ triggerEvidence: "重新查询天气" })],
        actionsToCancel: ["模型编造的历史动作"],
      }),
      ["search"],
      "重新查询天气",
      cards,
      [],
    );
    expect(result.posture).toBe("HOLD");
    expect(result.interruptCurrentSpeech).toBe(false);
    expect(result.actionsToSpawn).toHaveLength(1);
    expect(result.actionsToCancel).toEqual([]);
  });

  it("过滤幻觉能力与伪造证据；无有效动作时安全回落 DIRECT", () => {
    const result = sanitizeStep0Decision(
      decision({
        intentNature: "EXPLICIT_TOOL_REQUEST",
        posture: "HOLD",
        holdTimeoutMs: 1800,
        actionsToSpawn: [
          action({ actionId: "unknown", capId: "not_registered" }),
          action({ actionId: "fake", triggerEvidence: "用户从未说过这句话" }),
        ],
      }),
      ["search"],
      "查一下天气",
    );
    expect(result.posture).toBe("DIRECT");
    expect(result.holdTimeoutMs).toBe(0);
    expect(result.actionsToSpawn).toEqual([]);
    expect(result.missingCapabilities).toEqual(["not_registered"]);
  });

  it("合法证据可跨空白匹配并保留 HOLD 动作", () => {
    const result = sanitizeStep0Decision(
      decision({
        intentNature: "EXPLICIT_TOOL_REQUEST",
        posture: "HOLD",
        holdTimeoutMs: 1800,
        actionsToSpawn: [action({ triggerEvidence: "查一下 天气" })],
      }),
      ["search"],
      "请查一下天气",
    );
    expect(result.posture).toBe("HOLD");
    expect(result.actionsToSpawn).toHaveLength(1);
  });
});

describe("DefaultStep0Router", () => {
  it("prompt 只含 Tier 1 名片，并确定性过滤模型虚构的能力", async () => {
    const llm = new FakeLlmClient({
      structured: [
        {
          intentNature: "EXPLICIT_TOOL_REQUEST",
          posture: "HOLD",
          actionsToSpawn: [
            action({ actionId: "bad-1", capId: "not_registered", intent: "虚构动作" }),
          ],
        },
      ],
    });
    const router = new DefaultStep0Router(llm);
    const result = await router.decide({
      userText: "查一下天气",
      recentTurns: [],
      activeActions: [],
      routerCards: cards,
    });

    expect(result.posture).toBe("DIRECT");
    expect(result.actionsToSpawn).toEqual([]);
    expect(result.missingCapabilities).toEqual(["not_registered"]);
    const request = llm.structuredRequests[0];
    expect(request?.disableReasoning).toBe(true);
    expect(request?.profile).toBe("step0_fast");
    expect(request?.messages[0]?.content).toContain("查询实时天气与新闻");
    expect(request?.messages[0]?.content).not.toContain("transport");
    expect(request?.messages[0]?.content).not.toContain("inputSchema");
    expect(request?.systemPrompt).toContain("默认保守");
    expect(request?.systemPrompt).toContain("triggerEvidence");
    expect(request?.systemPrompt).toContain("PURE_CANCEL 铁律");
  });

  it("保留合法 HOLD 动作与受限输出默认值", async () => {
    const llm = new FakeLlmClient({
      structured: [
        {
          intentNature: "EXPLICIT_TOOL_REQUEST",
          posture: "HOLD",
          holdTimeoutMs: 1200,
          actionsToSpawn: [action()],
        },
      ],
    });
    const result = await new DefaultStep0Router(llm).decide({
      userText: "查一下天气",
      recentTurns: [],
      activeActions: [],
      routerCards: cards,
    });
    expect(result).toMatchObject({
      intentNature: "EXPLICIT_TOOL_REQUEST",
      posture: "HOLD",
      holdTimeoutMs: 1200,
      actionsToCancel: [],
      missingCapabilities: [],
    });
  });

  it("结构化校验失败时安全降级并写入 trace，不向上抛异常", async () => {
    const llm = new FakeLlmClient({ structured: [{ not: "a decision" }] });
    const trace = createTurnLatencyTrace("session-fallback", "turn-fallback");
    const result = await runWithTurnTrace(trace, () =>
      new DefaultStep0Router(llm, {
        onFallback: () => undefined,
      }).decide({
        userText: "随便聊聊",
        recentTurns: [],
        activeActions: [],
        routerCards: cards,
      }),
    );

    expect(result).toEqual({
      intentNature: "CHAT_OR_VENT",
      posture: "DIRECT",
      interruptCurrentSpeech: false,
      holdTimeoutMs: 0,
      actionsToSpawn: [],
      actionsToCancel: [],
      missingCapabilities: [],
    });
    expect(trace.step0Attempts).toBe(1);
    expect(trace.step0FallbackUsed).toBe(true);
    expect(trace.tStep0End).toBeGreaterThanOrEqual(trace.tStep0Start ?? 0);
    expect(getCurrentTurnTrace()).toBeUndefined();
  });

  it("Step 0 超时同样确定性降级，不产生未捕获异常", async () => {
    const llm = new FakeLlmClient({ delayMs: 100, structured: [{ posture: "HOLD" }] });
    const result = await new DefaultStep0Router(llm, {
      timeoutMs: 5,
      onFallback: () => undefined,
    }).decide({
      userText: "天气如何",
      recentTurns: [],
      activeActions: [],
      routerCards: cards,
    });
    expect(result.posture).toBe("DIRECT");
    expect(result.actionsToSpawn).toEqual([]);
  });

  it("降级原因不再静默：onFallback 收到原始错误，默认实现记录 warn", async () => {
    const params = {
      userText: "随便聊聊",
      recentTurns: [],
      activeActions: [],
      routerCards: cards,
    };
    const onFallback = vi.fn();
    const result = await new DefaultStep0Router(
      new FakeLlmClient({ structured: [{ not: "a decision" }] }),
      { onFallback },
    ).decide(params);

    expect(result.posture).toBe("DIRECT");
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onFallback.mock.calls[0]?.[0]).toBeInstanceOf(Error);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await new DefaultStep0Router(new FakeLlmClient({ structured: [{ not: "a decision" }] })).decide(
      params,
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("降级");
  });

  it("观测回调自身抛错也不能破坏确定性降级", async () => {
    const result = await new DefaultStep0Router(
      new FakeLlmClient({ structured: [{ not: "a decision" }] }),
      {
        onFallback: () => {
          throw new Error("observer failed");
        },
      },
    ).decide({
      userText: "随便聊聊",
      recentTurns: [],
      activeActions: [],
      routerCards: cards,
    });

    expect(result.posture).toBe("DIRECT");
    expect(result.actionsToSpawn).toEqual([]);
  });

  it("schema 要求每个新动作提供原文证据", () => {
    expect(
      Step0DecisionSchema.safeParse({
        posture: "HOLD",
        intentNature: "EXPLICIT_TOOL_REQUEST",
        actionsToSpawn: [{ actionId: "a", capId: "search", intent: "查天气" }],
      }).success,
    ).toBe(false);
  });
});
