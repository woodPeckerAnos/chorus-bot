/**
 * Freehand 事件化常驻控制面（EventInbox / TranscriptStore / EventizedBashRunner / FreehandExecutiveLoop）单测。
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeLlmClient, LlmProviderError, type RawRequestPayloadEvent } from "@chorus-bot/llm";
import { afterEach, describe, expect, it } from "vitest";
import {
  BASH_TOOL,
  buildMediaTickets,
  EXECUTIVE_SYSTEM_PROMPT,
  EventInbox,
  formatMediaTicket,
  FreehandExecutiveLoop,
  splitBuiltinCommandSegments,
  tokenizeShellCommand,
  truncateMiddleAndSpill,
  validateTranscriptToolPairs,
  type ExecutiveLoopProgressEvent,
  type ExecutiveSpeechDirective,
} from "../executive/index.js";

describe("EventInbox / Tokenizer / OutputSpill", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("EventInbox 分配严格单调 seq 并按 FIFO 排空", () => {
    const inbox = new EventInbox({ sessionId: "s-inbox" });
    const e1 = inbox.enqueue({ type: "USER_SPOKE", turnId: "t1", text: "第一句" });
    const e2 = inbox.enqueue({
      type: "JOB_FINISHED",
      jobId: "job_01",
      capability: "realtime_search",
      exitCode: 0,
      output: "金价 620",
      durationMs: 1200,
    });
    expect(e1.seq).toBe(1);
    expect(e2.seq).toBe(2);
    expect(inbox.size()).toBe(2);

    const drained = inbox.drain();
    expect(drained.map((e) => e.seq)).toEqual([1, 2]);
    expect(inbox.isEmpty()).toBe(true);
    expect(inbox.lastSeq()).toBe(2);
  });

  it("tokenizeShellCommand 与 splitBuiltinCommandSegments 正确处理引号、转义与链式内建指令", () => {
    const cmd = `chorus job start realtime_search '{"query":"今日金价"}' && chorus speak --intent "告知查询中" --facts '已启动 #job_01' --yield`;
    const segments = splitBuiltinCommandSegments(cmd);
    expect(segments).toHaveLength(2);
    expect(tokenizeShellCommand(segments![0]!)).toEqual([
      "chorus",
      "job",
      "start",
      "realtime_search",
      '{"query":"今日金价"}',
    ]);
    expect(tokenizeShellCommand(segments![1]!)).toEqual([
      "chorus",
      "speak",
      "--intent",
      "告知查询中",
      "--facts",
      "已启动 #job_01",
      "--yield",
    ]);
    // 含管道符或非内建命令必须返回 null 走通用 shell 轨道
    expect(splitBuiltinCommandSegments("echo hello | wc -l")).toBeNull();
    expect(splitBuiltinCommandSegments("ls -la")).toBeNull();
  });

  it("truncateMiddleAndSpill 对超长输出执行头尾截断并落盘完整原文，媒体票根紧凑确定", async () => {
    const dir = await mkdtemp(join(tmpdir(), "chorus-spill-"));
    tempDirs.push(dir);
    const longText = `HEAD_START_${"X".repeat(2000)}_TAIL_END`;
    const res = await truncateMiddleAndSpill({
      text: longText,
      maxChars: 400,
      outputDir: dir,
      fileStem: "test-out",
    });

    expect(res.truncated).toBe(true);
    expect(res.fullOutputPath).toBeDefined();
    expect(res.text).toContain("HEAD_START_");
    expect(res.text).toContain("_TAIL_END");
    expect(res.text).toContain(res.fullOutputPath!);
    expect(await readFile(res.fullOutputPath!, "utf8")).toBe(longText);

    const tickets = buildMediaTickets([
      {
        type: "media",
        kind: "image",
        assetId: "img-42",
        mimeType: "image/png",
        fastSummary: "一张猫图",
      },
    ]);
    expect(tickets).toHaveLength(1);
    expect(formatMediaTicket(tickets[0]!)).toContain("assetId=img-42");
    expect(formatMediaTicket(tickets[0]!)).toContain("一张猫图");
  });
});

describe("FreehandExecutiveLoop 唤醒-步进-休眠与防死循环/零空转优化", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("执行完 chorus speak --yield 且收件箱为空时直接休眠（零多余确认 LLM 调用），并持久化 append-only transcript.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "chorus-exec-"));
    tempDirs.push(dir);
    const rawPayloads: RawRequestPayloadEvent[] = [];
    const spokenDirectives: ExecutiveSpeechDirective[] = [];
    const progressEvents: ExecutiveLoopProgressEvent[] = [];

    const llm = new FakeLlmClient({
      onRawRequestPayload: (e) => rawPayloads.push(e),
      streamCompletion: [
        {
          reasoningContent: "用户打招呼，直接让 Talker 友好回复并 yield。",
          toolCalls: [
            {
              id: "call_speak_1",
              name: "bash",
              arguments: {
                command: `chorus speak --intent "热情自然回应问候" --facts "用户发来你好" --yield`,
              },
            },
          ],
          usage: { inputTokens: 800, outputTokens: 40, totalTokens: 840, cachedPromptTokens: 640 },
        },
      ],
    });

    const loop = new FreehandExecutiveLoop({
      llmClient: llm,
      talkerBridge: {
        speak: async (directive) => {
          spokenDirectives.push(directive);
          return { spokenText: "嗨！今天过得怎么样？", wasInterrupted: false };
        },
      },
      config: { dataDirectory: dir, maxStepsPerWake: 8 },
      onProgress: (e) => progressEvents.push(e),
    });

    try {
      loop.enqueueEvent("sess-yield", { type: "USER_SPOKE", turnId: "t1", text: "你好呀" });
      await loop.waitForIdle("sess-yield");

      // 关键断言：执行完 --yield 后立刻休眠，只发生 1 次 LLM 调用！
      expect(llm.completionRequests).toHaveLength(1);
      expect(spokenDirectives).toHaveLength(1);
      expect(spokenDirectives[0]?.intent).toBe("热情自然回应问候");
      expect(loop.getSessionState("sess-yield").status).toBe("SLEEP");
      expect(loop.getSessionState("sess-yield").cacheHitRate).toBeCloseTo(0.8, 4);

      // 仅暴露唯一 bash 工具且携带会话级缓存亲和头
      expect(rawPayloads[0]?.tools).toHaveLength(1);
      expect(rawPayloads[0]?.tools[0]?.["function"]).toMatchObject({ name: BASH_TOOL.name });
      expect(rawPayloads[0]?.headers?.["prompt_cache_key"]).toBeTruthy();
      expect(rawPayloads[0]?.headers?.["session_id"]).toBeTruthy();

      // 验证 transcript.json 已原子落盘且记录了 [BOT_SPOKE] 原文与 Meter 行
      const store = loop.getTranscriptStore("sess-yield");
      const rawDisk = await readFile(store.transcriptPath!, "utf8");
      expect(rawDisk).toContain("[BOT_SPOKE] 嗨！今天过得怎么样？");
      expect(rawDisk).toContain("[meter] step 1");
      expect(validateTranscriptToolPairs(store.toLlmMessages()).valid).toBe(true);

      // 验证实时阶段事件包含 thinking -> speaking -> sleeping
      expect(progressEvents.some((e) => e.phase === "thinking")).toBe(true);
      expect(progressEvents.some((e) => e.phase === "speaking")).toBe(true);
      expect(progressEvents.at(-1)?.phase).toBe("sleeping");

      // 验证严禁采纳外部/模型对 transcript.json 的篡改（历史保持 append-only）
      const itemsBeforeTamper = store.items.length;
      await writeFile(store.transcriptPath!, JSON.stringify({ version: 1, items: [] }), "utf8");
      llm.enqueueStreamCompletion({
        content: "",
        toolCalls: [
          {
            id: "call_speak_2",
            name: "bash",
            arguments: { command: `chorus speak --intent "继续对话" --facts "第二句" --yield` },
          },
        ],
      });
      loop.enqueueEvent("sess-yield", { type: "USER_SPOKE", turnId: "t2", text: "第二句" });
      await loop.waitForIdle("sess-yield");
      expect(store.items.length).toBeGreaterThan(itemsBeforeTamper);
    } finally {
      await loop.dispose();
    }
  });

  it("发言期间若新用户消息到达 EventInbox，主循环不休眠而是立即继续下一步排空处理", async () => {
    const spokenTexts: string[] = [];
    let loopRef!: FreehandExecutiveLoop;

    const llm = new FakeLlmClient({
      streamCompletion: [
        {
          toolCalls: [
            {
              id: "c1",
              name: "bash",
              arguments: { command: `chorus speak --intent "回第一句" --facts "一" --yield` },
            },
          ],
        },
        {
          toolCalls: [
            {
              id: "c2",
              name: "bash",
              arguments: { command: `chorus speak --intent "回第二句" --facts "二" --yield` },
            },
          ],
        },
      ],
    });

    let speakCount = 0;
    loopRef = new FreehandExecutiveLoop({
      llmClient: llm,
      talkerBridge: {
        speak: async (d) => {
          speakCount += 1;
          if (speakCount === 1) {
            // 模拟第一句发言中途用户立刻补发第二句
            loopRef.enqueueEvent("sess-cont", {
              type: "USER_SPOKE",
              turnId: "t2",
              text: "补充一句",
            });
          }
          const text = `回复:${d.intent}`;
          spokenTexts.push(text);
          return { spokenText: text, wasInterrupted: false };
        },
      },
    });

    try {
      loopRef.enqueueEvent("sess-cont", { type: "USER_SPOKE", turnId: "t1", text: "第一句" });
      await loopRef.waitForIdle("sess-cont");
      expect(llm.completionRequests).toHaveLength(2);
      expect(spokenTexts).toEqual(["回复:回第一句", "回复:回第二句"]);
      expect(loopRef.getSessionState("sess-cont").status).toBe("SLEEP");
    } finally {
      await loopRef.dispose();
    }
  });

  it("Ring 0 防死循环护栏：单次唤醒超过 maxStepsPerWake 强制注入收敛提示并休眠", async () => {
    let calls = 0;
    const llm = new FakeLlmClient({
      onStreamCompletion: () => {
        calls += 1;
        return {
          toolCalls: [
            {
              id: `loop_${calls}`,
              name: "bash",
              arguments: { command: "chorus job status" },
            },
          ],
        };
      },
    });

    const loop = new FreehandExecutiveLoop({
      llmClient: llm,
      config: { maxStepsPerWake: 3 },
    });

    try {
      loop.enqueueEvent("sess-guard", { type: "USER_SPOKE", turnId: "t1", text: "一直查" });
      await loop.waitForIdle("sess-guard");
      expect(calls).toBe(3);
      expect(loop.getSessionState("sess-guard").status).toBe("SLEEP");
      const lastMsg = loop.getTranscriptStore("sess-guard").items.at(-1)?.message.content ?? "";
      expect(lastMsg).toContain("maxStepsPerWake=3");
    } finally {
      await loop.dispose();
    }
  });

  it("遇到 HTTP 413 上下文溢出时自动执行紧急原子组压缩兜底并成功重试", async () => {
    let attempts = 0;
    const llm = new FakeLlmClient({
      onStreamCompletion: () => {
        attempts += 1;
        if (attempts === 1) {
          throw new LlmProviderError("Request too large", {
            status: 413,
            responseBody: '{"error":{"message":"context_length_exceeded"}}',
          });
        }
        return {
          toolCalls: [
            {
              id: "c_after_413",
              name: "bash",
              arguments: { command: `chorus speak --intent "恢复回复" --facts "已恢复" --yield` },
            },
          ],
        };
      },
    });

    const loop = new FreehandExecutiveLoop({
      llmClient: llm,
      config: { emergencyCompactKeepTokens: 10 },
      talkerBridge: {
        speak: async () => ({ spokenText: "压缩后正常回复", wasInterrupted: false }),
      },
    });

    try {
      // 预置多条历史原子组，使 413 紧急兜底有可压缩空间
      const store = loop.getTranscriptStore("sess-413");
      store.ensureEpochHeader("[EPOCH #0 HEADER]");
      store.append([
        { kind: "event_batch", groupId: "g1", message: { role: "user", content: "A".repeat(400) } },
        {
          kind: "assistant_step",
          groupId: "g2",
          message: {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "old_tc", name: "bash", arguments: { command: "echo hi" } }],
          },
        },
        {
          kind: "tool_result",
          groupId: "g2",
          message: { role: "tool", toolCallId: "old_tc", content: "B".repeat(400) },
        },
      ]);

      loop.enqueueEvent("sess-413", { type: "USER_SPOKE", turnId: "t_now", text: "最新问题" });
      await loop.waitForIdle("sess-413");

      expect(attempts).toBe(2);
      expect(validateTranscriptToolPairs(store.toLlmMessages()).valid).toBe(true);
      expect(store.items.some((it) => it.kind === "compaction_summary")).toBe(true);
    } finally {
      await loop.dispose();
    }
  });

  it("chorus speak --think 参数解析覆盖缺省 off、显式 off/on、非法值回退并告警，且严守 ExecutiveLoop 与变体 A 热缓存契约不变", async () => {
    const rawPayloads: RawRequestPayloadEvent[] = [];
    const spokenDirectives: ExecutiveSpeechDirective[] = [];
    const warnings: string[] = [];

    const llm = new FakeLlmClient({
      onRawRequestPayload: (e) => rawPayloads.push(e),
      streamCompletion: [
        {
          toolCalls: [
            {
              id: "call_default_off",
              name: "bash",
              arguments: {
                command: `chorus speak --intent "日常问候" --facts "你好" --yield`,
              },
            },
          ],
        },
        {
          toolCalls: [
            {
              id: "call_explicit_off",
              name: "bash",
              arguments: {
                command: `chorus speak --intent "简短确认" --facts "已派发 #job_01" --think off --yield`,
              },
            },
          ],
        },
        {
          toolCalls: [
            {
              id: "call_explicit_on",
              name: "bash",
              arguments: {
                command: `chorus speak --intent "复杂权衡长回复" --facts "多维分析结果" --think=on --yield`,
              },
            },
          ],
        },
        {
          toolCalls: [
            {
              id: "call_invalid_value",
              name: "bash",
              arguments: {
                command: `chorus speak --intent "非法取值兜底" --facts "正常发言" --think deep --yield`,
              },
            },
          ],
        },
        {
          toolCalls: [
            {
              id: "call_missing_value",
              name: "bash",
              arguments: {
                command: `chorus speak --intent "裸参数兜底" --facts "正常发言2" --think --yield`,
              },
            },
          ],
        },
      ],
    });

    const loop = new FreehandExecutiveLoop({
      llmClient: llm,
      talkerBridge: {
        speak: async (directive) => {
          spokenDirectives.push(directive);
          return {
            spokenText: `spoke:${directive.intent}:${directive.think}`,
            wasInterrupted: false,
          };
        },
      },
      onWarning: (msg) => warnings.push(msg),
    });

    try {
      for (let i = 1; i <= 5; i += 1) {
        loop.enqueueEvent("sess-think", { type: "USER_SPOKE", turnId: `t${i}`, text: `消息${i}` });
        await loop.waitForIdle("sess-think");
      }

      // 1. 缺省 off、显式 off、显式 on、非法值回退 off、裸 --think 回退 off（均不抛错中断发言）
      expect(spokenDirectives.map((d) => d.think)).toEqual(["off", "off", "on", "off", "off"]);
      expect(
        spokenDirectives.every((d) => typeof d.stepId === "string" && d.stepId.startsWith("step-")),
      ).toBe(true);
      expect(warnings).toHaveLength(2);
      expect(warnings[0]).toContain("deep");
      expect(warnings[0]).toContain('falling back to "off"');
      expect(warnings[1]).toContain("missing value");

      // 2. 严守热缓存红线：ExecutiveLoop 自身始终保持 disableReasoning=false，且变体 A Fork 前缀完全不受影响
      expect(loop.disableReasoning).toBe(false);
      expect(rawPayloads).toHaveLength(5);
      for (const payload of rawPayloads) {
        expect(payload.disableReasoning).toBe(false);
        expect(payload.tools).toHaveLength(1);
        expect(payload.tools[0]?.["function"]).toMatchObject({ name: BASH_TOOL.name });
      }
      const forkPrefix = loop.buildForkStablePrefix("sess-think");
      expect(forkPrefix.disableReasoning).toBe(false);
      expect(forkPrefix.tools).toEqual([BASH_TOOL]);
      expect(forkPrefix.cacheableSystemPrefix).toBe(EXECUTIVE_SYSTEM_PROMPT);

      // 3. 系统提示词与 BASH_TOOL 描述已同步补充 --think off|on 与简短安抚准则
      expect(BASH_TOOL.description).toContain("--think off|on");
      expect(EXECUTIVE_SYSTEM_PROMPT).toContain("--think off|on");
      expect(EXECUTIVE_SYSTEM_PROMPT).toContain("--think off");
      expect(EXECUTIVE_SYSTEM_PROMPT).toContain("--think on");
      expect(EXECUTIVE_SYSTEM_PROMPT).toContain("1 to 2 sentences");
    } finally {
      await loop.dispose();
    }
  });
});
