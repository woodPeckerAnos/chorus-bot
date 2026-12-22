/**
 * 会话级后台任务注册表与 600ms 快慢双轨异步派发引擎（`BackgroundJobRegistry`）。
 *
 * 核心工程能力与不变量：
 * 1. **统一清晰的单超时预算**：每个后台任务仅受单一 `timeoutMs` 看门狗与专属 `EffectScope` 约束，
 *    杜绝旧版嵌套重试导致的总耗时倒挂；超时触发 `AbortSignal` 取消在途 MCP 请求（联动 60s 墓碑表）
 *    并强杀 shell 进程组，同时向 `EventInbox` 投递 `JOB_TIMEOUT` 唤醒主循环；
 * 2. **600ms 快慢双轨执行（通用 bash 命令）**：
 *    - 同步宽限期 `graceMs`（默认 600ms）内结束的命令直接同步返回真实 `{ exitCode, output }`；
 *    - 超过 `graceMs` 仍在运行的命令自动晋升为后台任务 `#job_XX` 并立即返回 `{ promoted: true, job }`，
 *      供 `EventizedBashRunner` 立刻向 `transcript.json` 写入 `[ASYNC_DISPATCHED #job_XX]` 闭合 `tool_call_id`；
 * 3. **多能力覆盖与长任务扩展口**：直接复用 `CapabilityRegistry` 派发 `realtime_search` / `web_fetch` /
 *    `creative_image_gen` 等 MCP/本地能力，同时提供 `registerAdapter` 预留 `pi` / `dsh` 等外部长任务接口；
 * 4. **大输出头尾截断落盘与产物转存**：后台结果统一经 Freehand `truncateMiddleAndSpill` 截断落盘，
 *    二进制产物经 `ArtifactStore` 固化为短 URL，绝不撑爆事件流与主循环上下文。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import type { CapabilityRegistry } from "@chorus-bot/capabilities";
import { EffectScope, type WorkerStepUpdate } from "@chorus-bot/contracts";
import type { ArtifactStore } from "@chorus-bot/store";
import { DEFAULT_TOOL_OUTPUT_MAX_CHARS, truncateMiddleAndSpill } from "./output-spill.js";
import type {
  BackgroundJobSnapshot,
  BackgroundJobStatus,
  ExecutiveJobBridge,
  InboxEventInput,
} from "./types.js";

/** 外部长任务（如 `pi` / `dsh`）的可插拔自定义执行适配器签名。 */
export type CustomLongJobAdapter = (input: {
  readonly jobId: string;
  readonly sessionId: string;
  readonly capability: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
  readonly onProgress: (summary: string) => void;
}) => Promise<{
  readonly exitCode?: number;
  readonly output: string;
  readonly artifactUrls?: readonly string[];
}>;

export interface BackgroundJobRegistryOptions {
  readonly registry?: CapabilityRegistry;
  readonly artifactStore?: ArtifactStore;
  readonly parentScope?: EffectScope;
  /** 超长输出落盘根目录；提供时写入 `<dataDirectory>/sessions/<safeId>/outputs/`。 */
  readonly dataDirectory?: string;
  readonly toolOutputMaxChars?: number;
  readonly defaultShellGraceMs?: number;
  readonly defaultShellTimeoutMs?: number;
  readonly defaultCapabilityTimeoutMs?: number;
  /** 后台任务产生进度/完成/失败/超时事件时投递给对应会话的 `EventInbox`。 */
  readonly onEvent: (sessionId: string, event: InboxEventInput) => void;
  /** 任意任务新增/状态变更时触发，供 Web SSE 实时刷新 Inspector `Background Jobs`。 */
  readonly onJobsChanged?: (sessionId: string, jobs: readonly BackgroundJobSnapshot[]) => void;
  readonly now?: () => number;
}

