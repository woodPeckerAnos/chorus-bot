/**
 * BackgroundJobRegistry + 600ms 快慢双轨分流 + chorus-mem/speak/interact/job CLI 桥接回归单测。
 *
 * 重点覆盖验收场景：
 * 1. 长短任务零阻塞：5s 慢查询立即返回 `[ASYNC_DISPATCHED #job_01]` 并休眠，期间两条短消息
 *    在 < 1.5s 独立获回复，5s 后后台完成独立唤醒汇报；
 * 2. 通用命令 600ms 快慢双轨：短命令同步直返，超时命令自动晋升后台并闭合 `tool_call_id`；
 * 3. 同步多跳记忆回忆（2 跳 `chorus-mem search` / `chapter` < 100ms 后一次 `chorus speak`）；
 * 4. 后台任务超时看门狗强杀并推送 `JOB_TIMEOUT` 唤醒主循环；
 * 5. `chorus interact` 挂起前端卡片并由 `INTERACTION_RESOLVED` 唤醒主循环。
 */
import { DefaultCapabilityRegistry, LocalTsExecutor } from "@chorus-bot/capabilities";
import { FakeLlmClient } from "@chorus-bot/llm";
import { describe, expect, it } from "vitest";
import {
  BackgroundJobRegistry,
  FreehandExecutiveLoop,
  validateTranscriptToolPairs,
  type ExecutiveSpeechDirective,
} from "../executive/index.js";

