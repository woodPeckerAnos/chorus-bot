import type {
  CapabilityExecutor,
  CapabilityManifestItem,
  WorkerStepUpdate,
} from "@chorus-bot/contracts";
import type { ArtifactStore } from "@chorus-bot/store";

import type {
  ActiveActionRef,
  CapabilityRegistry,
  SubmitActionInput,
  WorkerPool,
} from "./registry.js";

export interface DefaultWorkerPoolOptions {
  readonly artifactStore?: ArtifactStore;
}

interface ActiveAction {
  readonly input: SubmitActionInput;
  readonly controller: AbortController;
  terminal: boolean;
  cleanupAttempt?: () => void;
}

type AttemptOutcome =
  | { readonly kind: "result"; readonly update: WorkerStepUpdate; readonly timedOut: boolean }
  | { readonly kind: "error"; readonly error: unknown; readonly timedOut: boolean };

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  try {
    return JSON.stringify(error) ?? "Unknown worker error";
  } catch {
    return "Unknown worker error";
  }
}

function errorCode(error: unknown, fallback: string): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
  }
  return fallback;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (typeof error === "object" && error !== null && "name" in error &&
      (error as { name?: unknown }).name === "AbortError")
  );
}

function hasSave(value: unknown): value is ArtifactStore {
  return typeof value === "object" && value !== null && "save" in value &&
    typeof (value as { save?: unknown }).save === "function";
}

export class DefaultWorkerPool implements WorkerPool {
  readonly #registry: CapabilityRegistry;
  readonly #artifactStore: ArtifactStore | undefined;
  readonly #active = new Map<string, ActiveAction>();

  // 墓碑独立于 active 保存：active 会在终态前清理，若只检查 active，旧执行器
  // 的迟到 STEP_CLUE/DONE 就可能被误认为新动作。墓碑还供 isCancelled 查询。
  readonly #cancelled = new Map<string, string>();

  public constructor(
    registry: CapabilityRegistry,
    options: DefaultWorkerPoolOptions | ArtifactStore = {},
  ) {
    this.#registry = registry;
    this.#artifactStore = hasSave(options) ? options : options.artifactStore;
  }

