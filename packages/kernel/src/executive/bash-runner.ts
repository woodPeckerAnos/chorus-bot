/**
 * 事件化单一 `bash` 工具执行器（`EventizedBashRunner`）。
 *
 * 职责与核心设计：
 * 1. **内建 `chorus` / `chorus-mem` 子命令亚毫秒直通拦截**（零子进程开销、零 Shell 转义坑）：
 *    - `chorus-mem search '<query>' [--top-k N]`：同步调用 `MemoryColdStore` 冷库检索；
 *    - `chorus-mem chapter <id>`：同步读取 `WorkingCanvasManager` 已封存章节全文；
 *    - `chorus speak --intent <...> --facts <...> [--tone <...>] [--reply-to <...>] [--think off|on] [--yield]`：
 *      触发独立 `Talker` 流式对外发声（默认 `--think off`）并落盘 `BOT_SPOKE`，返回 `[BOT_SPOKE] <实际说出口原文>`；
 *    - `chorus job start <capability> [<json-args>]` / `status [id]` / `cancel <id>`：
 *      通过 `BackgroundJobRegistry` 异步派发外部能力，毫秒级返回 `[ASYNC_DISPATCHED #job_id]`；
 *    - `chorus interact '<json-spec>'`：挂起前端 `PendingInteraction` 卡片并立刻返回
 *      `[INTERACTION_PENDING #id]`；
 *    - 支持用 `&&` / `;` / 换行串联多个内建子命令（如 `chorus job start ... && chorus speak ... --yield`），
 *      单步即可闭合派发与安抚。
 * 2. **通用命令的 600ms 快慢双轨分流 + 协议闭合**：
 *    - 若配置了 `jobBridge.runShellCommand`，通用 bash 命令先享 600ms 同步宽限期；
 *      超时自动转入后台 `BackgroundJobRegistry` 并立即返回 `[ASYNC_DISPATCHED #job_id]`，
 *      确保 `tool_call_id` 协议对即刻闭合、绝不阻塞短消息；
 *    - 所有大输出统一经 Freehand 规范头尾截断并落盘完整临时文件。
 */
import { spawn } from "node:child_process";
import type { InteractionKind, InteractionOption } from "@chorus-bot/contracts";
import { splitBuiltinCommandSegments, tokenizeShellCommand } from "./bash-tool.js";
import { DEFAULT_TOOL_OUTPUT_MAX_CHARS, truncateMiddleAndSpill } from "./output-spill.js";
import type {
  BashCommandExecutionResult,
  ExecutiveInteractionBridge,
  ExecutiveJobBridge,
  ExecutiveLoopPhase,
  ExecutiveMemoryBridge,
  ExecutiveTalkerBridge,
  TalkerThinkMode,
} from "./types.js";

export interface EventizedBashRunnerOptions {
  readonly memoryBridge?: ExecutiveMemoryBridge;
  readonly talkerBridge?: ExecutiveTalkerBridge;
  readonly interactionBridge?: ExecutiveInteractionBridge;
  readonly jobBridge?: ExecutiveJobBridge;
  readonly toolOutputMaxChars?: number;
  readonly shellGraceMs?: number;
  readonly defaultShellTimeoutMs?: number;
  readonly workdir?: string;
  /** 可选轻量警告日志回调（默认输出到 `console.warn`），用于参数容错回退观测。 */
  readonly onWarning?: (message: string) => void;
}

export interface BashExecutionContext {
  readonly sessionId: string;
  readonly turnId: string;
  /** 当前主循环步进临时关联键（如 `step-1`），用于透传给发声队列完成气泡关联。 */
  readonly stepId?: string;
  readonly outputsDir?: string;
  readonly ambientNotes?: readonly string[];
  readonly signal?: AbortSignal;
  readonly onPhase?: (update: {
    readonly phase: ExecutiveLoopPhase;
    readonly label: string;
    readonly detail?: string;
    readonly jobId?: string;
    readonly capability?: string;
  }) => void;
}

