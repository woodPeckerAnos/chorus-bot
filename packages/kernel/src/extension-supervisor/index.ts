import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  EffectScope,
  getCurrentTurnTrace,
  type DecoratePromptParams,
  type DecoratePromptResult,
  type ExtensionFaultSnapshot,
  type ExtensionHookName,
  type ExtensionManifest,
  type ExtensionRuntimeSnapshot,
  type IpcMethod,
  type PreprocessInputParams,
  type PreprocessInputResult,
  type RenderEgressParams,
  type RenderEgressResult,
} from "@chorus-bot/contracts";
import { bareDecoratePrompt, barePreprocessInput, bareRenderEgress } from "../bare-fallback.js";
import { ExtensionCircuitBreaker } from "./circuit-breaker.js";
import {
  buildExtensionRuntimeSnapshot,
  buildFaultSnapshot,
  persistFaultSnapshot,
  recordExtensionCallTrace,
  runSmokePacket,
  summarizeHookInput,
  validateDecorateOutput,
  validatePreprocessOutput,
  validateRenderOutput,
} from "./smoke.js";
import {
  DEFAULT_CANARY_WINDOW_MS,
  DEFAULT_DRAIN_TIMEOUT_MS,
  DEFAULT_HELLO_TIMEOUT_MS,
  DEFAULT_HOOK_TIMEOUTS_MS,
  DEFAULT_PING_TIMEOUT_MS,
  type ExtensionInvocationOutcome,
  type ExtensionProcessSpec,
  type ExtensionSupervisorOptions,
  type HotSwapResult,
} from "./types.js";
import { ExtensionCallError, ManagedExtensionProcess } from "./worker-process.js";

export type {
  CircuitBreakerConfig,
  ExtensionInvocationOutcome,
  ExtensionProcessSpec,
  ExtensionSupervisorOptions,
  HotSwapResult,
} from "./types.js";
export { ExtensionCircuitBreaker } from "./circuit-breaker.js";
export { ExtensionCallError, ManagedExtensionProcess } from "./worker-process.js";

interface ExtensionSlot {
  readonly extensionId: string;
  readonly breaker: ExtensionCircuitBreaker;
  readonly bannedBuildRefs: Set<string>;
  worker: ManagedExtensionProcess;
  manifest: ExtensionManifest;
  lastKnownGoodSpec: ExtensionProcessSpec | undefined;
  inCanary: boolean;
  canaryStartedAt: number | undefined;
  canaryCrashCount: number;
  rollingBack: boolean;
  rollbackPromise: Promise<void> | undefined;
  lastInputSummary: string;
  /** 槽位累计调用次数（跨 60s 滑动窗单调递增）。 */
  lifetimeCalls: number;
  /** 最近一次调用耗时（毫秒）。 */
  lastLatencyMs: number | null;
  /** 子进程意外退出累计次数。 */
  crashCount: number;
  /** 自愈重建成功累计次数。 */
  restartCount: number;
  /** 最近一次非金丝雀意外退出的诊断说明；重建成功后清空。 */
  lastCrashReason: string | undefined;
}

/**
 * Ring 0 外层扩展子进程托管器（ExtensionSupervisor）。
 *
 * 核心职责与边界：
 * 1. 挂载在内核主 `EffectScope` 树下，以独立子进程托管 Ring 2/3 外层扩展，严格隔离协议流与 stderr；
 * 2. 将 `AsyncLocalStorage` 中的 `traceId` 透传至 IPC 请求帧，并把外挂耗时与降级状态写回链路追踪；
 * 3. 通过四态熔断机（CLOSED / OPEN / HALF_OPEN / ROLLBACK）与硬超时预算保护 Ring 0 主链路，
 *    任何崩溃、超时、畸形帧、Schema 越界或违背硬不变量均在 0ms/单次内无损切入 Bare Fallback；
 * 4. 支持热切换（影子启动 -> hello + 冒烟包 -> 原子切流 -> 旧实例 drain）与 5 分钟金丝雀期自动回滚。
 */
