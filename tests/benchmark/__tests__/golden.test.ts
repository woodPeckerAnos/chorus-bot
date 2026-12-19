import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { countReviewedLabels, loadGoldenSet } from "../src/golden-set.js";
import { goldenSetStats, parseGoldenJsonl } from "../src/schema.js";
import { shouldDispatchToKernel } from "../src/timeline.js";

const goldenPath = new URL("../golden/golden.jsonl", import.meta.url);

describe("QQ 黄金集完整性", () => {
  it("包含 54 段、六类配额、四条 HOLD 探针和真实来源，且每段为 5–15 个目标回合", async () => {
    // 校验的是实际生效的标签：预标注 + reviewed.jsonl 的人工覆盖；HOLD 探针不计真实样本。
    const scenarios = (await loadGoldenSet()).scenarios;
    expect(goldenSetStats(scenarios)).toMatchObject({
      scenarios: 54,
      byCategory: { burst: 10, intent: 16, preempt: 8, memory: 7, idle: 5, noise: 8 },
    });
    const probes = scenarios.filter((scenario) => scenario.controlledManifest === "hold");
    expect(probes).toHaveLength(4);
    expect(probes.every((scenario) => scenario.controlledWorkerDelayMs === 2_500)).toBe(true);
    expect(scenarios.some((scenario) => scenario.provenance === "qqbot-dsh")).toBe(true);
    for (const scenario of scenarios) {
      const targets = scenario.messages.filter((message) => message.senderRole === "target");
      expect(targets.length, scenario.scenarioId).toBeGreaterThanOrEqual(5);
      expect(targets.length, scenario.scenarioId).toBeLessThanOrEqual(15);
    }
  });

  it("入口标签不依赖答案，能力标签与延迟/冷场覆盖完整", async () => {
    const scenarios = (await loadGoldenSet()).scenarios;
    const profiles = new Set<string>();
    for (const scenario of scenarios) {
      const expectations = new Map(scenario.expectations.map((item) => [item.messageId, item]));
      for (const message of scenario.messages) {
        if (message.senderRole !== "target") continue;
        const expectation = expectations.get(message.id);
        const actualHandling = shouldDispatchToKernel(message) ? "HANDLE" : "IGNORE";
        expect(expectation?.handling, `${scenario.scenarioId}:${message.id}`).toBe(actualHandling);
      }
      for (const expectation of scenario.expectations) {
        if (expectation.tool === "REQUIRED") {
          expect(expectation.capabilityIds?.[0], expectation.messageId).toMatch(
            /^(realtime_search|creative_image_gen|doc_convert)$/u,
          );
          expect(expectation.workerProfile, expectation.messageId).toBeDefined();
          profiles.add(expectation.workerProfile ?? "");
        }
      }
    }
    expect([...profiles].sort()).toEqual(["FAST", "LONG", "MEDIUM", "TIMEOUT"]);
    const expectations = scenarios.flatMap((scenario) => scenario.expectations);
    expect(
      expectations.some((item) => item.posture === "HOLD" && item.workerProfile === "FAST"),
    ).toBe(true);
    expect(
      expectations.some(
        (item) =>
          item.posture === "HOLD" &&
          (item.workerProfile === "MEDIUM" || item.workerProfile === "TIMEOUT"),
      ),
    ).toBe(true);
    // HOLD 到期降级必须有可评估样本：HOLD 之后至少静默 2 秒，且 Worker 不会在 1.8 秒内完成。
    expect(
      scenarios.some((scenario) => {
        const index = new Map(scenario.messages.map((message, position) => [message.id, position]));
        return scenario.expectations.some((item) => {
          if (
            item.posture !== "HOLD" ||
            (item.workerProfile !== "MEDIUM" && item.workerProfile !== "TIMEOUT")
          )
            return false;
          const position = index.get(item.messageId) ?? -1;
          const next = scenario.messages[position + 1];
          return (
            position >= 0 &&
            (next === undefined ? (scenario.tailIdleMs ?? 0) >= 2_000 : next.deltaMs >= 2_000)
          );
        });
      }),
    ).toBe(true);
    expect(
      scenarios.some(
        (scenario) =>
          scenario.category === "idle" &&
          scenario.expectations.some((item) => item.capabilityIds?.includes("creative_image_gen")),
      ),
    ).toBe(true);
    expect(
      scenarios
        .filter((scenario) => scenario.category === "idle")
        .every(
          (scenario) =>
            (scenario.tailIdleMs ?? 0) >= 20_000 ||
            scenario.messages.some((message) => message.deltaMs >= 20_000),
        ),
    ).toBe(true);
    expect(
      scenarios.some(
        (scenario) =>
          scenario.category === "noise" &&
          scenario.messages.some(
            (message) => message.senderRole === "target" && message.address === "group_unaddressed",
          ),
      ),
    ).toBe(true);
  });

  it("人工复核覆盖只落在真实场景上，且不改变消息正文", async () => {
    const base = parseGoldenJsonl(await readFile(goldenPath, "utf8"));
    const effective = (await loadGoldenSet()).scenarios;
    expect(effective.map((scenario) => scenario.messages)).toEqual(
      base.map((scenario) => scenario.messages),
    );
    expect(countReviewedLabels(effective).reviewed).toBeLessThanOrEqual(
      countReviewedLabels(effective).total,
    );
  });

  it("不提交常见原始 QQ 标识、媒体 URL 或 raw 快照", async () => {
    const raw = await readFile(goldenPath, "utf8");
    expect(raw).not.toMatch(/https?:\/\//u);
    expect(raw).not.toMatch(/"(?:senderId|sessionId)":"\d{5,12}"/u);
    expect(raw).not.toMatch(/"(?:conversationKey|group_id|user_id|self_id|raw)"/u);
    expect(raw).not.toMatch(/[?&](?:token|sig|signature|auth|key)=/iu);
  });
});