/** 从 CLI 参数数组中解析 `--flag value`、`--flag=value` 与布尔开关以及剩余位置参数。 */
function parseCliFlags(args: readonly string[]): {
  readonly flags: ReadonlyMap<string, string[]>;
  readonly booleans: ReadonlySet<string>;
  readonly positional: readonly string[];
} {
  const flags = new Map<string, string[]>();
  const booleans = new Set<string>();
  const positional: string[] = [];

  const pushFlag = (key: string, value: string): void => {
    const list = flags.get(key) ?? [];
    list.push(value);
    flags.set(key, list);
  };

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (!token.startsWith("--") || token === "--") {
      positional.push(token);
      continue;
    }
    const body = token.slice(2);
    const eqIdx = body.indexOf("=");
    if (eqIdx >= 0) {
      pushFlag(body.slice(0, eqIdx), body.slice(eqIdx + 1));
      continue;
    }
    if (body === "yield") {
      booleans.add("yield");
      continue;
    }
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      pushFlag(body, next);
      i += 1;
    } else {
      booleans.add(body);
    }
  }

  return { flags, booleans, positional };
}

function firstFlag(flags: ReadonlyMap<string, string[]>, key: string): string | undefined {
  return flags.get(key)?.[0];
}

/**
 * 解析 `chorus speak --think <off|on>` 动态推理开关：
 * - 缺省（未传 `--think`）时严格返回 `"off"`，不输出任何警告，保障日常闲聊与安抚语秒出首字；
 * - 合法值 `"off"` / `"on"`（忽略大小写与首尾空白）原样生效；
 * - 传入非法值或仅传裸 `--think` 缺少取值时，安全回退至 `"off"` 并记录一条轻量警告，绝不抛错中断发言。
 */
function parseSpeakThinkFlag(
  flags: ReadonlyMap<string, string[]>,
  booleans: ReadonlySet<string>,
  warn: (message: string) => void,
): TalkerThinkMode {
  const rawValues = flags.get("think");
  if (rawValues === undefined) {
    if (booleans.has("think")) {
      warn(
        '[chorus speak] "--think" expects "off" or "on" (missing value); falling back to "off".',
      );
    }
    return "off";
  }
  const raw = rawValues.at(-1) ?? "";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "on") return "on";
  if (normalized === "off") return "off";
  warn(
    `[chorus speak] invalid --think value ${JSON.stringify(raw)}; expected "off" or "on", falling back to "off".`,
  );
  return "off";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 统一接管主循环 `bash` 工具调用的执行器。
 */
export class EventizedBashRunner {
  readonly #memoryBridge: ExecutiveMemoryBridge | undefined;
  readonly #talkerBridge: ExecutiveTalkerBridge | undefined;
  readonly #interactionBridge: ExecutiveInteractionBridge | undefined;
  readonly #jobBridge: ExecutiveJobBridge | undefined;
  readonly #toolOutputMaxChars: number;
  readonly #shellGraceMs: number;
  readonly #defaultShellTimeoutMs: number;
  readonly #workdir: string;
  readonly #onWarning: (message: string) => void;