export class ExtensionSupervisor {
  readonly #scope: EffectScope;
  readonly #slots = new Map<string, ExtensionSlot>();
  readonly #hookOwners = new Map<ExtensionHookName, string>();
  readonly #faultSnapshots: ExtensionFaultSnapshot[] = [];
  readonly #hookTimeouts: Record<ExtensionHookName, number>;
  readonly #canaryWindowMs: number;
  readonly #drainTimeoutMs: number;
  readonly #helloTimeoutMs: number;
  readonly #faultSnapshotDir: string | undefined;
  readonly #breakerConfig: ExtensionSupervisorOptions["breaker"];
  readonly #now: () => number;
  readonly #onFaultSnapshot: ExtensionSupervisorOptions["onFaultSnapshot"];
  readonly #onDiagnosticError: (error: unknown) => void;

  public constructor(options: ExtensionSupervisorOptions = {}) {
    this.#scope = options.parentScope?.fork("extensions") ?? new EffectScope("extensions");
    this.#hookTimeouts = {
      ...DEFAULT_HOOK_TIMEOUTS_MS,
      ...options.hookTimeoutsMs,
    };
    this.#canaryWindowMs = options.canaryWindowMs ?? DEFAULT_CANARY_WINDOW_MS;
    this.#drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    this.#helloTimeoutMs = options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
    this.#faultSnapshotDir = options.faultSnapshotDir;
    this.#breakerConfig = options.breaker;
    this.#now = options.now ?? (() => Date.now());
    this.#onFaultSnapshot = options.onFaultSnapshot;
    this.#onDiagnosticError = options.onDiagnosticError ?? ((error) => console.error(error));