interface MutableJobRecord {
  readonly jobId: string;
  readonly sessionId: string;
  readonly capability: string;
  readonly commandSummary: string;
  readonly startedAtMs: number;
  readonly startedAtIso: string;
  readonly timeoutMs: number;
  readonly scope: EffectScope;
  readonly controller: AbortController;
  status: BackgroundJobStatus;
  settledAtMs?: number;
  settledAtIso?: string;
  exitCode?: number;
  error?: string;
  fullOutputPath?: string;
  childProcess?: ChildProcess;
  terminal: boolean;
}

const MAX_RETAINED_SETTLED_JOBS_PER_SESSION = 30;
const PROGRESS_THROTTLE_MS = 1_500;
const SHELL_KILL_GRACE_MS = 300;

/**
 * 强杀整个独立进程组（`detached: true` 子进程）：先发 SIGTERM，短宽限后仍存活则升级 SIGKILL。
 */
function killProcessGroup(child: ChildProcess | undefined): void {
  const pid = child?.pid;
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      child?.kill("SIGTERM");
    } catch {
      return;
    }
  }
  const escalate = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        child?.kill("SIGKILL");
      } catch {
        // 进程已退出。
      }
    }
  }, SHELL_KILL_GRACE_MS);
  escalate.unref?.();
}

function summarizeCapabilityOutput(update: WorkerStepUpdate): string {
  const sections: string[] = [];
  if (update.summary.trim().length > 0) {
    sections.push(update.summary.trim());
  }
  if (update.rawPayload !== undefined && Object.keys(update.rawPayload).length > 0) {
    // 保留结构化载荷正文（如搜索结果条目、网页正文、价格字段），便于主循环精确提炼事实。
    try {
      const json = JSON.stringify(update.rawPayload);
      if (json !== "{}" && json !== undefined) {
        sections.push(`rawPayload=${json}`);
      }
    } catch {
      // 忽略不可序列化载荷。
    }
  }
  return sections.join("\n") || `Capability ${update.capId} completed.`;
}

function extractArtifactUrls(rawPayload: Readonly<Record<string, unknown>> | undefined): string[] {
  if (rawPayload === undefined) return [];
  const urls: string[] = [];
  const single = rawPayload["artifactUrl"];
  if (typeof single === "string" && single.trim().length > 0) {
    urls.push(single.trim());
  }
  const multi = rawPayload["artifactUrls"];
  if (Array.isArray(multi)) {
    for (const item of multi) {
      if (typeof item === "string" && item.trim().length > 0 && !urls.includes(item.trim())) {
        urls.push(item.trim());
      }
    }
  }
  return urls;
}

/**
 * 会话级后台任务注册表与双轨调度器。
 */
export class BackgroundJobRegistry implements ExecutiveJobBridge {
  readonly #registry: CapabilityRegistry | undefined;
  readonly #artifactStore: ArtifactStore | undefined;
  readonly #scope: EffectScope;
  readonly #dataDirectory: string | undefined;
  readonly #toolOutputMaxChars: number;
  readonly #defaultShellGraceMs: number;
  readonly #defaultShellTimeoutMs: number;
  readonly #defaultCapabilityTimeoutMs: number;
  readonly #onEvent: BackgroundJobRegistryOptions["onEvent"];
  readonly #onJobsChanged: BackgroundJobRegistryOptions["onJobsChanged"];
  readonly #now: () => number;

  readonly #adapters = new Map<string, CustomLongJobAdapter>();
  readonly #jobsById = new Map<string, MutableJobRecord>();
  readonly #jobOrderBySession = new Map<string, string[]>();
  #seq = 0;