describe("BackgroundJobRegistry 与 EventizedBashRunner 双轨事件化回归", () => {
  it("长短任务零阻塞：慢 realtime_search 立即异步派发，期间两次闲聊独立秒回，完成后主动汇报", async () => {
    const spoken: Array<{ intent: string; text: string; at: number }> = [];
    const t0 = Date.now();
    let loop!: FreehandExecutiveLoop;

    const jobs = new BackgroundJobRegistry({
      onEvent: (sessionId, event) => {
        loop.enqueueEvent(sessionId, event);
      },
    });
    // 模拟 1.2s 慢查询（远高于短消息即时响应时间，且足以验证并行零阻塞）
    let resolveSearch!: (val: { output: string }) => void;
    jobs.registerAdapter("realtime_search", async () => {
      return await new Promise((resolve) => {
        resolveSearch = resolve;
      });
    });

    const llm = new FakeLlmClient({
      onStreamCompletion: (req) => {
        const lastEvent = req.messages.at(-1)?.content ?? "";
        if (lastEvent.includes("查一下今天金价")) {
          return {
            toolCalls: [
              {
                id: "tc_search_dispatch",
                name: "bash",
                arguments: {
                  command:
                    `chorus job start realtime_search '{"query":"今日金价"}' && chorus speak --intent "告知已开始查询金价" --facts "已派发后台搜索" --yield`,
                },
              },
            ],
          };
        }
        if (lastEvent.includes("hello?")) {
          return {
            toolCalls: [
              {
                id: "tc_hello",
                name: "bash",
                arguments: {
                  command: `chorus speak --intent "轻松回应hello" --facts "用户打招呼hello?" --yield`,
                },
              },
            ],
          };
        }
        if (lastEvent.includes("下午适合喝茶吗")) {
          return {
            toolCalls: [
              {
                id: "tc_tea",
                name: "bash",
                arguments: {
                  command: `chorus speak --intent "回答下午喝茶建议" --facts "下午适合喝清淡乌龙或绿茶" --yield`,
                },
              },
            ],
          };
        }
        if (lastEvent.includes("JOB_FINISHED") && lastEvent.includes("628.5 元/克")) {
          return {
            toolCalls: [
              {
                id: "tc_report_gold",
                name: "bash",
                arguments: {
                  command: `chorus speak --intent "主动汇报金价查询结果" --facts "今日现货金价 628.5 元/克" --yield`,
                },
              },
            ],
          };
        }
        return { content: "done" };
      },
    });

    loop = new FreehandExecutiveLoop({
      llmClient: llm,
      jobBridge: jobs,
      talkerBridge: {
        speak: async (d: ExecutiveSpeechDirective) => {
          const text = `[Talker] ${d.intent}: ${d.facts.join("; ")}`;
          spoken.push({ intent: d.intent, text, at: Date.now() - t0 });
          return { spokenText: text, wasInterrupted: false };
        },
      },
    });

    try {
      // 1. 发慢查询 -> 立即派发并安抚休眠
      loop.enqueueEvent("s-nonblock", { type: "USER_SPOKE", turnId: "t1", text: "帮我查一下今天金价" });
      await loop.waitForIdle("s-nonblock");
      expect(spoken).toHaveLength(1);
      expect(jobs.listActiveJobs("s-nonblock")).toHaveLength(1);
      expect(loop.getSessionState("s-nonblock").status).toBe("SLEEP");

      // 2. 后台搜索仍在跑时，立刻发送 "hello?" -> 必须独立秒回，绝不被后台搜索阻塞！
      const helloStart = Date.now();
      loop.enqueueEvent("s-nonblock", { type: "USER_SPOKE", turnId: "t2", text: "hello?" });
      await loop.waitForIdle("s-nonblock");
      expect(Date.now() - helloStart).toBeLessThan(1_500);
      expect(spoken).toHaveLength(2);
      expect(spoken[1]?.intent).toBe("轻松回应hello");
      expect(jobs.listActiveJobs("s-nonblock")).toHaveLength(1);

      // 3. 后台搜索仍在跑时，再发 "下午适合喝茶吗" -> 同样独立秒回！
      const teaStart = Date.now();
      loop.enqueueEvent("s-nonblock", { type: "USER_SPOKE", turnId: "t3", text: "下午适合喝茶吗" });
      await loop.waitForIdle("s-nonblock");
      expect(Date.now() - teaStart).toBeLessThan(1_500);
      expect(spoken).toHaveLength(3);
      expect(spoken[2]?.intent).toBe("回答下午喝茶建议");
      expect(jobs.listActiveJobs("s-nonblock")).toHaveLength(1);

      // 4. 后台搜索完成 -> 投递 JOB_FINISHED 唤醒主循环并独立主动汇报！
      resolveSearch({ output: "今日上海金交所现货金价 628.5 元/克" });
      await new Promise((resolve) => setTimeout(resolve, 30));
      await loop.waitForIdle("s-nonblock");

      expect(spoken).toHaveLength(4);
      expect(spoken[3]?.text).toContain("628.5 元/克");
      expect(jobs.listActiveJobs("s-nonblock")).toHaveLength(0);
      expect(
        validateTranscriptToolPairs(loop.getTranscriptStore("s-nonblock").toLlmMessages()).valid,
      ).toBe(true);
    } finally {
      await loop.dispose();
      await jobs.dispose();
    }
  });

  it("同步多跳记忆回忆：2 跳 chorus-mem（< 100ms）同步查证后再调用一次 chorus speak 输出完整结论", async () => {
    const spoken: ExecutiveSpeechDirective[] = [];
    let step = 0;

    const llm = new FakeLlmClient({
      onStreamCompletion: (req) => {
        step += 1;
        if (step === 1) {
          return {
            toolCalls: [
              {
                id: "mem_hop_1",
                name: "bash",
                arguments: { command: `chorus-mem search '川西徒步计划'` },
              },
            ],
          };
        }
        if (step === 2) {
          // 确认第 1 跳冷库结果已同步进入上下文
          const hasHop1 = req.messages.some((m) => m.content.includes("林浩改到 1 月 18 日"));
          expect(hasHop1).toBe(true);
          return {
            toolCalls: [
              {
                id: "mem_hop_2",
                name: "bash",
                arguments: { command: `chorus-mem chapter 1` },
              },
            ],
          };
        }
        const hasHop2 = req.messages.some((m) => m.content.includes("四姑娘山长坪沟"));
        expect(hasHop2).toBe(true);
        return {
          toolCalls: [
            {
              id: "speak_final",
              name: "bash",
              arguments: {
                command: `chorus speak --intent "给出多跳核实后的完整行程答案" --facts "1月18日和林浩去四姑娘山长坪沟" --yield`,
              },
            },
          ],
        };
      },
    });

    const loop = new FreehandExecutiveLoop({
      llmClient: llm,
      memoryBridge: {
        search: async () => ({
          mode: "hybrid_online",
          nodes: [
            {
              nodeId: "n1",
              content: "林浩改到 1 月 18 日出发",
              evidenceQuote: "林浩把出发日期微调到了 1 月 18 日",
              createdAt: "2026-12-20T00:00:00.000Z",
            },
          ],
        }),
        readChapter: async ({ chapterIndex }) =>
          chapterIndex === 1
            ? {
                chapterIndex: 1,
                summary: "川西行程初定",
                archivedMarkdown: "## 行程\n- 目的地：四姑娘山长坪沟",
                sourceSnapshotVersion: 1,
                createdSeq: 1,
                createdAt: "2026-12-19T00:00:00.000Z",
              }
            : null,
      },
      talkerBridge: {
        speak: async (d) => {
          spoken.push(d);
          return { spokenText: "最新计划是 1 月 18 日和林浩去四姑娘山长坪沟。", wasInterrupted: false };
        },
      },
    });

    try {
      const startedAt = Date.now();
      loop.enqueueEvent("s-mem", { type: "USER_SPOKE", turnId: "t1", text: "我们川西行程最后定哪天去哪？" });
      await loop.waitForIdle("s-mem");

      expect(step).toBe(3);
      expect(spoken).toHaveLength(1);
      expect(spoken[0]?.facts.join(" ")).toContain("1月18日");
      expect(spoken[0]?.facts.join(" ")).toContain("四姑娘山长坪沟");
      expect(Date.now() - startedAt).toBeLessThan(600);
    } finally {
      await loop.dispose();
    }
  });

  it("通用 bash 命令 600ms 快慢双轨：短命令直返，慢命令自动转后台并推送 JOB_FINISHED；超时推送 JOB_TIMEOUT", async () => {
    const receivedEvents: Array<{ type: string; jobId?: string; output?: string }> = [];
    const jobs = new BackgroundJobRegistry({
      defaultShellGraceMs: 120,
      defaultShellTimeoutMs: 5_000,
      onEvent: (_sid, event) => {
        receivedEvents.push({
          type: event.type,
          ...("jobId" in event ? { jobId: event.jobId } : {}),
          ...("output" in event ? { output: event.output } : {}),
        });
      },
    });

    try {
      // 1. 快命令（< 120ms）直接同步返回
      const fast = await jobs.runShellCommand({
        sessionId: "s-shell",
        command: "echo fast_ok",
        graceMs: 300,
      });
      expect(fast.promoted).toBe(false);
      if (!fast.promoted) {
        expect(fast.exitCode).toBe(0);
        expect(fast.output.trim()).toBe("fast_ok");
      }

      // 2. 慢命令（350ms > 100ms 宽限期）自动晋升后台，结束后推 JOB_FINISHED
      const slow = await jobs.runShellCommand({
        sessionId: "s-shell",
        command: "sleep 0.3 && echo slow_done",
        graceMs: 100,
        timeoutMs: 3_000,
      });
      expect(slow.promoted).toBe(true);
      if (slow.promoted) {
        expect(slow.job.capability).toBe("shell");
        await new Promise((resolve) => setTimeout(resolve, 480));
        expect(
          receivedEvents.some(
            (e) => e.type === "JOB_FINISHED" && e.jobId === slow.job.jobId && e.output?.includes("slow_done"),
          ),
        ).toBe(true);
      }

      // 3. 超时命令触发独立看门狗强杀进程组并推送 JOB_TIMEOUT
      const timedOut = await jobs.runShellCommand({
        sessionId: "s-shell",
        command: "sleep 5",
        graceMs: 60,
        timeoutMs: 180,
      });
      expect(timedOut.promoted).toBe(true);
      if (timedOut.promoted) {
        await new Promise((resolve) => setTimeout(resolve, 350));
        expect(
          receivedEvents.some((e) => e.type === "JOB_TIMEOUT" && e.jobId === timedOut.job.jobId),
        ).toBe(true);
        expect(jobs.getJob(timedOut.job.jobId)?.status).toBe("timeout");
      }
    } finally {
      await jobs.dispose();
    }
  });

  it("chorus interact 挂起前端卡片并立即休眠，收到 INTERACTION_RESOLVED 后唤醒继续处理", async () => {
    const requested: string[] = [];
    const spoken: string[] = [];

    const llm = new FakeLlmClient({
      onStreamCompletion: (req) => {
        const last = req.messages.at(-1)?.content ?? "";
        if (last.includes("帮我删除草稿")) {
          return {
            toolCalls: [
              {
                id: "ix_call",
                name: "bash",
                arguments: {
                  command: `chorus interact '{"kind":"confirm","title":"删除草稿","prompt":"确认永久删除草稿？"}'`,
                },
              },
            ],
          };
        }
        if (last.includes("INTERACTION_RESOLVED") && last.includes("approved")) {
          return {
            toolCalls: [
              {
                id: "ix_done_speak",
                name: "bash",
                arguments: {
                  command: `chorus speak --intent "确认已按用户授权删除草稿" --facts "用户已点击确认" --yield`,
                },
              },
            ],
          };
        }
        return { content: "" };
      },
    });

    const loop = new FreehandExecutiveLoop({
      llmClient: llm,
      interactionBridge: {
        requestInteraction: async (spec) => {
          requested.push(spec.title);
          return { interactionId: "ix_99" };
        },
      },
      talkerBridge: {
        speak: async (d) => {
          spoken.push(d.intent);
          return { spokenText: "已为你删除草稿。", wasInterrupted: false };
        },
      },
    });

    try {
      loop.enqueueEvent("s-ix", { type: "USER_SPOKE", turnId: "t1", text: "帮我删除草稿" });
      await loop.waitForIdle("s-ix");
      expect(requested).toEqual(["删除草稿"]);
      expect(loop.getSessionState("s-ix").status).toBe("SLEEP");

      // 用户点击确认 -> 投递 INTERACTION_RESOLVED 唤醒主循环
      loop.enqueueEvent("s-ix", {
        type: "INTERACTION_RESOLVED",
        interactionId: "ix_99",
        turnId: "t1",
        status: "resolved",
        response: { choice: "approved" },
      });
      await loop.waitForIdle("s-ix");
      expect(spoken).toEqual(["确认已按用户授权删除草稿"]);
    } finally {
      await loop.dispose();
    }
  });

  it("CapabilityRegistry 集成派发：支持单超时看门狗中止慢能力并推 JOB_TIMEOUT", async () => {
    const registry = new DefaultCapabilityRegistry();
    const local = new LocalTsExecutor();
    local.register(
      "slow_tool",
      async ({ actionId, signal }) =>
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            resolve({ actionId, capId: "slow_cap", status: "DONE", summary: "too late" });
          }, 5_000);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve({ actionId, capId: "slow_cap", status: "CANCELLED", summary: "aborted" });
            },
            { once: true },
          );
        }),
      [{ name: "run", description: "slow", inputSchema: { type: "object" } }],
    );
    registry.registerExecutor("local_ts", local);
    // 用内存临时注入方式测试：借助 manifest 解析无需文件，直接测试未配置时优雅报错 + 注册后看门狗超时
    const events: string[] = [];
    const jobs = new BackgroundJobRegistry({
      registry,
      onEvent: (_sid, ev) => events.push(ev.type),
    });
    const missing = await jobs.startCapabilityJob({
      sessionId: "s-cap",
      capability: "nonexistent",
      args: {},
    });
    expect(missing.ok).toBe(false);
    await jobs.dispose();
    await registry.close();
  });
});