    const pingIntervalMs = options.pingIntervalMs ?? 0;
    if (pingIntervalMs > 0) {
      this.#scope.setInterval(
        "extensions-ping",
        () => {
          void this.pingAll().catch(this.#onDiagnosticError);
        },
        pingIntervalMs,
      );
    }
  }

  public get scope(): EffectScope {
    return this.#scope;
  }

  /** 启动并注册一个外层扩展子进程，完成 sys.hello 握手后接管其声明的 Hooks。 */
  public async register(spec: ExtensionProcessSpec): Promise<ExtensionManifest> {
    const worker = await this.#bootWorker(spec, (code, signal) => {
      const slot = this.#slots.get(spec.extensionId);
      if (slot !== undefined && slot.worker === worker) {
        void this.#handleUnexpectedCrash(slot, worker, code, signal);
      }
    });
    const manifest = worker.manifest;
    if (manifest === undefined) {
      await worker.scope.dispose("missing-manifest");
      throw new Error(`Extension "${spec.extensionId}" completed boot without manifest`);
    }

    const slot: ExtensionSlot = {
      extensionId: spec.extensionId,
      breaker: new ExtensionCircuitBreaker(this.#breakerConfig),
      bannedBuildRefs: new Set(),
      worker,
      manifest,
      lastKnownGoodSpec: spec,
      inCanary: false,
      canaryStartedAt: undefined,
      canaryCrashCount: 0,
      rollingBack: false,
      rollbackPromise: undefined,
      lastInputSummary: "",
      lifetimeCalls: 0,
      lastLatencyMs: null,
      crashCount: 0,
      restartCount: 0,
      lastCrashReason: undefined,
    };
    this.#slots.set(spec.extensionId, slot);
    this.#bindHooks(slot, manifest.hooks);
    return manifest;
  }

  /**
   * 影子启动新版 buildRef -> hello + 1 组冒烟包校验 -> 原子切流 -> 旧实例 drain 并释放。
   * 切流后自动进入金丝雀观测期；若观测期内熔断或崩溃 >= 2 次则自动回滚至 lastKnownGood。
   */
  public async hotSwap(
    extensionId: string,
    nextSpec: ExtensionProcessSpec,
  ): Promise<HotSwapResult> {
    const slot = this.#slots.get(extensionId);
    if (slot === undefined) {
      return {
        ok: false,
        extensionId,
        buildRef: nextSpec.buildRef,
        error: `Extension "${extensionId}" is not registered`,
      };
    }
    if (slot.bannedBuildRefs.has(nextSpec.buildRef)) {
      return {
        ok: false,
        extensionId,
        buildRef: nextSpec.buildRef,
        previousBuildRef: slot.worker.spec.buildRef,
        error: `Build "${nextSpec.buildRef}" is banned after previous fault`,
      };
    }

    let shadowWorker: ManagedExtensionProcess | undefined;
    try {
      shadowWorker = await this.#bootWorker(nextSpec, (code, signal) => {
        if (slot.worker === shadowWorker) {
          void this.#handleUnexpectedCrash(slot, shadowWorker, code, signal);
        }
      });
      const manifest = shadowWorker.manifest;
      if (manifest === undefined) {
        throw new Error("Shadow worker did not provide manifest");
      }
      await runSmokePacket(shadowWorker, manifest.hooks, this.#hookTimeouts);

      const previousWorker = slot.worker;
      const previousSpec = previousWorker.spec;
      // 保留切流前仍在健康运行的实例作为 lastKnownGoodSpec，供金丝雀失败时秒级回滚。
      if (!slot.inCanary || slot.lastKnownGoodSpec === undefined) {
        slot.lastKnownGoodSpec = previousSpec;
      }

      slot.worker = shadowWorker;
      slot.manifest = manifest;
      slot.inCanary = true;
      slot.canaryStartedAt = this.#now();
      slot.canaryCrashCount = 0;
      slot.breaker.resetToClosed();
      this.#bindHooks(slot, manifest.hooks);

      // 旧实例异步排空并释放，不阻塞新版本切流生效。
      void previousWorker.drainAndDispose(this.#drainTimeoutMs).catch(this.#onDiagnosticError);

      return {
        ok: true,
        extensionId,
        buildRef: nextSpec.buildRef,
        previousBuildRef: previousSpec.buildRef,
      };
    } catch (error: unknown) {
      if (shadowWorker !== undefined) {
        await shadowWorker.scope.dispose("hotswap-failed");
      }
      return {
        ok: false,
        extensionId,
        buildRef: nextSpec.buildRef,
        previousBuildRef: slot.worker.spec.buildRef,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  public invokePreprocessInput(
    params: PreprocessInputParams,
  ): Promise<ExtensionInvocationOutcome<PreprocessInputResult>> {
    return this.#invokeHook(
      "hook.preprocess_input",
      params,
      (raw) => validatePreprocessOutput(params, raw),
      () => barePreprocessInput(params),
    );
  }

  public invokeDecoratePrompt(
    params: DecoratePromptParams,
  ): Promise<ExtensionInvocationOutcome<DecoratePromptResult>> {
    return this.#invokeHook(
      "hook.decorate_prompt",
      params,
      (raw) => validateDecorateOutput(raw),
      () => bareDecoratePrompt(params),
    );
  }

  public invokeRenderEgress(
    params: RenderEgressParams,
  ): Promise<ExtensionInvocationOutcome<RenderEgressResult>> {
    return this.#invokeHook(
      "hook.render_egress",
      params,
      (raw) => validateRenderOutput(params, raw),
      () => bareRenderEgress(params),
    );
  }

  /**
   * 受硬超时保护的扩展控制面 IPC 转发（如 `card.list` / `card.activate`）。
   * 宿主不直接 import 外层模块，统一经由此边界跨进程委托；业务校验错误（SCHEMA_INVALID / NOT_FOUND）
   * 原样向上抛给接口层，不误伤子进程熔断器。
   */
  public async invokeControlMethod<TResult>(input: {
    readonly extensionId: string;
    readonly method: IpcMethod;
    readonly params: unknown;
    readonly timeoutMs: number;
    readonly parse: (raw: unknown) => TResult;
  }): Promise<TResult> {
    const slot = this.#slots.get(input.extensionId);
    if (slot === undefined) {
      throw new ExtensionCallError(
        "EXTENSION_UNAVAILABLE",
        `Extension "${input.extensionId}" is not registered`,
      );
    }
    if (!slot.worker.alive) {
      await this.#respawnSlotWorker(slot);
    }
    const startedAt = performance.now();
    const trace = getCurrentTurnTrace();
    const traceId = trace?.traceId ?? `ctrl-${input.method}-${randomUUID().slice(0, 8)}`;
    slot.lifetimeCalls += 1;
    try {
      const raw = await slot.worker.call(input.method, input.params, input.timeoutMs, traceId);
      slot.lastLatencyMs = Math.round(Math.max(0, performance.now() - startedAt) * 100) / 100;
      return input.parse(raw);
    } catch (error: unknown) {
      slot.lastLatencyMs = Math.round(Math.max(0, performance.now() - startedAt) * 100) / 100;
      throw error;
    }
  }

  /** 对单个扩展发起 sys.ping 并校验 RSS 上限；超限时强杀并立刻熔断 OPEN。 */
  public async pingExtension(extensionId: string): Promise<void> {
    const slot = this.#slots.get(extensionId);
    if (slot === undefined || !slot.worker.alive) return;
    const nowMs = this.#now();
    try {
      const ping = await slot.worker.ping(DEFAULT_PING_TIMEOUT_MS);
      const maxRss = slot.worker.spec.limits?.maxRssBytes ?? slot.manifest.limits.maxRssBytes;
      if (maxRss !== undefined && ping.rssBytes > maxRss) {
        const reason = `RSS ${ping.rssBytes} exceeded limit ${maxRss}`;
        await slot.worker.forceKill();
        slot.breaker.recordFailure(nowMs, reason, { forceOpen: true });
        if (this.#isInActiveCanary(slot, nowMs)) {
          await this.#rollbackSlot(slot, reason, "sys.ping RSS limit exceeded");
        }
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      const outcome = slot.breaker.recordFailure(nowMs, `sys.ping failed: ${message}`);
      if (this.#isInActiveCanary(slot, nowMs) && outcome.trippedToOpen) {
        await this.#rollbackSlot(slot, message, "sys.ping failed during canary");
      }
    }
  }

  public async pingAll(): Promise<void> {
    await Promise.all([...this.#slots.keys()].map((id) => this.pingExtension(id)));
  }

  public snapshots(): readonly ExtensionRuntimeSnapshot[] {
    const nowMs = this.#now();
    return [...this.#slots.values()].map((slot) =>
      buildExtensionRuntimeSnapshot({
        extensionId: slot.extensionId,
        worker: slot.worker,
        manifest: slot.manifest,
        breaker: slot.breaker,
        bannedBuildRefs: slot.bannedBuildRefs,
        lastKnownGoodSpec: slot.lastKnownGoodSpec,
        inCanary: this.#isInActiveCanary(slot, nowMs),
        canaryStartedAt: slot.canaryStartedAt,
        lifetimeCalls: slot.lifetimeCalls,
        lastLatencyMs: slot.lastLatencyMs,
        crashCount: slot.crashCount,
        restartCount: slot.restartCount,
        lastCrashReason: slot.lastCrashReason,
        nowMs,
      }),
    );
  }

  public faultSnapshots(): readonly ExtensionFaultSnapshot[] {
    return [...this.#faultSnapshots];
  }

  public async dispose(): Promise<void> {
    await this.#scope.dispose("extension-supervisor disposed");
  }

  async #invokeHook<TParams, TResult>(
    method: ExtensionHookName,
    params: TParams,
    validate: (raw: unknown) => TResult,
    fallback: () => TResult,
  ): Promise<ExtensionInvocationOutcome<TResult>> {
    const startedAt = performance.now();
    const ownerId = this.#hookOwners.get(method);
    const slot = ownerId === undefined ? undefined : this.#slots.get(ownerId);
    if (slot === undefined) {
      const result = fallback();
      const durationMs = Math.max(0, performance.now() - startedAt);
      return { result, fallbackUsed: true, durationMs };
    }

    const nowMs = this.#now();
    this.#refreshCanaryExpiry(slot, nowMs);
    const allowance = slot.breaker.allowCall(nowMs);
    const trace = getCurrentTurnTrace();
    const traceId = trace?.traceId ?? trace?.turnId ?? randomUUID();

    // OPEN / ROLLBACK 旁路：0ms 同步直出 Ring 0 Bare Fallback，绝不触碰故障子进程。
    if (allowance === "BYPASS") {
      const result = fallback();
      const durationMs = Math.max(0, performance.now() - startedAt);
      recordExtensionCallTrace({
        extensionId: slot.extensionId,
        buildRef: slot.worker.spec.buildRef,
        method,
        durationMs,
        ok: false,
        fallbackUsed: true,
        error: `circuit=${slot.breaker.state}`,
      });
      return {
        result,
        fallbackUsed: true,
        durationMs,
        extensionId: slot.extensionId,
        buildRef: slot.worker.spec.buildRef,
        error: `Circuit breaker is ${slot.breaker.state}`,
      };
    }

    const inputSummary = summarizeHookInput(method, params);
    slot.lastInputSummary = inputSummary;
    slot.lifetimeCalls += 1;

    try {
      // 若子进程先前已退出但熔断器尚未 OPEN（或进入 HALF_OPEN 探测），先尝试重建子进程。
      if (!slot.worker.alive) {
        await this.#respawnSlotWorker(slot);
      }
      const timeoutMs = this.#hookTimeouts[method];
      const raw = await slot.worker.call(method, params, timeoutMs, traceId);
      const validated = validate(raw);
      slot.breaker.recordSuccess(this.#now());
      const durationMs = Math.max(0, performance.now() - startedAt);
      slot.lastLatencyMs = Math.round(durationMs * 100) / 100;
      recordExtensionCallTrace({
        extensionId: slot.extensionId,
        buildRef: slot.worker.spec.buildRef,
        method,
        durationMs,
        ok: true,
        fallbackUsed: false,
      });
      return {
        result: validated,
        fallbackUsed: false,
        durationMs,
        extensionId: slot.extensionId,
        buildRef: slot.worker.spec.buildRef,
      };
    } catch (error: unknown) {
      const failureNow = this.#now();
      const message = error instanceof Error ? error.message : String(error);
      const isTimeout = error instanceof ExtensionCallError && error.isTimeout;
      const isExit = error instanceof ExtensionCallError && error.isProcessExit;
      const breakerOutcome = slot.breaker.recordFailure(failureNow, message, { isTimeout });

      // 连续 3 次超时主动强杀重建，打破子进程同步死循环或事件循环饿死。
      if (breakerOutcome.shouldKillAndRespawn) {
        const stuckWorker = slot.worker;
        void stuckWorker.forceKill().catch(this.#onDiagnosticError);
      }

      if (this.#isInActiveCanary(slot, failureNow)) {
        if (isExit && slot.canaryCrashCount === 0) {
          // 竞态兜底：若 call 先于 exit 事件感知崩溃，补记崩溃计数。
          slot.canaryCrashCount += 1;
        }
        if (breakerOutcome.trippedToOpen || slot.canaryCrashCount >= 2) {
          await this.#rollbackSlot(slot, message, inputSummary);
        } else if (slot.rollbackPromise !== undefined) {
          await slot.rollbackPromise;
        }
      }

      const result = fallback();
      const durationMs = Math.max(0, performance.now() - startedAt);
      slot.lastLatencyMs = Math.round(durationMs * 100) / 100;
      recordExtensionCallTrace({
        extensionId: slot.extensionId,
        buildRef: slot.worker.spec.buildRef,
        method,
        durationMs,
        ok: false,
        fallbackUsed: true,
        error: message,
      });
      return {
        result,
        fallbackUsed: true,
        durationMs,
        extensionId: slot.extensionId,
        buildRef: slot.worker.spec.buildRef,
        error: message,
      };
    }
  }

  async #bootWorker(
    spec: ExtensionProcessSpec,
    onUnexpectedExit: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): Promise<ManagedExtensionProcess> {
    const childScope = this.#scope.fork(`ext:${spec.extensionId}@${spec.buildRef}`);
    const worker = new ManagedExtensionProcess(spec, childScope, { onUnexpectedExit });
    try {
      await worker.hello(this.#helloTimeoutMs);
      return worker;
    } catch (error: unknown) {
      await worker.scope.dispose("boot-hello-failed");
      throw error;
    }
  }

  async #respawnSlotWorker(slot: ExtensionSlot): Promise<void> {
    const spec = slot.worker.spec;
    const oldWorker = slot.worker;
    const freshWorker = await this.#bootWorker(spec, (code, signal) => {
      if (slot.worker === freshWorker) {
        void this.#handleUnexpectedCrash(slot, freshWorker, code, signal);
      }
    });
    slot.worker = freshWorker;
    if (freshWorker.manifest !== undefined) {
      slot.manifest = freshWorker.manifest;
    }
    // 自愈重建成功：递增重启计数、清除上次崩溃提示，并立刻触发一次 sys.ping 采集新进程真实 RSS。
    slot.restartCount += 1;
    slot.lastCrashReason = undefined;
    await freshWorker.ping(DEFAULT_PING_TIMEOUT_MS).catch(() => undefined);
    void oldWorker.scope.dispose("respawn-replaced").catch(this.#onDiagnosticError);
  }

  async #handleUnexpectedCrash(
    slot: ExtensionSlot,
    crashedWorker: ManagedExtensionProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<void> {
    if (this.#scope.signal.aborted || slot.rollingBack || slot.worker !== crashedWorker) {
      return;
    }
    const nowMs = this.#now();
    slot.crashCount += 1;
    const exitReason = `Process exited unexpectedly (code=${String(code)}, signal=${String(signal)})`;
    slot.lastCrashReason = exitReason;

    if (!this.#isInActiveCanary(slot, nowMs)) {
      // 非金丝雀期意外退出（如空闲态 kill -9）：立即写入内存诊断记录供运维面板排障，
      // 不改变金丝雀回滚快照落盘语义，下一次调用到达时由 #respawnSlotWorker 自动自愈拉起。
      const stats = slot.breaker.windowStats(nowMs);
      const diagnosticSnapshot = buildFaultSnapshot({
        extensionId: slot.extensionId,
        buildRef: crashedWorker.spec.buildRef,
        circuitState: slot.breaker.state,
        reason: exitReason,
        nowMs,
        inputSummary: slot.lastInputSummary || "idle process exit (no in-flight request)",
        stderrTail: crashedWorker.stderrTail(),
        failureCount: Math.max(stats.failureCount, slot.crashCount),
        failureRate: stats.totalCalls > 0 ? stats.failureRate : 0,
      });
      this.#faultSnapshots.push(diagnosticSnapshot);
      if (this.#faultSnapshots.length > 50) {
        this.#faultSnapshots.shift();
      }
      return;
    }

    slot.canaryCrashCount += 1;
    if (slot.canaryCrashCount >= 2) {
      await this.#rollbackSlot(
        slot,
        `Canary build "${crashedWorker.spec.buildRef}" crashed ${slot.canaryCrashCount} times`,
        slot.lastInputSummary || "unexpected process exit during canary window",
      );
    }
  }

  /**
   * 金丝雀期自动回滚：封禁故障 buildRef、落盘结构化诊断快照并恢复 lastKnownGood 实例。
   */
  async #rollbackSlot(slot: ExtensionSlot, reason: string, inputSummary: string): Promise<void> {
    if (slot.rollbackPromise !== undefined) {
      await slot.rollbackPromise;
      return;
    }
    if (slot.rollingBack || slot.lastKnownGoodSpec === undefined) return;
    slot.rollingBack = true;
    const faultyWorker = slot.worker;
    const faultyBuildRef = faultyWorker.spec.buildRef;
    const restoreSpec = slot.lastKnownGoodSpec;
    const nowMs = this.#now();
    const stats = slot.breaker.windowStats(nowMs);

    const run = (async () => {
      try {
        slot.breaker.enterRollback(reason);
        slot.bannedBuildRefs.add(faultyBuildRef);

        const snapshot = buildFaultSnapshot({
          extensionId: slot.extensionId,
          buildRef: faultyBuildRef,
          rollbackToRef: restoreSpec.buildRef,
          reason,
          nowMs,
          inputSummary,
          stderrTail: faultyWorker.stderrTail(),
          failureCount: Math.max(stats.failureCount, slot.canaryCrashCount),
          failureRate: stats.totalCalls > 0 ? stats.failureRate : 1,
        });
        this.#faultSnapshots.push(snapshot);
        if (this.#faultSnapshots.length > 50) {
          this.#faultSnapshots.shift();
        }

        if (this.#faultSnapshotDir !== undefined) {
          await persistFaultSnapshot(this.#faultSnapshotDir, snapshot).catch(
            this.#onDiagnosticError,
          );
        }
        if (this.#onFaultSnapshot !== undefined) {
          await Promise.resolve(this.#onFaultSnapshot(snapshot)).catch(this.#onDiagnosticError);
        }

        await faultyWorker.forceKill().catch(this.#onDiagnosticError);
        const restored = await this.#bootWorker(restoreSpec, (code, signal) => {
          if (slot.worker === restored) {
            void this.#handleUnexpectedCrash(slot, restored, code, signal);
          }
        });
        slot.worker = restored;
        if (restored.manifest !== undefined) {
          slot.manifest = restored.manifest;
          this.#bindHooks(slot, restored.manifest.hooks);
        }
        slot.restartCount += 1;
        slot.lastCrashReason = undefined;
        await restored.ping(DEFAULT_PING_TIMEOUT_MS).catch(() => undefined);
        slot.inCanary = false;
        slot.canaryStartedAt = undefined;
        slot.canaryCrashCount = 0;
        slot.breaker.resetToClosed();
      } catch (error: unknown) {
        this.#onDiagnosticError(error);
      } finally {
        slot.rollingBack = false;
        slot.rollbackPromise = undefined;
      }
    })();
    slot.rollbackPromise = run;
    await run;
  }

  #bindHooks(slot: ExtensionSlot, hooks: readonly ExtensionHookName[]): void {
    for (const [hook, owner] of this.#hookOwners.entries()) {
      if (owner === slot.extensionId) {
        this.#hookOwners.delete(hook);
      }
    }
    for (const hook of hooks) {
      this.#hookOwners.set(hook, slot.extensionId);
    }
  }

  #isInActiveCanary(slot: ExtensionSlot, nowMs: number): boolean {
    this.#refreshCanaryExpiry(slot, nowMs);
    return slot.inCanary;
  }

  #refreshCanaryExpiry(slot: ExtensionSlot, nowMs: number): void {
    if (!slot.inCanary || slot.canaryStartedAt === undefined) return;
    if (nowMs - slot.canaryStartedAt > this.#canaryWindowMs) {
      slot.inCanary = false;
      slot.canaryStartedAt = undefined;
      slot.canaryCrashCount = 0;
      slot.lastKnownGoodSpec = slot.worker.spec;
    }
  }
}
