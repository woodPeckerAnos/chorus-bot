/**
 * 控制面换心重构核心高信号端到端回归套件（对应任务第 5 节全量验收场景）：
 * 1. 长短任务零阻塞：5s 慢 `realtime_search` 1s 内异步派发并安抚休眠 -> 1s 后连发 `"hello?"` 与
 *    `"下午适合喝茶吗"` 在后台搜索仍在跑时 < 1.5s 独立获回复 -> 5s 后 `JOB_FINISHED` 唤醒主动汇报；
 * 2. 思考期连发打断与零 `No speech delivered` 墓碑 + 后台任务超时 + MCP 迟到响应 60s 墓碑表吸收；
 * 3. 连续多轮对话后覆写式情绪槽位绝不往 `MindState.recalledMemories` 堆积重复 `情绪=calm`。
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWebBot, type WebBot } from "../../apps/bot-web-server/src/app.js";
import { createHttpApp } from "../../apps/bot-web-server/src/routes.js";
import { waitUntil } from "./helpers/harness.js";
import { testLlm } from "./helpers/web-bot.js";

const configDirectory = fileURLToPath(new URL("./fixtures/config", import.meta.url));
const stubPath = fileURLToPath(new URL("./fixtures/stub-mcp-server.mjs", import.meta.url));

describe("控制面换心重构核心回归 E2E（零阻塞 / 打断无墓碑 / 超时迟到吸收 / 情绪覆写槽位）", () => {
  let directory: string;
  let dataDirectory: string;
  let capabilitiesPath: string;
  let bot: WebBot | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "chorus-e2e-exec-cp-"));
    dataDirectory = path.join(directory, "data");
    capabilitiesPath = path.join(directory, "capabilities.yaml");
  });

  afterEach(async () => {
    await bot?.close();
    bot = undefined;
    await rm(directory, { recursive: true, force: true });
  });

  it("场景 1：5s 慢搜索立即派发休眠，期间 hello? 与 下午适合喝茶吗 在 < 1.5s 独立获回复，5s 后主动汇报", async () => {
    const manifest = `
capabilities:
  - capId: realtime_search
    domain: 信息检索
    summaryForRouter: 实时搜索
    latencyTier: MEDIUM
    defaultPosture: BRIDGE
    transport:
      type: mcp_stdio
      command: ${JSON.stringify(process.execPath)}
      args: [${JSON.stringify(stubPath)}]
      env: { STUB_MCP_DELAY_MS: "2500" }
      allowedTools: [search]
    executionPolicy: { timeoutMs: 8000, probeTimeoutMs: 3000 }
    projectionRule: { targetSlot: verified_facts }
`;
    await writeFile(capabilitiesPath, manifest, "utf8");

    const sessionId = "e2e-zero-block";
    bot = await createWebBot({
      configDirectory,
      capabilitiesPath,
      dataDirectory,
      llm: testLlm({
        onStreamCompletion: (req) => {
          const last = req.messages.at(-1)?.content ?? "";
          if (last.includes("帮我查一下今天金价")) {
            return {
              toolCalls: [
                {
                  id: "tc_slow_search",
                  name: "bash",
                  arguments: {
                    command: `chorus job start realtime_search '{"query":"今日金价"}' && chorus speak --intent "告知正在后台查询金价" --facts "已派发搜索" --yield`,
                  },
                },
              ],
            };
          }
          if (last.includes("hello?")) {
            return {
              toolCalls: [
                {
                  id: "tc_hello",
                  name: "bash",
                  arguments: {
                    command: `chorus speak --intent "热情回复hello" --facts "我在呢" --yield`,
                  },
                },
              ],
            };
          }
          if (last.includes("下午适合喝茶吗")) {
            return {
              toolCalls: [
                {
                  id: "tc_tea",
                  name: "bash",
                  arguments: {
                    command: `chorus speak --intent "回复下午喝茶建议" --facts "适合喝清淡乌龙" --yield`,
                  },
                },
              ],
            };
          }
          if (last.includes("JOB_FINISHED")) {
            return {
              toolCalls: [
                {
                  id: "tc_report",
                  name: "bash",
                  arguments: {
                    command: `chorus speak --intent "汇报后台搜索结果" --facts "搜索结果已返回" --yield`,
                  },
                },
              ],
            };
          }
          return { content: "" };
        },
        onStreamChat: (req) => {
          const dyn = req.dynamicSystemContext ?? "";
          if (dyn.includes("汇报后台搜索结果")) return ["查到了！这是刚刚后台搜索返回的最新金价信息。"];
          if (dyn.includes("热情回复hello")) return ["嗨！我在呢，搜索还在后台跑着。"];
          if (dyn.includes("回复下午喝茶建议")) return ["下午三点左右喝点清淡乌龙或绿茶很舒服！"];
          return ["好的，我先在后台帮你查今天金价。"];
        },
      }),
      idleTickIntervalMs: 0,
      watchModels: false,
    });
    const app = createHttpApp(bot);

    // 1. 触发慢搜索 -> 1s 内立即派发并给出确认且休眠
    const tSearch = Date.now();
    const r1 = await app.request(`/api/sessions/${sessionId}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "帮我查一下今天金价", coalesceMs: 0 }),
    });
    expect(r1.status).toBe(200);
    await bot.executive.waitForIdle(sessionId);
    expect(Date.now() - tSearch).toBeLessThan(1_000);
    expect(bot.jobs.listActiveJobs(sessionId)).toHaveLength(1);

    // 2. 后台搜索仍在跑时，发送 "hello?" -> 必须 < 1.5s 独立获回复
    const tHello = Date.now();
    const r2 = await app.request(`/api/sessions/${sessionId}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "hello?", coalesceMs: 0 }),
    });
    expect(r2.status).toBe(200);
    await bot.executive.waitForIdle(sessionId);
    expect(Date.now() - tHello).toBeLessThan(1_500);
    expect(bot.jobs.listActiveJobs(sessionId)).toHaveLength(1);

    // 3. 后台搜索仍在跑时，再发 "下午适合喝茶吗" -> 同样 < 1.5s 独立获回复
    const tTea = Date.now();
    const r3 = await app.request(`/api/sessions/${sessionId}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "下午适合喝茶吗", coalesceMs: 0 }),
    });
    expect(r3.status).toBe(200);
    await bot.executive.waitForIdle(sessionId);
    expect(Date.now() - tTea).toBeLessThan(1_500);
    expect(bot.jobs.listActiveJobs(sessionId)).toHaveLength(1);

    // 4. 等待后台搜索完成 -> 自动唤醒并独立主动汇报第 4 条气泡
    const current = bot;
    await waitUntil(async () => {
      const spoken = (await current.eventLog.replay(sessionId)).filter((e) => e.type === "BOT_SPOKE");
      return spoken.length >= 4;
    }, 6_000);

    const botReplies = (await bot.eventLog.replay(sessionId))
      .filter((e) => e.type === "BOT_SPOKE")
      .map((e) => e.actualSpokenText);
    expect(botReplies[1]).toContain("我在呢");
    expect(botReplies[2]).toContain("乌龙");
    expect(botReplies[3]).toContain("查到了");

    // 5. 多轮后检查覆写式情绪槽位：绝无重复 `情绪=calm` 堆积进 recalledMemories
    const state = await bot.mindStates.get(sessionId);
    expect(state.emotionalState["emotion"]).toBeDefined();
    expect(state.recalledMemories.some((item) => item.includes("情绪="))).toBe(false);
  }, 15_000);

  it("场景 2：思考期连发两句无 No speech delivered 残留；慢 MCP 超时触发 JOB_TIMEOUT 主动告知且无 unknown message ID 报错", async () => {
    const manifest = `
capabilities:
  - capId: slow_timeout_search
    domain: 信息检索
    summaryForRouter: 超时搜索测试
    latencyTier: MEDIUM
    defaultPosture: BRIDGE
    transport:
      type: mcp_stdio
      command: ${JSON.stringify(process.execPath)}
      args: [${JSON.stringify(stubPath)}]
      env: { STUB_MCP_DELAY_MS: "1200" }
      allowedTools: [search]
    executionPolicy: { timeoutMs: 550, probeTimeoutMs: 3000 }
    projectionRule: { targetSlot: verified_facts }
`;
    await writeFile(capabilitiesPath, manifest, "utf8");

    const errors: unknown[] = [];
    const sessionId = "e2e-timeout-tombstone";
    bot = await createWebBot({
      configDirectory,
      capabilitiesPath,
      dataDirectory,
      llm: testLlm({
        onStreamCompletion: (req) => {
          const last = req.messages.at(-1)?.content ?? "";
          if (last.includes("触发超时查询")) {
            return {
              toolCalls: [
                {
                  id: "tc_timeout_job",
                  name: "bash",
                  arguments: {
                    command: `chorus job start slow_timeout_search '{"query":"slow"}' && chorus speak --intent "告知查询中" --facts "已派发" --yield`,
                  },
                },
              ],
            };
          }
          if (last.includes("JOB_TIMEOUT")) {
            return {
              toolCalls: [
                {
                  id: "tc_timeout_report",
                  name: "bash",
                  arguments: {
                    command: `chorus speak --intent "坦诚告知查询超时" --facts "后台查询超时已终止" --yield`,
                  },
                },
              ],
            };
          }
          return {
            toolCalls: [
              {
                id: `tc_chat_${Date.now()}`,
                name: "bash",
                arguments: { command: `chorus speak --intent "合并回应连发消息" --facts "已收到" --yield` },
              },
            ],
          };
        },
        onStreamChat: (req) =>
          req.dynamicSystemContext?.includes("坦诚告知查询超时")
            ? ["抱歉，刚才那次后台查询超时了，我没有编造结果，需要的话可以重试。"]
            : ["收到，正在处理中！"],
      }),
      idleTickIntervalMs: 0,
      watchModels: false,
      onError: (e) => errors.push(e),
    });
    const app = createHttpApp(bot);

    // 1. 思考期快速连发两句：绝不产生空 BOT_SPOKE / No speech delivered
    await Promise.all([
      app.request(`/api/sessions/${sessionId}/messages`, {
        method: "POST",
        body: JSON.stringify({ text: "连发第一句", coalesceMs: 0 }),
      }),
      app.request(`/api/sessions/${sessionId}/messages`, {
        method: "POST",
        body: JSON.stringify({ text: "连发第二句", coalesceMs: 0 }),
      }),
    ]);
    await bot.executive.waitForIdle(sessionId);
    const spokenAfterBurst = (await bot.eventLog.replay(sessionId)).filter(
      (e) => e.type === "BOT_SPOKE",
    );
    expect(spokenAfterBurst.length).toBeGreaterThanOrEqual(1);
    expect(spokenAfterBurst.every((e) => e.actualSpokenText.trim().length > 0)).toBe(true);

    // 2. 派发必定超时的 MCP 任务（timeoutMs=550, MCP delay=1200ms）：
    //    550ms 触发 JOB_TIMEOUT 主动告知；1200ms 迟到响应由 60s 墓碑表安全吸收，绝无 unknown message ID 报错！
    await app.request(`/api/sessions/${sessionId}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "触发超时查询", coalesceMs: 0 }),
    });
    const current = bot;
    await waitUntil(async () => {
      const spoken = (await current.eventLog.replay(sessionId)).filter((e) => e.type === "BOT_SPOKE");
      return spoken.some((e) => e.actualSpokenText.includes("超时"));
    }, 5_000);

    // 等待超过 1200ms 让 MCP 迟到响应真正抵达，验证被 60s 墓碑表静默吸收且零报错
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(errors).toEqual([]);
  }, 15_000);
});