  public submit(input: SubmitActionInput): void {
    if (this.#active.has(input.actionId)) {
      throw new Error(`Action is already active: ${input.actionId}`);
    }
    if (this.#cancelled.has(input.actionId)) {
      throw new Error(`Cancelled actionId cannot be reused: ${input.actionId}`);
    }

    const record: ActiveAction = {
      input,
      controller: new AbortController(),
      terminal: false,
    };
    this.#active.set(input.actionId, record);

    // submit 故意不返回执行 Promise。最后一级 catch 是防御性兜底：即使实现
    // 未来新增一条未被内部 try/catch 覆盖的路径，也不会让后台任务成为
    // unhandled rejection；同时尽力给调用方唯一一个 FAILED 终态。
    const task = Promise.resolve().then(() => this.#run(record));
    void task
      .catch(async (error: unknown) => {
        await this.#finish(record, {
          actionId: input.actionId,
          capId: input.capId,
          status: "FAILED",
          summary: errorMessage(error),
          errorCode: errorCode(error, "WORKER_INTERNAL_ERROR"),
        });
      })
      .catch(() => undefined);
  }

  public async cancel(actionId: string, reason: string): Promise<void> {
    const record = this.#active.get(actionId);
    if (!record || record.terminal) {
      return;
    }

    // 顺序不能反过来：先写墓碑，再 abort。abort 会同步触发执行器监听器，
    // 某些实现可能在监听器里立即 queueMicrotask(resolve/reject)；若稍后才写
    // 墓碑，这些极早的迟到更新就有窗口穿透取消边界。
    this.#cancelled.set(actionId, reason);
    record.controller.abort(reason);

    // 不等 executor 对 abort 的响应。一个不合作或已经卡死的 executor 不能阻止
    // CANCELLED 终态；#finish 会先移除 active，其返回后的任何结果都会被丢弃。
    await this.#finish(record, {
      actionId,
      capId: record.input.capId,
      status: "CANCELLED",
      summary: reason,
      errorCode: "CANCELLED",
    });
  }

  public isCancelled(actionId: string): boolean {
    return this.#cancelled.has(actionId);
  }

  public listActiveActions(sessionId: string): readonly ActiveActionRef[] {
    return Object.freeze(
      Array.from(this.#active.values())
        .filter((record) => record.input.sessionId === sessionId && !record.terminal)
        .map((record) => Object.freeze({
          actionId: record.input.actionId,
          capId: record.input.capId,
        })),
    );
  }

  #isCurrent(record: ActiveAction): boolean {
    return !record.terminal && this.#active.get(record.input.actionId) === record;
  }

  #canonical(
    record: ActiveAction,
    update: WorkerStepUpdate,
    status?: WorkerStepUpdate["status"],
  ): WorkerStepUpdate {
    return {
      ...update,
      actionId: record.input.actionId,
      capId: record.input.capId,
      ...(status ? { status } : {}),
    };
  }

  async #forwardStep(record: ActiveAction, update: WorkerStepUpdate): Promise<void> {
    // 每次进度都同时检查 record 身份和墓碑。身份检查还阻止 actionId 将来重用
    // 后，旧 executor 把进度写进新 action 的回调。
    if (!this.#isCurrent(record) || this.#cancelled.has(record.input.actionId)) {
      return;
    }
    try {
      await record.input.onUpdate(this.#canonical(record, update, "STEP_CLUE"));
    } catch {
      // 观察者的异常不反向杀死已经运行的能力，也不能在 executor 未 await
      // onStepClue 时形成 unhandled rejection。终态仍由 WorkerPool 自己控制。
    }
  }

  async #finish(record: ActiveAction, update: WorkerStepUpdate): Promise<boolean> {
    if (!this.#isCurrent(record)) {
      return false;
    }
    const cancelled = this.#cancelled.has(record.input.actionId);
    if (cancelled && update.status !== "CANCELLED") {
      return false;
    }

    // 在第一个 await 之前完成全部状态变更，因此并发 DONE/cancel/FAILED 中只
    // 有一个调用能通过检查。先删 active 也能让 listActiveActions 在 onUpdate
    // 尚未返回时就反映真实终态，避免清理被慢观察者无限拖延。
    record.terminal = true;
    record.cleanupAttempt?.();
    this.#active.delete(record.input.actionId);

    try {
      await record.input.onUpdate(this.#canonical(record, update));
    } catch {
      // 终态已经提交且 active 已清理；回调失败不能引发第二次相反终态。
    }
    return true;
  }

  async #invokeAttempt(
    record: ActiveAction,
    executor: CapabilityExecutor,
    spec: CapabilityManifestItem,
  ): Promise<AttemptOutcome> {
    const attemptController = new AbortController();
    let timedOut = false;
    let acceptsUpdates = true;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let settleTimeout!: (outcome: AttemptOutcome) => void;
    let settleCancellation!: (outcome: AttemptOutcome) => void;

    const timeoutOutcome = new Promise<AttemptOutcome>((resolve) => {
      settleTimeout = resolve;
    });
    const cancellationOutcome = new Promise<AttemptOutcome>((resolve) => {
      settleCancellation = resolve;
    });

    // action controller 只表示显式取消；attempt controller 还可能被 timeout
    // 触发。二者分离后，超时可以按 maxRetries 重试，而用户 cancel 绝不会重试。
    const relayAbort = (): void => {
      const reason = record.controller.signal.reason;
      attemptController.abort(reason);
      const error = new Error(typeof reason === "string" ? reason : "Action cancelled");
      error.name = "AbortError";
      settleCancellation({ kind: "error", error, timedOut: false });
    };
    if (record.controller.signal.aborted) {
      relayAbort();
    } else {
      record.controller.signal.addEventListener("abort", relayAbort, { once: true });
    }

    timeout = setTimeout(() => {
      timedOut = true;
      const error = new Error(`Action timed out after ${spec.executionPolicy.timeoutMs} ms`);
      attemptController.abort(error);
      settleTimeout({ kind: "error", error, timedOut: true });
    }, spec.executionPolicy.timeoutMs);
    const cleanup = (): void => {
      // 一旦 attempt 完结（尤其 timeout 后即将重试），旧 executor 再调用
      // onStepClue 也不能进入新 attempt 的观察流。
      acceptsUpdates = false;
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }
      record.controller.signal.removeEventListener("abort", relayAbort);
      if (record.cleanupAttempt === cleanup) {
        delete record.cleanupAttempt;
      }
    };
    record.cleanupAttempt = cleanup;

    const executionOutcome: Promise<AttemptOutcome> = Promise.resolve()
      .then(() => {
        // cancel 可能发生在后台 microtask 真正启动 executor 前；此时连第一次
        // 调用都不应发生，避免“已取消却又产生副作用”。
        if (!acceptsUpdates || record.controller.signal.aborted) {
          const error = new Error("Action cancelled before executor start");
          error.name = "AbortError";
          throw error;
        }
        return executor.execute({
          actionId: record.input.actionId,
          spec,
          toolName: record.input.toolName,
          args: record.input.args,
          signal: attemptController.signal,
          onStepClue: (step) => {
            if (!acceptsUpdates || timedOut || record.controller.signal.aborted) {
              return Promise.resolve();
            }
            return this.#forwardStep(record, step);
          },
        });
      })
      .then(
        (update): AttemptOutcome => ({ kind: "result", update, timedOut }),
        (error: unknown): AttemptOutcome => ({ kind: "error", error, timedOut }),
      );

    try {
      // 不能只 abort 后继续 await execute：第三方实现可以忽略 signal 并永久
      // 挂起。race 让 timeout/cancel 立即结束本 attempt；executionOutcome 自身
      // 已有 rejection handler，底层以后 resolve/reject 都不会形成 unhandled
      // rejection，也无法越过 race 再发 DONE/FAILED。
      return await Promise.race([executionOutcome, timeoutOutcome, cancellationOutcome]);
    } finally {
      cleanup();
    }
  }

  async #storeArtifact(
    record: ActiveAction,
    update: WorkerStepUpdate,
  ): Promise<WorkerStepUpdate> {
    const store = this.#artifactStore;
    const artifact = update.artifact;
    if (!store || !artifact) {
      return update;
    }

    const stored = await store.save({
      sessionId: record.input.sessionId,
      bytes: artifact.bytes,
      mimeType: artifact.mimeType,
      ...(artifact.filenameHint !== undefined ? { filenameHint: artifact.filenameHint } : {}),
    });
    const { artifact: _bytes, ...withoutArtifact } = update;
    return {
      ...withoutArtifact,
      rawPayload: {
        ...update.rawPayload,
        artifactId: stored.artifactId,
        artifactUrl: stored.url,
      },
    };
  }

  async #run(record: ActiveAction): Promise<void> {
    let spec: CapabilityManifestItem;
    let executor: CapabilityExecutor;
    try {
      spec = this.#registry.getSpec(record.input.capId);
      executor = this.#registry.getExecutor(record.input.capId);
    } catch (error: unknown) {
      await this.#finish(record, {
        actionId: record.input.actionId,
        capId: record.input.capId,
        status: "FAILED",
        summary: errorMessage(error),
        errorCode: errorCode(error, "CAPABILITY_RESOLUTION_ERROR"),
      });
      return;
    }

    const maxAttempts = Math.floor(spec.executionPolicy.maxRetries) + 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (!this.#isCurrent(record)) {
        return;
      }

      const outcome = await this.#invokeAttempt(record, executor, spec);

      // cancel() 已经发出唯一终态。这里无论 executor 是 reject AbortError、
      // 返回 CANCELLED、还是忽略 signal 后很久才 DONE，都直接结束后台协程。
      if (!this.#isCurrent(record) || this.#cancelled.has(record.input.actionId)) {
        return;
      }

      if (outcome.timedOut) {
        if (attempt < maxAttempts) {
          continue;
        }
        await this.#finish(record, {
          actionId: record.input.actionId,
          capId: record.input.capId,
          status: "FAILED",
          summary: `Action timed out after ${spec.executionPolicy.timeoutMs} ms`,
          errorCode: "TIMEOUT",
        });
        return;
      }

      if (outcome.kind === "error") {
        // 非 timeout 的 AbortError 只能来自外部/执行器取消，必须立即停止，
        // 绝不能进入普通异常重试分支，否则 abort 后会再次启动副作用。
        if (isAbortError(outcome.error) || record.controller.signal.aborted) {
          const reason = errorMessage(outcome.error);
          this.#cancelled.set(record.input.actionId, reason);
          await this.#finish(record, {
            actionId: record.input.actionId,
            capId: record.input.capId,
            status: "CANCELLED",
            summary: reason,
            errorCode: "ABORTED",
          });
          return;
        }
        if (attempt < maxAttempts) {
          continue;
        }
        await this.#finish(record, {
          actionId: record.input.actionId,
          capId: record.input.capId,
          status: "FAILED",
          summary: errorMessage(outcome.error),
          errorCode: errorCode(outcome.error, "EXECUTION_ERROR"),
        });
        return;
      }

      const update = this.#canonical(record, outcome.update);
      if (update.status === "STEP_CLUE") {
        // execute 的最终 Promise 只应是终态；STEP_CLUE 必须走 onStepClue。
        await this.#finish(record, {
          ...update,
          status: "FAILED",
          summary: "Executor resolved with a non-terminal STEP_CLUE update",
          errorCode: "INVALID_EXECUTOR_RESULT",
        });
        return;
      }
      if (update.status === "CANCELLED") {
        this.#cancelled.set(record.input.actionId, update.summary);
        await this.#finish(record, update);
        return;
      }
      if (update.status === "FAILED") {
        if (update.errorCode === "ABORT_ERR" || update.errorCode === "ABORTED") {
          this.#cancelled.set(record.input.actionId, update.summary);
          await this.#finish(record, { ...update, status: "CANCELLED" });
          return;
        }
        if (attempt < maxAttempts) {
          continue;
        }
        await this.#finish(record, update);
        return;
      }

      try {
        // 只要执行器交出了二进制（storeArtifact:true，或检测到图片/二进制块）就落盘；
        // 落盘后 update 只保留短 artifactUrl，大块字节不会进入事件日志与 SSE。
        const projected = update.artifact !== undefined
          ? await this.#storeArtifact(record, update)
          : update;
        // artifact 保存期间也可能发生 cancel。保存不可撤销，但至少墓碑能阻止
        // 迟到的 DONE；调用方只会看到已经发出的 CANCELLED。
        if (!this.#isCurrent(record) || this.#cancelled.has(record.input.actionId)) {
          return;
        }
        await this.#finish(record, projected);
      } catch (error: unknown) {
        await this.#finish(record, {
          actionId: record.input.actionId,
          capId: record.input.capId,
          status: "FAILED",
          summary: errorMessage(error),
          errorCode: errorCode(error, "ARTIFACT_STORE_ERROR"),
        });
      }
      return;
    }
  }
}