  public constructor(options: EventizedBashRunnerOptions = {}) {
    this.#memoryBridge = options.memoryBridge;
    this.#talkerBridge = options.talkerBridge;
    this.#interactionBridge = options.interactionBridge;
    this.#jobBridge = options.jobBridge;
    this.#toolOutputMaxChars = Math.max(
      512,
      Math.floor(options.toolOutputMaxChars ?? DEFAULT_TOOL_OUTPUT_MAX_CHARS),
    );
    this.#shellGraceMs = Math.max(50, Math.floor(options.shellGraceMs ?? 600));
    this.#defaultShellTimeoutMs = Math.max(
      1_000,
      Math.floor(options.defaultShellTimeoutMs ?? 60_000),
    );
    this.#workdir = options.workdir ?? process.cwd();
    this.#onWarning = options.onWarning ?? ((message: string) => console.warn(message));
  }

  /** 执行单次 `bash` 工具调用，保证任何路径均返回闭合文本而不抛未捕获异常。 */
  public async execute(
    input: {
      readonly command: string;
      readonly timeoutSeconds?: number;
    },
    context: BashExecutionContext,
  ): Promise<BashCommandExecutionResult> {
    const command = input.command.trim();
    if (command.length === 0) {
      return {
        output: "[error] empty bash command",
        yielded: false,
        dispatchedJobIds: [],
      };
    }

    // 1. 优先识别纯内建 `chorus` / `chorus-mem` 命令（支持 && / ; / 换行串联）。
    const builtinSegments = splitBuiltinCommandSegments(command);
    if (builtinSegments !== null) {
      const outputs: string[] = [];
      let yielded = false;
      const spokenParts: string[] = [];
      const dispatchedJobIds: string[] = [];
      let pendingInteractionId: string | undefined;

      for (const segment of builtinSegments) {
        if (context.signal?.aborted) {
          outputs.push("[cancelled] execution aborted before segment started");
          break;
        }
        const part = await this.#runBuiltinSegment(segment, context);
        outputs.push(part.output);
        if (part.yielded) yielded = true;
        if (part.spokenText !== undefined && part.spokenText.length > 0) {
          spokenParts.push(part.spokenText);
        }
        if (part.dispatchedJobIds.length > 0) {
          dispatchedJobIds.push(...part.dispatchedJobIds);
        }
        if (part.pendingInteractionId !== undefined) {
          pendingInteractionId = part.pendingInteractionId;
        }
      }

      const combined = outputs.join("\n\n");
      const spilled = await truncateMiddleAndSpill({
        text: combined,
        maxChars: this.#toolOutputMaxChars,
        ...(context.outputsDir === undefined ? {} : { outputDir: context.outputsDir }),
        fileStem: `builtin-${Date.now()}`,
      });
      return {
        output: spilled.text,
        yielded,
        ...(spokenParts.length > 0 ? { spokenText: spokenParts.join("\n") } : {}),
        dispatchedJobIds,
        ...(pendingInteractionId === undefined ? {} : { pendingInteractionId }),
      };
    }

    // 2. 通用 Shell 命令轨道：优先走 BackgroundJobRegistry 的 600ms 快慢双轨执行。
    const timeoutMs =
      input.timeoutSeconds !== undefined &&
      Number.isFinite(input.timeoutSeconds) &&
      input.timeoutSeconds > 0
        ? Math.min(86_400_000, Math.floor(input.timeoutSeconds * 1_000))
        : this.#defaultShellTimeoutMs;

    context.onPhase?.({
      phase: "running_command",
      label: "执行命令中…",
      detail: command.slice(0, 120),
    });

    if (this.#jobBridge?.runShellCommand !== undefined) {
      const result = await this.#jobBridge.runShellCommand({
        sessionId: context.sessionId,
        command,
        timeoutMs,
        graceMs: this.#shellGraceMs,
        workdir: this.#workdir,
        ...(context.signal === undefined ? {} : { signal: context.signal }),
      });
      if (result.promoted) {
        context.onPhase?.({
          phase: "dispatching_job",
          label: `已转入后台任务 #${result.job.jobId} (shell)`,
          jobId: result.job.jobId,
          capability: result.job.capability,
        });
        return {
          output: `[ASYNC_DISPATCHED #${result.job.jobId}] Command exceeded ${this.#shellGraceMs}ms synchronous grace period and was promoted to background (timeout=${Math.round(result.job.timeoutMs / 1_000)}s). Wait for JOB_FINISHED / JOB_FAILED / JOB_TIMEOUT.`,
          yielded: false,
          dispatchedJobIds: [result.job.jobId],
        };
      }
      const spilled = await truncateMiddleAndSpill({
        text: result.output,
        maxChars: this.#toolOutputMaxChars,
        ...(context.outputsDir === undefined ? {} : { outputDir: context.outputsDir }),
        fileStem: `shell-${Date.now()}`,
      });
      const tail = `[exit ${result.exitCode}, ${(result.durationMs / 1_000).toFixed(2)}s]`;
      return {
        output: spilled.text.trim().length > 0 ? `${spilled.text.trimEnd()}\n${tail}` : tail,
        yielded: false,
        dispatchedJobIds: [],
      };
    }

    // 未挂载 BackgroundJobRegistry 时的轻量直跑兜底（用于 Phase 1 独立单测）。
    const fallback = await this.#runDirectShellFallback(command, timeoutMs, context.signal);
    const spilled = await truncateMiddleAndSpill({
      text: fallback.output,
      maxChars: this.#toolOutputMaxChars,
      ...(context.outputsDir === undefined ? {} : { outputDir: context.outputsDir }),
      fileStem: `shell-${Date.now()}`,
    });
    const tail = fallback.timedOut
      ? `[killed after ${Math.round(timeoutMs / 1_000)}s timeout]`
      : `[exit ${fallback.exitCode}, ${(fallback.durationMs / 1_000).toFixed(2)}s]`;
    return {
      output: spilled.text.trim().length > 0 ? `${spilled.text.trimEnd()}\n${tail}` : tail,
      yielded: false,
      dispatchedJobIds: [],
    };
  }

  async #runBuiltinSegment(
    segment: string,
    context: BashExecutionContext,
  ): Promise<BashCommandExecutionResult> {
    const tokens = tokenizeShellCommand(segment);
    const bin = tokens[0];
    const sub = tokens[1];
    const rest = tokens.slice(2);

    if (bin === "chorus-mem") {
      return await this.#handleMemoryCommand(sub, rest, context);
    }

    if (bin === "chorus") {
      switch (sub) {
        case "speak":
          return await this.#handleSpeakCommand(rest, context);
        case "job":
          return await this.#handleJobCommand(rest, context);
        case "interact":
          return await this.#handleInteractCommand(rest, context);
        case "mem":
          return await this.#handleMemoryCommand(rest[0], rest.slice(1), context);
        default:
          return {
            output: `[chorus] unknown subcommand: ${sub ?? "(missing)"}. Expected: speak | job | interact`,
            yielded: false,
            dispatchedJobIds: [],
          };
      }
    }

    return {
      output: `[error] unrecognized builtin command: ${segment}`,
      yielded: false,
      dispatchedJobIds: [],
    };
  }

  async #handleMemoryCommand(
    sub: string | undefined,
    args: readonly string[],
    context: BashExecutionContext,
  ): Promise<BashCommandExecutionResult> {
    if (this.#memoryBridge === undefined) {
      return {
        output: "[chorus-mem] memory bridge is not configured.",
        yielded: false,
        dispatchedJobIds: [],
      };
    }

    if (sub === "search") {
      const { flags, positional } = parseCliFlags(args);
      const query = (firstFlag(flags, "query") ?? positional.join(" ")).trim();
      if (query.length === 0) {
        return {
          output:
            "[chorus-mem search] missing query. Usage: chorus-mem search '<query>' [--top-k N]",
          yielded: false,
          dispatchedJobIds: [],
        };
      }
      const rawTopK = firstFlag(flags, "top-k") ?? firstFlag(flags, "topK");
      const parsedTopK = rawTopK !== undefined ? Number(rawTopK) : undefined;
      const topK =
        parsedTopK !== undefined && Number.isFinite(parsedTopK) && parsedTopK > 0
          ? Math.min(20, Math.floor(parsedTopK))
          : 5;

      context.onPhase?.({
        phase: "memory_search",
        label: "检索记忆中…",
        detail: query,
      });

      const res = await this.#memoryBridge.search({
        sessionId: context.sessionId,
        query,
        topK,
        ...(context.signal === undefined ? {} : { signal: context.signal }),
      });

      if (res.nodes.length === 0) {
        return {
          output: `[MEMORY_SEARCH mode=${res.mode} hits=0] No cold-store memories matched "${query}".`,
          yielded: false,
          dispatchedJobIds: [],
        };
      }

      const lines = [
        `[MEMORY_SEARCH mode=${res.mode} hits=${res.nodes.length} query=${JSON.stringify(query)}]`,
        ...res.nodes.map((node, idx) => {
          const meta = [
            `#${idx + 1}`,
            `nodeId=${node.nodeId}`,
            `createdAt=${node.createdAt}`,
            ...(node.eventTime === undefined ? [] : [`eventTime=${node.eventTime}`]),
          ].join(" | ");
          const parts = [
            `[${meta}] ${node.content}`,
            `  quote: ${node.evidenceQuote}`,
            ...(node.annotations ?? []).map(
              (ann, aIdx) => `  note#${aIdx + 1} (${ann.createdAt}): ${ann.note}`,
            ),
          ];
          return parts.join("\n");
        }),
      ];
      return {
        output: lines.join("\n"),
        yielded: false,
        dispatchedJobIds: [],
      };
    }

    if (sub === "chapter") {
      const rawId = args[0]?.replace(/^ch\.?/iu, "") ?? "";
      const chapterIndex = Number(rawId);
      if (!Number.isInteger(chapterIndex) || chapterIndex <= 0) {
        return {
          output: "[chorus-mem chapter] invalid chapter id. Usage: chorus-mem chapter <number>",
          yielded: false,
          dispatchedJobIds: [],
        };
      }

      context.onPhase?.({
        phase: "memory_search",
        label: `查阅封存章节 Ch.${chapterIndex}…`,
      });

      const chapter = await this.#memoryBridge.readChapter({
        sessionId: context.sessionId,
        chapterIndex,
      });
      if (chapter === null) {
        return {
          output: `[MEMORY_CHAPTER Ch.${chapterIndex}] Chapter not found.`,
          yielded: false,
          dispatchedJobIds: [],
        };
      }
      return {
        output: [
          `[MEMORY_CHAPTER Ch.${chapter.chapterIndex} sealedAt=${chapter.createdAt}]`,
          `summary: ${chapter.summary}`,
          "---",
          chapter.archivedMarkdown,
        ].join("\n"),
        yielded: false,
        dispatchedJobIds: [],
      };
    }

    return {
      output: `[chorus-mem] unknown subcommand: ${sub ?? "(missing)"}. Expected: search | chapter`,
      yielded: false,
      dispatchedJobIds: [],
    };
  }

  async #handleSpeakCommand(
    args: readonly string[],
    context: BashExecutionContext,
  ): Promise<BashCommandExecutionResult> {
    const { flags, booleans, positional } = parseCliFlags(args);
    const intent = (firstFlag(flags, "intent") ?? positional.join(" ")).trim();
    const factEntries = flags.get("facts") ?? flags.get("fact") ?? [];
    const facts = factEntries
      .flatMap((entry) => entry.split(/\n+/u))
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    const tone = firstFlag(flags, "tone")?.trim();
    const replyTo = firstFlag(flags, "reply-to")?.trim();
    // 动态控制独立 Talker 推理模式：默认严格 "off"，非法取值安全回退 "off" 并记轻警告。
    const think = parseSpeakThinkFlag(flags, booleans, this.#onWarning);
    const artifactUrls = (flags.get("artifact") ?? flags.get("artifact-url") ?? [])
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    const yieldAfterSpeak = booleans.has("yield");

    if (intent.length === 0 && facts.length === 0) {
      return {
        output:
          "[chorus speak] missing --intent or --facts. Usage: chorus speak --intent '<...>' --facts '<...>' [--tone '<...>'] [--reply-to '<...>'] [--think off|on] [--yield]",
        yielded: false,
        dispatchedJobIds: [],
      };
    }

    if (this.#talkerBridge === undefined) {
      const fallbackText = intent.length > 0 ? intent : facts.join(" ");
      return {
        output: `[BOT_SPOKE] ${fallbackText}`,
        yielded: yieldAfterSpeak,
        spokenText: fallbackText,
        dispatchedJobIds: [],
      };
    }

    context.onPhase?.({
      phase: "speaking",
      label: "组织回复中…",
      detail: intent.slice(0, 100),
    });

    const result = await this.#talkerBridge.speak(
      {
        sessionId: context.sessionId,
        turnId: replyTo ?? context.turnId,
        ...(context.stepId === undefined ? {} : { stepId: context.stepId }),
        intent: intent.length > 0 ? intent : "自然回应用户",
        facts,
        ...(tone === undefined || tone.length === 0 ? {} : { tone }),
        ...(replyTo === undefined || replyTo.length === 0 ? {} : { replyTo }),
        think,
        yieldAfterSpeak,
        ...(artifactUrls.length > 0 ? { artifactUrls } : {}),
        ...(context.ambientNotes !== undefined && context.ambientNotes.length > 0
          ? { ambientNotes: context.ambientNotes }
          : {}),
      },
      context.signal,
    );

    if (result.skipped === true) {
      return {
        output: "[BOT_SPOKE_SKIPPED] Speech was superseded before emitting output.",
        yielded: false,
        dispatchedJobIds: [],
      };
    }

    const prefix = result.wasInterrupted ? "[BOT_SPOKE_INTERRUPTED]" : "[BOT_SPOKE]";
    return {
      output: `${prefix} ${result.spokenText}`,
      yielded: yieldAfterSpeak,
      spokenText: result.spokenText,
      dispatchedJobIds: [],
    };
  }

  async #handleJobCommand(
    args: readonly string[],
    context: BashExecutionContext,
  ): Promise<BashCommandExecutionResult> {
    if (this.#jobBridge === undefined) {
      return {
        output: "[chorus job] background job registry is not configured.",
        yielded: false,
        dispatchedJobIds: [],
      };
    }

    const action = args[0];
    if (action === "start") {
      const capability = args[1]?.trim() ?? "";
      if (capability.length === 0) {
        return {
          output:
            "[chorus job start] missing capability. Usage: chorus job start <capability> '<json-args>'",
          yielded: false,
          dispatchedJobIds: [],
        };
      }
      const { flags, positional } = parseCliFlags(args.slice(2));
      const toolName = firstFlag(flags, "tool")?.trim();
      const rawTimeout = firstFlag(flags, "timeout-ms") ?? firstFlag(flags, "timeoutMs");
      const parsedTimeout = rawTimeout !== undefined ? Number(rawTimeout) : undefined;
      const timeoutMs =
        parsedTimeout !== undefined && Number.isFinite(parsedTimeout) && parsedTimeout > 0
          ? Math.floor(parsedTimeout)
          : undefined;

      const rawArgsText = (firstFlag(flags, "args") ?? positional.join(" ")).trim();
      let parsedArgs: Record<string, unknown> = {};
      if (rawArgsText.length > 0) {
        try {
          const decoded: unknown = JSON.parse(rawArgsText);
          parsedArgs = isRecord(decoded) ? decoded : { query: rawArgsText };
        } catch {
          // 容错：当模型传纯文本参数（如 `chorus job start realtime_search 今天金价`）时自动包装为 query 字段。
          parsedArgs = { query: rawArgsText };
        }
      }

      const started = await this.#jobBridge.startCapabilityJob({
        sessionId: context.sessionId,
        capability,
        ...(toolName === undefined || toolName.length === 0 ? {} : { toolName }),
        args: parsedArgs,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });

      if (!started.ok) {
        return {
          output: `[JOB_START_FAILED capability=${capability}] ${started.error}`,
          yielded: false,
          dispatchedJobIds: [],
        };
      }

      context.onPhase?.({
        phase: "dispatching_job",
        label: `已派发后台任务 #${started.job.jobId} (${capability})`,
        jobId: started.job.jobId,
        capability,
      });

      return {
        output: `[ASYNC_DISPATCHED #${started.job.jobId}] capability=${started.job.capability} timeout=${Math.round(started.job.timeoutMs / 1_000)}s. You will be woken by JOB_FINISHED / JOB_FAILED / JOB_TIMEOUT when it completes.`,
        yielded: false,
        dispatchedJobIds: [started.job.jobId],
      };
    }

    if (action === "status") {
      const targetId = args[1]?.trim();
      if (targetId !== undefined && targetId.length > 0) {
        const job = this.#jobBridge.getJob(targetId);
        if (job === undefined) {
          return {
            output: `[JOB_STATUS] job "${targetId}" not found.`,
            yielded: false,
            dispatchedJobIds: [],
          };
        }
        return {
          output: `[JOB_STATUS #${job.jobId}] capability=${job.capability} status=${job.status} elapsed=${job.elapsedMs}ms timeout=${job.timeoutMs}ms${job.error ? ` error=${job.error}` : ""}`,
          yielded: false,
          dispatchedJobIds: [],
        };
      }
      const jobs = this.#jobBridge.listJobs(context.sessionId);
      if (jobs.length === 0) {
        return {
          output: "[JOB_STATUS] no jobs in this session.",
          yielded: false,
          dispatchedJobIds: [],
        };
      }
      return {
        output: [
          `[JOB_STATUS count=${jobs.length}]`,
          ...jobs.map(
            (job) =>
              `- #${job.jobId} (${job.capability}) status=${job.status} elapsed=${job.elapsedMs}ms/${job.timeoutMs}ms${job.error ? ` error=${job.error}` : ""}`,
          ),
        ].join("\n"),
        yielded: false,
        dispatchedJobIds: [],
      };
    }

    if (action === "cancel") {
      const targetId = args[1]?.trim() ?? "";
      if (targetId.length === 0) {
        return {
          output: "[chorus job cancel] missing jobId. Usage: chorus job cancel <job_id>",
          yielded: false,
          dispatchedJobIds: [],
        };
      }
      const cancelled = await this.#jobBridge.cancelJob(targetId, "cancelled by executive loop");
      return {
        output: cancelled
          ? `[JOB_CANCELLED #${targetId}]`
          : `[JOB_CANCEL_SKIPPED #${targetId}] job was not running.`,
        yielded: false,
        dispatchedJobIds: [],
      };
    }

    return {
      output: `[chorus job] unknown action: ${action ?? "(missing)"}. Expected: start | status | cancel`,
      yielded: false,
      dispatchedJobIds: [],
    };
  }

  async #handleInteractCommand(
    args: readonly string[],
    context: BashExecutionContext,
  ): Promise<BashCommandExecutionResult> {
    if (this.#interactionBridge === undefined) {
      return {
        output: "[chorus interact] interaction bridge is not configured.",
        yielded: false,
        dispatchedJobIds: [],
      };
    }
    const raw = args.join(" ").trim();
    if (raw.length === 0) {
      return {
        output:
          '[chorus interact] missing JSON spec. Usage: chorus interact \'{"kind":"confirm","title":"...","prompt":"..."}\'',
        yielded: false,
        dispatchedJobIds: [],
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error: unknown) {
      return {
        output: `[chorus interact] invalid JSON spec: ${error instanceof Error ? error.message : String(error)}`,
        yielded: false,
        dispatchedJobIds: [],
      };
    }
    if (!isRecord(parsed)) {
      return {
        output: "[chorus interact] JSON spec must be an object.",
        yielded: false,
        dispatchedJobIds: [],
      };
    }

    const kind: InteractionKind =
      parsed.kind === "confirm" || parsed.kind === "select" || parsed.kind === "form"
        ? parsed.kind
        : "confirm";
    const title =
      typeof parsed.title === "string" && parsed.title.trim().length > 0
        ? parsed.title.trim()
        : "确认操作";
    const prompt =
      typeof parsed.prompt === "string" && parsed.prompt.trim().length > 0
        ? parsed.prompt.trim()
        : "请确认是否继续";
    const options = Array.isArray(parsed.options)
      ? (parsed.options as InteractionOption[])
      : undefined;
    const schema = isRecord(parsed.schema) ? parsed.schema : undefined;
    const ttlMs =
      typeof parsed.ttlMs === "number" && Number.isFinite(parsed.ttlMs) && parsed.ttlMs > 0
        ? Math.floor(parsed.ttlMs)
        : undefined;

    context.onPhase?.({
      phase: "interacting",
      label: `等待用户确认：${title}`,
    });

    const created = await this.#interactionBridge.requestInteraction({
      sessionId: context.sessionId,
      turnId: context.turnId,
      kind,
      title,
      prompt,
      ...(options === undefined ? {} : { options }),
      ...(schema === undefined ? {} : { schema }),
      ...(ttlMs === undefined ? {} : { ttlMs }),
    });

    return {
      output: `[INTERACTION_PENDING #${created.interactionId}] kind=${kind} title=${JSON.stringify(title)}. You will be woken by INTERACTION_RESOLVED once the user responds.`,
      yielded: true,
      dispatchedJobIds: [],
      pendingInteractionId: created.interactionId,
    };
  }

  async #runDirectShellFallback(
    command: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{
    readonly exitCode: number;
    readonly output: string;
    readonly durationMs: number;
    readonly timedOut: boolean;
  }> {
    const startedAt = Date.now();
    return await new Promise((resolve) => {
      const child = spawn("bash", ["-lc", command], {
        cwd: this.#workdir,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const chunks: Buffer[] = [];
      let settled = false;
      let timedOut = false;

      const killGroup = (): void => {
        if (child.pid !== undefined) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            try {
              child.kill("SIGKILL");
            } catch {
              // 进程已退出。
            }
          }
        }
      };

      const finish = (exitCode: number): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve({
          exitCode,
          output: Buffer.concat(chunks).toString("utf8"),
          durationMs: Date.now() - startedAt,
          timedOut,
        });
      };

      const onAbort = (): void => {
        killGroup();
        finish(130);
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        timedOut = true;
        killGroup();
        finish(124);
      }, timeoutMs);
      timer.unref?.();

      child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => chunks.push(chunk));
      child.on("error", (error) => {
        chunks.push(Buffer.from(`spawn error: ${error.message}\n`, "utf8"));
        finish(127);
      });
      child.on("close", (code) => {
        finish(code ?? 1);
      });
    });
  }
}
