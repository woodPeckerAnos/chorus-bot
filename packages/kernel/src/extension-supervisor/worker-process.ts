import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import {
  encodeIpcFrame,
  ExtensionManifestSchema,
  IPC_PROTOCOL_VERSION,
  parseIpcFrame,
  SysDrainResultSchema,
  SysPingResultSchema,
  type EffectScope,
  type ExtensionManifest,
  type IpcMethod,
  type SysPingResult,
} from "@chorus-bot/contracts";
import {
  DEFAULT_DRAIN_TIMEOUT_MS,
  DEFAULT_STDERR_RING_LINES,
  type ExtensionProcessSpec,
} from "./types.js";

export class ExtensionCallError extends Error {
  public readonly code: string;
  public readonly isTimeout: boolean;
  public readonly isProcessExit: boolean;

  public constructor(
    code: string,
    message: string,
    options: ErrorOptions & {
      readonly isTimeout?: boolean;
      readonly isProcessExit?: boolean;
    } = {},
  ) {
    super(message, options);
    this.name = "ExtensionCallError";
    this.code = code;
    this.isTimeout = options.isTimeout ?? false;
    this.isProcessExit = options.isProcessExit ?? false;
  }
}

interface PendingCall {
  readonly reqId: string;
  readonly method: IpcMethod;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly cancelTimer: () => void;
}

export interface ManagedProcessCallbacks {
  readonly onUnexpectedExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

/**
 * 单个外层扩展子进程的生命周期与 NDJSON stdio 通道封装。
 *
 * 严格遵循以下隔离约束：
 * 1. `stdout` 只用于 NDJSON `IpcFrame` 协议通信；任何非法 JSON/非契约行立即判为协议破坏；
 * 2. `stderr` 独占收入定长环形缓冲区（默认 200 行），绝不混入协议流，同时为故障快照提供诊断尾部；
 * 3. 所有定时器和子进程句柄全部绑定到专属子 `EffectScope`，并响应父域 abort 并发回收，
 *    确保停机后零僵尸进程残留、空载停机耗时极低。
 */
export class ManagedExtensionProcess {
  public readonly spec: ExtensionProcessSpec;
  public readonly scope: EffectScope;

  readonly #child: ChildProcessByStdio<Writable, Readable, Readable>;
  readonly #pending = new Map<string, PendingCall>();
  readonly #stderrRing: string[] = [];
  readonly #stderrMaxLines: number;
  readonly #exitPromise: Promise<void>;
  readonly #onUnexpectedExit: ManagedProcessCallbacks["onUnexpectedExit"];
  #manifest: ExtensionManifest | undefined;
  #exited = false;
  #stopping = false;
  #lastRssBytes = 0;
  #lastReportedPending = 0;

