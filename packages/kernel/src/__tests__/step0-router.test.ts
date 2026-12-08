import { describe, expect, it } from "vitest";
import type { Tier1RouterCard } from "@chorus-bot/contracts";
import { FakeLlmClient } from "@chorus-bot/llm";
import { DefaultStep0Router } from "../step0-router.js";

const cards: readonly Tier1RouterCard[] = [{
  capId: "search",
  domain: "信息检索",
  summaryForRouter: "查询实时天气与新闻",
  latencyTier: "FAST",
  defaultPosture: "HOLD",
  holdFallbackMs: 1800,
}];

describe("DefaultStep0Router", () => {
  it("prompt 只含 Tier 1 名片，并确定性过滤模型虚构的能力", async () => {
    const llm = new FakeLlmClient({
      structured: [{
        posture: "HOLD",
        actionsToSpawn: [{ actionId: "bad-1", capId: "not_registered", intent: "虚构动作" }],
      }],
    });
    const router = new DefaultStep0Router(llm);
    const result = await router.decide({
      userText: "查一下",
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
    expect(request?.systemPrompt).toContain("posture（不是 mode）");
    expect(request?.systemPrompt).toContain("每项只能含 actionId、capId、intent");
  });

  it("保留合法 HOLD 动作与受限输出默认值", async () => {
    const llm = new FakeLlmClient({
      structured: [{
        posture: "HOLD",
        holdTimeoutMs: 1200,
        actionsToSpawn: [{ actionId: "search-1", capId: "search", intent: "查询天气" }],
      }],
    });
    const result = await new DefaultStep0Router(llm).decide({
      userText: "天气如何",
      recentTurns: [],
      activeActions: [],
      routerCards: cards,
    });
    expect(result).toMatchObject({
      posture: "HOLD",
      holdTimeoutMs: 1200,
      actionsToCancel: [],
      missingCapabilities: [],
    });
  });
});