  public constructor(options: BackgroundJobRegistryOptions) {
    this.#registry = options.registry;
    this.#artifactStore = options.artifactStore;
    this.#scope =
      options.parentScope?.fork("background-jobs") ?? new EffectScope("background-jobs");
    this.#dataDirectory = options.dataDirectory;
    this.#toolOutputMaxChars = Math.max(
      512,
      Math.floor(options.toolOutputMaxChars ?? DEFAULT_TOOL_OUTPUT_MAX_CHARS),
    );
    this.#defaultShellGraceMs = Math.max(50, Math.floor(options.defaultShellGraceMs ?? 600));
    this.#defaultShellTimeoutMs = Math.max(
      500,
      Math.floor(options.defaultShellTimeoutMs ?? 60_000),
    );
    this.#defaultCapabilityTimeoutMs = Math.max(
      500,
      Math.floor(options.defaultCapabilityTimeoutMs ?? 30_000),
    );
    this.#onEvent = options.onEvent;
    this.#onJobsChanged = options.onJobsChanged;
    this.#now = options.now ?? (() => Date.now());

    this.#scope.onDispose("cancel-all-background-jobs", async () => {
      const running = [...this.#jobsById.values()].filter((job) => !job.terminal);
      await Promise.all(
        running.map((job) => this.cancelJob(job.jobId, "background job registry disposed")),
      );
    });
  }

  public get scope(): EffectScope {
    return this.#scope;
  }

  /** 注册外部长任务适配器（如 `pi`、`dsh`），优先级高于默认 CapabilityRegistry。 */
  public registerAdapter(capability: string, adapter: CustomLongJobAdapter): this {
    this.#adapters.set(capability, adapter);
    return this;
  }

  /**
   * 异步派发外部能力（MCP/本地能力或已注册自定义长任务），毫秒级登记并返回 `[ASYNC_DISPATCHED]` 快照。
   */
  public async startCapabilityJob(input: {
    readonly sessionId: string;
    readonly capability: string;
    readonly toolName?: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly timeoutMs?: number;
  }): Promise<
    | { readonly ok: true; readonly job: BackgroundJobSnapshot }
    | { readonly ok: false; readonly error: string }
  > {
    if (this.#scope.signal.aborted) {
      return { ok: false, error: "BackgroundJobRegistry is disposed." };
    }

    // 1. 自定义长任务适配器路径（例如预留的 pi / dsh 代理）
    const customAdapter = this.#adapters.get(input.capability);
    if (customAdapter !== undefined) {
      const timeoutMs = Math.max(
        500,
        Math.floor(input.timeoutMs ?? this.#defaultCapabilityTimeoutMs),
      );
      const record = this.#createJobRecord({
        sessionId: input.sessionId,
        capability: input.capability,
        commandSummary: `${input.capability} ${JSON.stringify(input.args).slice(0, 100)}`,
        timeoutMs,
      });
      this.#armWatchdog(record);
      this.#notifyJobsChanged(input.sessionId);

      void this.#runCustomAdapter(record, customAdapter, input.args);
      return { ok: true, job: this.#toSnapshot(record) };
    }

    // 2. 标准 CapabilityRegistry 路径（覆盖 realtime_search / web_fetch / creative_image_gen 等）
    if (this.#registry === undefined) {
      return {
        ok: false,
        error: `Capability "${input.capability}" is unavailable: no capability registry configured.`,
      };
    }
    if (!this.#registry.hasCapability(input.capability)) {
      return {
        ok: false,
        error: `Capability "${input.capability}" is currently unavailable, disabled, or degraded.`,
      };
    }

    const spec = this.#registry.getSpec(input.capability);
    const executor = this.#registry.getExecutor(input.capability);
    const allowedTools = spec.transport.allowedTools;
    const toolName =
      input.toolName !== undefined && allowedTools.includes(input.toolName)
        ? input.toolName
        : allowedTools[0];
    if (toolName === undefined) {
      return {
        ok: false,
        error: `Capability "${input.capability}" has no allowed tools configured.`,
      };
    }

    // 单一清晰超时预算：杜绝旧架构多次重试叠加超出外层看门狗的倒挂问题。
    const timeoutMs = Math.max(
      500,
      Math.floor(input.timeoutMs ?? spec.executionPolicy.timeoutMs),
    );
    const record = this.#createJobRecord({
      sessionId: input.sessionId,
      capability: input.capability,
      commandSummary: `${input.capability}:${toolName} ${JSON.stringify(input.args).slice(0, 100)}`,
      timeoutMs,
    });
    this.#armWatchdog(record);
    this.#notifyJobsChanged(input.sessionId);

    void this.#runCapabilityExecutor(record, spec, executor, toolName, input.args);
    return { ok: true, job: this.#toSnapshot(record) };
  }

  /**
   * 通用 bash 命令的 **600ms 快慢双轨分流** 执行器：
   * - `<= graceMs` 内结束：同步直接返回 `{ promoted: false, exitCode, output, ... }`；
   * - `> graceMs` 仍在运行：立即晋升为受 `EffectScope` 与独立看门狗托管的后台任务 `#job_XX`，
   *   返回 `{ promoted: true, job }` 闭合当前 `tool_call_id`；后续结束/失败/超时经 `EventInbox` 唤醒主循环。
   */
  public async runShellCommand(input: {
    readonly sessionId: string;
    readonly command: string;
    readonly timeoutMs?: number;
    readonly graceMs?: number;
    readonly workdir?: string;
    readonly signal?: AbortSignal;
  }): Promise<
    | {
        readonly promoted: false;
        readonly exitCode: number;
        readonly output: string;
        readonly fullOutputPath?: string;
        readonly durationMs: number;
      }
    | {
        readonly promoted: true;
        readonly job: BackgroundJobSnapshot;
      }
  > {
    const graceMs = Math.max(20, Math.floor(input.graceMs ?? this.#defaultShellGraceMs));
    const timeoutMs = Math.max(
      graceMs + 50,
      Math.floor(input.timeoutMs ?? this.#defaultShellTimeoutMs),
    );
    const startedAtMs = this.#now();

    const child = spawn("bash", ["-lc", input.command], {
      cwd: input.workdir ?? process.cwd(),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const chunks: Buffer[] = [];
    let spawnError: Error | undefined;
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", (err) => {
      spawnError = err;
    });

    let exited = false;
    let exitCode = 1;
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    child.on("close", (code) => {
      exited = true;
      exitCode = code ?? (spawnError !== undefined ? 127 : 1);
      resolveExit();
    });

    // 若调用方在宽限期内取消，直接强杀进程组。
    const onCallerAbort = (): void => {
      killProcessGroup(child);
    };
    input.signal?.addEventListener("abort", onCallerAbort, { once: true });

    // 快慢双轨竞速：等待子进程在 600ms 宽限期内退出，或宽限期到期转入后台。
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const gracePromise = new Promise<"grace_expired">((resolve) => {
      graceTimer = setTimeout(() => resolve("grace_expired"), graceMs);
      graceTimer.unref?.();
    });

    const raceOutcome = await Promise.race([
      exitPromise.then(() => "exited" as const),
      gracePromise,
    ]);
    if (graceTimer !== undefined) clearTimeout(graceTimer);
    input.signal?.removeEventListener("abort", onCallerAbort);

    if (raceOutcome === "exited" || exited) {
      const durationMs = Math.max(0, this.#now() - startedAtMs);
      const rawOutput =
        spawnError !== undefined
          ? `${Buffer.concat(chunks).toString("utf8")}\nspawn error: ${spawnError.message}`.trim()
          : Buffer.concat(chunks).toString("utf8");
      const spilled = await truncateMiddleAndSpill({
        text: rawOutput,
        maxChars: this.#toolOutputMaxChars,
        ...(this.#outputsDirFor(input.sessionId) === undefined
          ? {}
          : { outputDir: this.#outputsDirFor(input.sessionId)! }),
        fileStem: `shell-fast-${Date.now()}`,
      });
      return {
        promoted: false,
        exitCode,
        output: spilled.text,
        ...(spilled.fullOutputPath === undefined ? {} : { fullOutputPath: spilled.fullOutputPath }),
        durationMs,
      };
    }

    // 超过 600ms 宽限期：晋升为受 EffectScope 托管的后台任务并立即闭合协议对。
    const remainingTimeoutMs = Math.max(200, timeoutMs - (this.#now() - startedAtMs));
    const record = this.#createJobRecord({
      sessionId: input.sessionId,
      capability: "shell",
      commandSummary: input.command.slice(0, 120),
      timeoutMs,
      startedAtMs,
    });
    record.childProcess = child;
    record.scope.onDispose("kill-shell-process-group", () => {
      killProcessGroup(record.childProcess);
    });

    // 独立看门狗超时：到期强杀进程组并推送 JOB_TIMEOUT（带截断后的部分输出）。
    record.scope.setTimeout(
      "shell-job-watchdog",
      () => {
        if (record.terminal) return;
        const partial = Buffer.concat(chunks).toString("utf8");
        void this.#settleTimeout(record, partial);
      },
      remainingTimeoutMs,
    );
    this.#notifyJobsChanged(input.sessionId);

    // 后台等待子进程退出并投递 JOB_FINISHED / JOB_FAILED。
    void exitPromise.then(async () => {
      if (record.terminal) return;
      const rawOutput =
        spawnError !== undefined
          ? `${Buffer.concat(chunks).toString("utf8")}\nspawn error: ${spawnError.message}`.trim()
          : Buffer.concat(chunks).toString("utf8");
      const spilled = await truncateMiddleAndSpill({
        text: rawOutput,
        maxChars: this.#toolOutputMaxChars,
        ...(this.#outputsDirFor(record.sessionId) === undefined
          ? {}
          : { outputDir: this.#outputsDirFor(record.sessionId)! }),
        fileStem: `${record.jobId}-shell`,
      });
      if (record.terminal) return;

      if (exitCode === 0 && spawnError === undefined) {
        await this.#settleFinished(record, {
          exitCode: 0,
          output: spilled.text,
          ...(spilled.fullOutputPath === undefined
            ? {}
            : { fullOutputPath: spilled.fullOutputPath }),
        });
      } else {
        await this.#settleFailed(record, {
          error:
            spilled.text.trim().length > 0
              ? spilled.text.trim()
              : (spawnError?.message ?? `Shell command exited with code ${exitCode}`),
          exitCode,
        });
      }
    });

    return { promoted: true, job: this.#toSnapshot(record) };
  }

  /** 手动取消一个运行中的后台任务（供 `chorus job cancel` 与前端 Abort 按钮共用）。 */
  public async cancelJob(jobId: string, reason: string): Promise<boolean> {
    const record = this.#jobsById.get(jobId);
    if (record === undefined || record.terminal) {
      return false;
    }
    record.terminal = true;
    record.status = "cancelled";
    record.error = reason;
    record.settledAtMs = this.#now();
    record.settledAtIso = new Date(record.settledAtMs).toISOString();
    record.controller.abort(reason);
    killProcessGroup(record.childProcess);
    await record.scope.dispose(reason);
    this.#pruneSettled(record.sessionId);
    this.#notifyJobsChanged(record.sessionId);
    return true;
  }

  public getJob(jobId: string): BackgroundJobSnapshot | undefined {
    const record = this.#jobsById.get(jobId);
    return record === undefined ? undefined : this.#toSnapshot(record);
  }

  public listJobs(sessionId: string): readonly BackgroundJobSnapshot[] {
    const ids = this.#jobOrderBySession.get(sessionId);
    if (ids === undefined || ids.length === 0) return [];
    const list: BackgroundJobSnapshot[] = [];
    for (const id of ids) {
      const record = this.#jobsById.get(id);
      if (record !== undefined) list.push(this.#toSnapshot(record));
    }
    return Object.freeze(list);
  }

  public listActiveJobs(sessionId: string): readonly BackgroundJobSnapshot[] {
    return Object.freeze(this.listJobs(sessionId).filter((job) => job.status === "running"));
  }

  public async dispose(): Promise<void> {
    await this.#scope.dispose("background job registry disposed");
  }

  #createJobRecord(input: {
    readonly sessionId: string;
    readonly capability: string;
    readonly commandSummary: string;
    readonly timeoutMs: number;
    readonly startedAtMs?: number;
  }): MutableJobRecord {
    const jobId = `job_${String(++this.#seq).padStart(2, "0")}`;
    const startedAtMs = input.startedAtMs ?? this.#now();
    const scope = this.#scope.fork(`job:${jobId}`);
    const controller = new AbortController();
    scope.onDispose("abort-job-controller", () => {
      if (!controller.signal.aborted) {
        controller.abort("job scope disposed");
      }
    });
    const record: MutableJobRecord = {
      jobId,
      sessionId: input.sessionId,
      capability: input.capability,
      commandSummary: input.commandSummary,
      startedAtMs,
      startedAtIso: new Date(startedAtMs).toISOString(),
      timeoutMs: input.timeoutMs,
      scope,
      controller,
      status: "running",
      terminal: false,
    };
    this.#jobsById.set(jobId, record);
    const list = this.#jobOrderBySession.get(input.sessionId) ?? [];
    list.push(jobId);
    this.#jobOrderBySession.set(input.sessionId, list);
    return record;
  }

  #armWatchdog(record: MutableJobRecord): void {
    record.scope.setTimeout(
      "job-watchdog",
      () => {
        if (record.terminal) return;
        void this.#settleTimeout(record);
      },
      record.timeoutMs,
    );
  }

  async #runCustomAdapter(
    record: MutableJobRecord,
    adapter: CustomLongJobAdapter,
    args: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    let lastProgressAt = 0;
    try {
      const result = await adapter({
        jobId: record.jobId,
        sessionId: record.sessionId,
        capability: record.capability,
        args,
        signal: record.controller.signal,
        onProgress: (summary) => {
          if (record.terminal) return;
          const nowMs = this.#now();
          if (nowMs - lastProgressAt < PROGRESS_THROTTLE_MS) return;
          lastProgressAt = nowMs;
          this.#emitEvent(record.sessionId, {
            type: "JOB_PROGRESS",
            jobId: record.jobId,
            capability: record.capability,
            summary,
            elapsedMs: Math.max(0, nowMs - record.startedAtMs),
          });
        },
      });
      if (record.terminal) return;
      const spilled = await truncateMiddleAndSpill({
        text: result.output,
        maxChars: this.#toolOutputMaxChars,
        ...(this.#outputsDirFor(record.sessionId) === undefined
          ? {}
          : { outputDir: this.#outputsDirFor(record.sessionId)! }),
        fileStem: `${record.jobId}-${record.capability}`,
      });
      if (record.terminal) return;
      await this.#settleFinished(record, {
        exitCode: result.exitCode ?? 0,
        output: spilled.text,
        ...(spilled.fullOutputPath === undefined ? {} : { fullOutputPath: spilled.fullOutputPath }),
        ...(result.artifactUrls === undefined ? {} : { artifactUrls: result.artifactUrls }),
      });
    } catch (error: unknown) {
      if (record.terminal) return;
      await this.#settleFailed(record, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async #runCapabilityExecutor(
    record: MutableJobRecord,
    spec: ReturnType<CapabilityRegistry["getSpec"]>,
    executor: ReturnType<CapabilityRegistry["getExecutor"]>,
    toolName: string,
    args: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    let lastProgressAt = 0;
    try {
      const update = await executor.execute({
        actionId: record.jobId,
        spec,
        toolName,
        args,
        signal: record.controller.signal,
        onStepClue: async (clue) => {
          if (record.terminal) return;
          const nowMs = this.#now();
          if (nowMs - lastProgressAt < PROGRESS_THROTTLE_MS) return;
          lastProgressAt = nowMs;
          this.#emitEvent(record.sessionId, {
            type: "JOB_PROGRESS",
            jobId: record.jobId,
            capability: record.capability,
            summary: clue.summary,
            elapsedMs: Math.max(0, nowMs - record.startedAtMs),
          });
        },
      });

      if (record.terminal) return;

      if (update.status === "CANCELLED") {
        await this.cancelJob(record.jobId, update.summary || "cancelled by executor");
        return;
      }

      if (update.status === "FAILED") {
        await this.#settleFailed(record, {
          error: update.summary || update.errorCode || "Capability execution failed",
        });
        return;
      }

      // 如有二进制产物（例如生图结果），固化到 ArtifactStore 并仅透传短 URL。
      const artifactUrls = extractArtifactUrls(update.rawPayload);
      if (update.artifact !== undefined && this.#artifactStore !== undefined) {
        const stored = await this.#artifactStore.save({
          sessionId: record.sessionId,
          bytes: update.artifact.bytes,
          mimeType: update.artifact.mimeType,
          ...(update.artifact.filenameHint === undefined
            ? {}
            : { filenameHint: update.artifact.filenameHint }),
        });
        if (!artifactUrls.includes(stored.url)) {
          artifactUrls.unshift(stored.url);
        }
      }
      if (record.terminal) return;

      const rawText = summarizeCapabilityOutput(update);
      const spilled = await truncateMiddleAndSpill({
        text: rawText,
        maxChars: this.#toolOutputMaxChars,
        ...(this.#outputsDirFor(record.sessionId) === undefined
          ? {}
          : { outputDir: this.#outputsDirFor(record.sessionId)! }),
        fileStem: `${record.jobId}-${record.capability}`,
      });
      if (record.terminal) return;

      await this.#settleFinished(record, {
        exitCode: 0,
        output: spilled.text,
        ...(spilled.fullOutputPath === undefined ? {} : { fullOutputPath: spilled.fullOutputPath }),
        ...(artifactUrls.length > 0 ? { artifactUrls } : {}),
      });
    } catch (error: unknown) {
      if (record.terminal) return;
      await this.#settleFailed(record, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async #settleFinished(
    record: MutableJobRecord,
    result: {
      readonly exitCode: number;
      readonly output: string;
      readonly fullOutputPath?: string;
      readonly artifactUrls?: readonly string[];
    },
  ): Promise<void> {
    if (record.terminal) return;
    record.terminal = true;
    record.status = "finished";
    record.exitCode = result.exitCode;
    if (result.fullOutputPath !== undefined) {
      record.fullOutputPath = result.fullOutputPath;
    }
    record.settledAtMs = this.#now();
    record.settledAtIso = new Date(record.settledAtMs).toISOString();
    const durationMs = Math.max(0, record.settledAtMs - record.startedAtMs);
    await record.scope.dispose("job finished");
    this.#pruneSettled(record.sessionId);
    this.#notifyJobsChanged(record.sessionId);
    this.#emitEvent(record.sessionId, {
      type: "JOB_FINISHED",
      jobId: record.jobId,
      capability: record.capability,
      exitCode: result.exitCode,
      output: result.output,
      ...(result.fullOutputPath === undefined ? {} : { fullOutputPath: result.fullOutputPath }),
      durationMs,
      ...(result.artifactUrls === undefined ? {} : { artifactUrls: result.artifactUrls }),
    });
  }

  async #settleFailed(
    record: MutableJobRecord,
    failure: { readonly error: string; readonly exitCode?: number },
  ): Promise<void> {
    if (record.terminal) return;
    record.terminal = true;
    record.status = "failed";
    record.error = failure.error;
    if (failure.exitCode !== undefined) {
      record.exitCode = failure.exitCode;
    }
    record.settledAtMs = this.#now();
    record.settledAtIso = new Date(record.settledAtMs).toISOString();
    const durationMs = Math.max(0, record.settledAtMs - record.startedAtMs);
    await record.scope.dispose("job failed");
    this.#pruneSettled(record.sessionId);
    this.#notifyJobsChanged(record.sessionId);
    this.#emitEvent(record.sessionId, {
      type: "JOB_FAILED",
      jobId: record.jobId,
      capability: record.capability,
      error: failure.error,
      ...(failure.exitCode === undefined ? {} : { exitCode: failure.exitCode }),
      durationMs,
    });
  }

  async #settleTimeout(record: MutableJobRecord, partialRawOutput?: string): Promise<void> {
    if (record.terminal) return;
    record.terminal = true;
    record.status = "timeout";
    record.error = `Timed out after ${record.timeoutMs}ms`;
    record.settledAtMs = this.#now();
    record.settledAtIso = new Date(record.settledAtMs).toISOString();
    record.controller.abort(record.error);
    killProcessGroup(record.childProcess);
    await record.scope.dispose("job timeout");

    let partialOutput: string | undefined;
    let fullOutputPath: string | undefined;
    if (partialRawOutput !== undefined && partialRawOutput.trim().length > 0) {
      const spilled = await truncateMiddleAndSpill({
        text: partialRawOutput,
        maxChars: this.#toolOutputMaxChars,
        ...(this.#outputsDirFor(record.sessionId) === undefined
          ? {}
          : { outputDir: this.#outputsDirFor(record.sessionId)! }),
        fileStem: `${record.jobId}-timeout`,
      });
      partialOutput = spilled.text;
      fullOutputPath = spilled.fullOutputPath;
      if (fullOutputPath !== undefined) {
        record.fullOutputPath = fullOutputPath;
      }
    }

    this.#pruneSettled(record.sessionId);
    this.#notifyJobsChanged(record.sessionId);
    this.#emitEvent(record.sessionId, {
      type: "JOB_TIMEOUT",
      jobId: record.jobId,
      capability: record.capability,
      timeoutMs: record.timeoutMs,
      ...(partialOutput === undefined ? {} : { partialOutput }),
      ...(fullOutputPath === undefined ? {} : { fullOutputPath }),
    });
  }

  #outputsDirFor(sessionId: string): string | undefined {
    if (this.#dataDirectory === undefined || this.#dataDirectory.trim().length === 0) {
      return undefined;
    }
    const safeSessionId = sessionId.replace(/[^a-zA-Z0-9_.-]/gu, "_");
    return join(this.#dataDirectory, "sessions", safeSessionId, "outputs");
  }

  #toSnapshot(record: MutableJobRecord): BackgroundJobSnapshot {
    const endMs = record.settledAtMs ?? this.#now();
    return Object.freeze({
      jobId: record.jobId,
      sessionId: record.sessionId,
      capability: record.capability,
      commandSummary: record.commandSummary,
      status: record.status,
      startedAt: record.startedAtIso,
      ...(record.settledAtIso === undefined ? {} : { settledAt: record.settledAtIso }),
      elapsedMs: Math.max(0, endMs - record.startedAtMs),
      timeoutMs: record.timeoutMs,
      ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
      ...(record.error === undefined ? {} : { error: record.error }),
      ...(record.fullOutputPath === undefined ? {} : { fullOutputPath: record.fullOutputPath }),
    });
  }

  #pruneSettled(sessionId: string): void {
    const ids = this.#jobOrderBySession.get(sessionId);
    if (ids === undefined) return;
    const settled = ids.filter((id) => this.#jobsById.get(id)?.terminal === true);
    const excess = settled.length - MAX_RETAINED_SETTLED_JOBS_PER_SESSION;
    if (excess <= 0) return;
    const toRemove = new Set(settled.slice(0, excess));
    this.#jobOrderBySession.set(
      sessionId,
      ids.filter((id) => !toRemove.has(id)),
    );
    for (const id of toRemove) {
      this.#jobsById.delete(id);
    }
  }

  #emitEvent(sessionId: string, event: InboxEventInput): void {
    try {
      this.#onEvent(sessionId, event);
    } catch {
      // 上层事件回调异常不破坏任务注册表状态。
    }
  }

  #notifyJobsChanged(sessionId: string): void {
    try {
      this.#onJobsChanged?.(sessionId, this.listJobs(sessionId));
    } catch {
      // 只读观测回调异常不影响调度。
    }
  }
}