  public constructor(
    spec: ExtensionProcessSpec,
    scope: EffectScope,
    callbacks: ManagedProcessCallbacks = {},
    stderrMaxLines = DEFAULT_STDERR_RING_LINES,
  ) {
    this.spec = spec;
    this.scope = scope;
    this.#onUnexpectedExit = callbacks.onUnexpectedExit;
    this.#stderrMaxLines = Math.max(10, stderrMaxLines);

    const env: NodeJS.ProcessEnv = { ...process.env, ...spec.env };
    this.#child = spawn(spec.command, [...spec.args], {
      ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.#exitPromise = new Promise<void>((resolve) => {
      const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (this.#exited) return;
        this.#exited = true;
        // 子进程已退出：立即清零上次采样的 RSS 与在途计数，防止观测面板继续展示旧进程的残留内存占用。
        this.#lastRssBytes = 0;
        this.#lastReportedPending = 0;
        this.#rejectAllPending(
          new ExtensionCallError(
            "PROCESS_EXITED",
            `Extension "${spec.extensionId}" (${spec.buildRef}) exited (code=${String(code)}, signal=${String(signal)})`,
            { isProcessExit: true },
          ),
        );
        resolve();
        if (!this.#stopping) {
          this.#onUnexpectedExit?.(code, signal);
        }
      };
      this.#child.once("exit", finish);
      this.#child.once("error", (error) => {
        this.#pushStderr(`spawn error: ${error.message}`);
        finish(null, null);
      });
    });

    // stdout 严格按行解析 NDJSON 协议帧。
    const stdoutRl = createInterface({
      input: this.#child.stdout,
      crlfDelay: Number.POSITIVE_INFINITY,
    });
    stdoutRl.on("line", (rawLine) => this.#handleStdoutLine(rawLine));

    // stderr 严格收入 200 行环形缓冲区，绝不触碰协议解析器。
    const stderrRl = createInterface({
      input: this.#child.stderr,
      crlfDelay: Number.POSITIVE_INFINITY,
    });
    stderrRl.on("line", (line) => this.#pushStderr(line));

    // 响应作用域中止：一旦父域或本子域开始销毁，立刻异步通知子进程退出以实现多进程并发收口。
    const onScopeAbort = (): void => {
      if (!this.#exited && this.#pending.size === 0) {
        this.#initiateImmediateTerminate();
      }
    };
    if (this.scope.signal.aborted) {
      onScopeAbort();
    } else {
      this.scope.signal.addEventListener("abort", onScopeAbort, { once: true });
    }

    this.scope.onDispose(
      `ext-proc:${spec.extensionId}:${spec.buildRef}`,
      async () => {
        this.scope.signal.removeEventListener("abort", onScopeAbort);
        await this.terminate(this.#pending.size > 0 ? 300 : 120);
        stdoutRl.close();
        stderrRl.close();
      },
      3_000,
    );
  }

  public get pid(): number | null {
    return this.#exited ? null : (this.#child.pid ?? null);
  }

  public get alive(): boolean {
    return !this.#exited && !this.#stopping;
  }

  public get manifest(): ExtensionManifest | undefined {
    return this.#manifest;
  }

  public get pendingCount(): number {
    return Math.max(this.#pending.size, this.#lastReportedPending);
  }

  public get rssBytes(): number {
    return this.#lastRssBytes;
  }

  public stderrTail(): readonly string[] {
    return [...this.#stderrRing];
  }

  public async hello(
    timeoutMs: number,
    traceId = `hello-${randomUUID()}`,
  ): Promise<ExtensionManifest> {
    const raw = await this.call("sys.hello", {}, timeoutMs, traceId);
    const parsed = ExtensionManifestSchema.parse(raw);
    this.#manifest = parsed;
    return parsed;
  }

  public async ping(timeoutMs: number, traceId = `ping-${randomUUID()}`): Promise<SysPingResult> {
    const raw = await this.call("sys.ping", {}, timeoutMs, traceId);
    const parsed = SysPingResultSchema.parse(raw);
    this.#lastRssBytes = parsed.rssBytes;
    this.#lastReportedPending = parsed.pendingCount;
    return parsed;
  }

  /** 热切换平滑排空：有在途请求时发 sys.drain（上限 drainTimeoutMs），随后销毁专属作用域。 */
  public async drainAndDispose(drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS): Promise<void> {
    this.#stopping = true;
    if (!this.#exited && this.#pending.size > 0 && drainTimeoutMs > 0) {
      try {
        const raw = await this.call("sys.drain", {}, drainTimeoutMs, `drain-${randomUUID()}`);
        SysDrainResultSchema.parse(raw);
      } catch {
        // drain 超时或进程已断连时直接走强回收，绝不拖慢热切收口。
      }
    }
    await this.scope.dispose(`drain:${this.spec.extensionId}`);
  }

  /** 强杀子进程（用于连续 3 次超时破死循环或超 RSS 上限强回收）。 */
  public async forceKill(): Promise<void> {
    this.#stopping = true;
    if (!this.#exited) {
      try {
        this.#child.stdin.end();
      } catch {
        // 忽略已关闭管道错误。
      }
      try {
        this.#child.kill("SIGKILL");
      } catch {
        // 进程可能已退出。
      }
    }
    await this.#exitPromise;
    await this.scope.dispose(`force-kill:${this.spec.extensionId}`);
  }

  public async terminate(graceMs = 150): Promise<void> {
    this.#stopping = true;
    if (this.#exited) return;
    this.#initiateImmediateTerminate();

    let killTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.#exitPromise,
        new Promise<void>((resolve) => {
          killTimer = setTimeout(() => {
            if (!this.#exited) {
              try {
                this.#child.kill("SIGKILL");
              } catch {
                // 忽略竞态退出错误。
              }
            }
            resolve();
          }, graceMs);
          killTimer.unref?.();
        }),
      ]);
      // 发出 SIGKILL 后务必等到内核真正触发 exit 事件，确保零僵尸句柄残留。
      await this.#exitPromise;
    } finally {
      if (killTimer !== undefined) clearTimeout(killTimer);
    }
  }

  public call(
    method: IpcMethod,
    params: unknown,
    timeoutMs: number,
    traceId: string,
  ): Promise<unknown> {
    if (this.#exited) {
      return Promise.reject(
        new ExtensionCallError(
          "PROCESS_EXITED",
          `Extension "${this.spec.extensionId}" process is not running`,
          { isProcessExit: true },
        ),
      );
    }
    const reqId = randomUUID();
    const deadlineAt = Date.now() + Math.max(1, Math.floor(timeoutMs));
    const encoded = encodeIpcFrame({
      v: IPC_PROTOCOL_VERSION,
      kind: "req",
      reqId,
      traceId,
      method,
      deadlineAt,
      params,
    });

    return new Promise<unknown>((resolve, reject) => {
      const cancelTimer = this.scope.setTimeout(
        `ipc-timeout:${method}:${reqId.slice(0, 8)}`,
        () => {
          const entry = this.#pending.get(reqId);
          if (entry === undefined) return;
          this.#pending.delete(reqId);
          entry.reject(
            new ExtensionCallError(
              "TIMEOUT",
              `Extension "${this.spec.extensionId}" method ${method} timed out after ${timeoutMs}ms`,
              { isTimeout: true },
            ),
          );
        },
        timeoutMs,
      );

      this.#pending.set(reqId, { reqId, method, resolve, reject, cancelTimer });
      try {
        this.#child.stdin.write(encoded, (error) => {
          if (error === null || error === undefined) return;
          const entry = this.#pending.get(reqId);
          if (entry === undefined) return;
          this.#pending.delete(reqId);
          entry.cancelTimer();
          entry.reject(
            new ExtensionCallError(
              "WRITE_FAILED",
              `Failed to write IPC frame to "${this.spec.extensionId}": ${error.message}`,
              { cause: error, isProcessExit: true },
            ),
          );
        });
      } catch (error: unknown) {
        this.#pending.delete(reqId);
        cancelTimer();
        reject(
          new ExtensionCallError(
            "WRITE_FAILED",
            `Failed to write IPC frame to "${this.spec.extensionId}": ${
              error instanceof Error ? error.message : String(error)
            }`,
            { cause: error, isProcessExit: true },
          ),
        );
      }
    });
  }

  #initiateImmediateTerminate(): void {
    try {
      this.#child.stdin.end();
    } catch {
      // 忽略管道已关闭错误。
    }
    try {
      this.#child.kill("SIGTERM");
    } catch {
      // 进程可能已退出。
    }
  }

  #handleStdoutLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) return;
    let frame: ReturnType<typeof parseIpcFrame>;
    try {
      frame = parseIpcFrame(trimmed);
    } catch (error: unknown) {
      // 子进程向 stdout 吐出畸形 JSON 或非协议数据：立刻失败所有在途请求，交由熔断器计失败并兜底。
      const reason = error instanceof Error ? error.message : String(error);
      this.#pushStderr(`[protocol-error] malformed stdout frame: ${trimmed.slice(0, 200)}`);
      this.#rejectAllPending(
        new ExtensionCallError(
          "MALFORMED_IPC_FRAME",
          `Extension "${this.spec.extensionId}" emitted malformed IPC frame: ${reason}`,
        ),
      );
      return;
    }

    if (frame.kind !== "res") return;
    const entry = this.#pending.get(frame.reqId);
    if (entry === undefined) return;
    this.#pending.delete(frame.reqId);
    entry.cancelTimer();

    if (!frame.ok) {
      entry.reject(
        new ExtensionCallError(
          frame.error?.code ?? "EXTENSION_ERROR",
          frame.error?.message ?? `Extension "${this.spec.extensionId}" returned ok=false`,
        ),
      );
      return;
    }
    entry.resolve(frame.result);
  }

  #rejectAllPending(error: Error): void {
    for (const entry of this.#pending.values()) {
      entry.cancelTimer();
      entry.reject(error);
    }
    this.#pending.clear();
  }

  #pushStderr(line: string): void {
    this.#stderrRing.push(line);
    if (this.#stderrRing.length > this.#stderrMaxLines) {
      this.#stderrRing.shift();
    }
  }
}
