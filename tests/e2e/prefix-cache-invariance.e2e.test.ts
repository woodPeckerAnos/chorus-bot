/**
 * Prefix-Cache 字节级不变性 E2E 测试（FreehandExecutiveLoop + 独立 Talker 双轨缓存稳定）。
 */
import type { EffectScope } from "@chorus-bot/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertExecutiveEpochAppendOnly,
  assertTalkerPrefixStable,
  makeExecutivePrefixHarness,
} from "./prefix-cache-invariance/helpers.js";

describe("Prefix-Cache 字节级不变性契约（Executive Loop + 独立 Talker）", () => {
  const scopes: EffectScope[] = [];

  afterEach(async () => {
    for (const scope of scopes.splice(0)) {
      await scope.dispose("test-cleanup");
    }
  });

  const createHarness = makeExecutivePrefixHarness(scopes);

  it("同一 Epoch 内多轮对话：主循环 Append-Only 严格前缀命中，独立 Talker 静态前缀 100% 字节稳定", async () => {
    const h = await createHarness({
      sessionId: "pc-exec-1",
      priorityRule: "永久硬约束：不推荐含花生的食物",
      onStreamChat: (req) => {
        const last = req.messages.at(-1)?.content ?? "";
        return [`收到：${last.slice(0, 14)}`];
      },
    });

    await h.sendTurn("t1", "我平时非常喜欢喝手冲耶加雪菲咖啡");
    await h.sendTurn("t2", "周末打算去川西徒步");
    await h.sendTurn("t3", "顺便帮我记住我讨厌香菜");

    assertExecutiveEpochAppendOnly(h.capturedExecutivePayloads);
    assertTalkerPrefixStable(h.capturedTalkerPayloads, {
      expectedPersonaPrefix: h.persona,
      expectedPriorityRule: "不推荐含花生的食物",
    });
  });

  it("多跳同步 chorus-mem 检索期间主循环步步吃满前缀缓存，且不污染独立 Talker 稳定前缀", async () => {
    let step = 0;
    const h = await createHarness({
      sessionId: "pc-exec-multihop",
      priorityRule: "永久硬约束：绝不泄露密钥",
      onStreamCompletion: () => {
        step += 1;
        if (step === 1) {
          return {
            reasoningContent: "第 1 跳检索记忆",
            toolCalls: [{ id: "m1", name: "bash", arguments: { command: "chorus-mem search '咖啡'" } }],
          };
        }
        if (step === 2) {
          return {
            reasoningContent: "第 2 跳查证后发声",
            toolCalls: [
              {
                id: "m2",
                name: "bash",
                arguments: { command: `chorus speak --intent "回答记忆查证结果" --facts "已核实" --yield` },
              },
            ],
          };
        }
        return {
          reasoningContent: "第 2 轮直接发声",
          toolCalls: [
            {
              id: `m${step}`,
              name: "bash",
              arguments: { command: `chorus speak --intent "继续对话" --facts "ok" --yield` },
            },
          ],
        };
      },
      onStreamChat: () => ["好的，已查证。"],
    });

    await h.sendTurn("t1", "帮我回忆下我之前提到的咖啡豆");
    await h.sendTurn("t2", "好的谢谢");

    expect(h.capturedExecutivePayloads).toHaveLength(3);
    assertExecutiveEpochAppendOnly(h.capturedExecutivePayloads);
    assertTalkerPrefixStable(h.capturedTalkerPayloads, {
      expectedPersonaPrefix: h.persona,
      expectedPriorityRule: "绝不泄露密钥",
    });
    // Talker 对话历史中绝不泄露主循环内部的 bash 命令或 MEMORY_SEARCH 噪音
    const talkerWire = JSON.stringify(h.capturedTalkerPayloads);
    expect(talkerWire).not.toContain("chorus-mem search");
    expect(talkerWire).not.toContain("[MEMORY_SEARCH");
  });
});
