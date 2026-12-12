import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";

import {
  CapabilityManifestItemSchema,
  DEFAULT_PROBE_TIMEOUT_MS,
  type CapabilitiesStatusSummary,
  type CapabilityExecutor,
  type CapabilityHealthSnapshot,
  type CapabilityHealthState,
  type CapabilityManifestItem,
  type CognitiveSidecar,
  type ResultProjector,
  type Tier1RouterCard,
  type TransportConfig,
  type WorkerStepUpdate,
} from "@chorus-bot/contracts";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

import { DefaultResultProjector } from "./default-projector.js";
import {
  redactSecrets,
  resolveTransportEnv,
  type EnvSource,
} from "./env-placeholder.js";

export interface CapabilityRegistry {
  loadManifestFromYaml(yamlPath: string): Promise<void>;
  registerExecutor(
    transportType: CapabilityManifestItem["transport"]["type"],
    executor: CapabilityExecutor,
  ): void;
  registerProjector(capId: string, projector: ResultProjector): void;
  registerSidecar(sidecar: CognitiveSidecar): void;
  /** Tier 1 名片：只包含 HEALTHY 能力，DEGRADED / DISABLED 自动剔除。 */
  listRouterCards(): readonly Tier1RouterCard[];
  /** DEGRADED / DISABLED 能力返回 false，调用方不得向其派发必败任务。 */
  hasCapability(capId: string): boolean;
  getSpec(capId: string): CapabilityManifestItem;
  getExecutor(capId: string): CapabilityExecutor;
  getProjector(capId: string): ResultProjector;
  listSidecars(): readonly CognitiveSidecar[];
  /**
   * 当前已登记但不可用的能力名片（探活失败 / 缺密钥 / 已禁用）。
   * Step 0 据此把“用户要的能力暂时挂了”转成 missingCapabilities，而不是盲目派发。
   */
  listUnavailableCards?(): readonly Tier1RouterCard[];
}

export interface SubmitActionInput {
  readonly sessionId: string;
  readonly actionId: string;
  readonly capId: string;
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly onUpdate: (update: WorkerStepUpdate) => Promise<void>;
}

export interface ActiveActionRef {
  readonly actionId: string;
  readonly capId: string;
}

export interface WorkerPool {
  submit(input: SubmitActionInput): void;
  cancel(actionId: string, reason: string): Promise<void>;
  isCancelled(actionId: string): boolean;
  listActiveActions(sessionId: string): readonly ActiveActionRef[];
}

export type CapabilityReloadOutcome =
  | { readonly ok: true; readonly changed: boolean }
  | { readonly ok: false; readonly error: string };

/** 可按 capId 关闭常驻连接的执行器（目前只有 McpClientPool）。 */
export interface ClosableExecutor {
  close(capId: string): Promise<void>;
  closeAll(): Promise<void>;
}

/** 带 fail-soft 探活与热重载的注册表；组合根只依赖它，不依赖具体实现。 */
export interface ProbingCapabilityRegistry extends CapabilityRegistry {
  probeAll(): Promise<CapabilitiesStatusSummary>;
  status(): CapabilitiesStatusSummary;
  reloadFromYaml(yamlPath: string): Promise<CapabilityReloadOutcome>;
  markDegraded(capId: string, reason: string): void;
  close(): Promise<void>;
}

export interface CapabilityRegistryOptions {
  /** `${ENV_VAR}` 解析用的环境；默认 process.env。 */
  readonly env?: EnvSource;
  readonly now?: () => Date;
  /** manifest 未声明 probeTimeoutMs 时使用的兜底限时。 */
  readonly probeTimeoutMs?: number;
  readonly onHealthChanged?: (snapshot: CapabilityHealthSnapshot) => void;
}

/** 对整个 YAML 文档验证，而不是逐条 parse 后接受一个部分有效的 manifest。 */
const CapabilityManifestSchema = z
  .object({
    capabilities: z.array(CapabilityManifestItemSchema),
  })
  .strict();

interface ResolvedEntry {
  /** 已完成 `${ENV_VAR}` 解析的 spec；只供 Tier 2 执行层读取。 */
  readonly spec: CapabilityManifestItem;
  readonly signature: string;
  readonly requiredEnvVars: readonly string[];
  readonly missingEnvVars: readonly string[];
}

interface SnapshotInput {
  readonly capId: string;
  readonly domain: string;
  readonly transportType: string;
  readonly enabled: boolean;
  readonly requiredEnvVars: readonly string[];
  readonly missingEnvVars: readonly string[];
  readonly state: CapabilityHealthState;
  readonly lastCheckedAt: string;
  readonly exposedTools?: readonly string[];
  readonly latencyMs?: number;
  readonly error?: string;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function routerCard(spec: CapabilityManifestItem): Tier1RouterCard {
  // 这里刻意逐字段挑选，不能用“删除 transport”之类的浅拷贝：未来 spec
  // 新增的密钥或执行细节也不应意外泄漏给 Tier 1。
  return Object.freeze({
    capId: spec.capId,
    domain: spec.domain,
    summaryForRouter: spec.summaryForRouter,
    latencyTier: spec.latencyTier,
    defaultPosture: spec.defaultPosture,
    holdFallbackMs: spec.holdFallbackMs,
  });
}

/** 健康快照只允许出现变量名；错误摘要统一脱敏并限长。 */
function healthSnapshot(input: SnapshotInput): CapabilityHealthSnapshot {
  return Object.freeze({
    capId: input.capId,
    domain: input.domain,
    transportType: input.transportType,
    state: input.state,
    enabled: input.enabled,
    requiredEnvVars: Object.freeze([...input.requiredEnvVars]),
    missingEnvVars: Object.freeze([...input.missingEnvVars]),
    exposedTools: Object.freeze([...(input.exposedTools ?? [])]),
    ...(input.latencyMs === undefined ? {} : { latencyMs: Math.round(input.latencyMs) }),
    lastCheckedAt: input.lastCheckedAt,
    ...(input.error === undefined ? {} : { error: redactSecrets(input.error) }),
  });
}

function conciseError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 240 ? `${message.slice(0, 240)}…` : message;
}

function isClosableExecutor(value: CapabilityExecutor): value is CapabilityExecutor & ClosableExecutor {
  const candidate = value as Partial<ClosableExecutor>;
  return typeof candidate.close === "function" && typeof candidate.closeAll === "function";
}

export class DefaultCapabilityRegistry implements ProbingCapabilityRegistry {
  readonly #entries = new Map<string, ResolvedEntry>();
  readonly #executors = new Map<TransportConfig["type"], CapabilityExecutor>();
  readonly #projectors = new Map<string, ResultProjector>();
  readonly #sidecars = new Map<string, CognitiveSidecar>();
  readonly #health = new Map<string, CapabilityHealthSnapshot>();
  readonly #env: EnvSource;
  readonly #now: () => Date;
  readonly #probeTimeoutMs: number;
  readonly #onHealthChanged: ((snapshot: CapabilityHealthSnapshot) => void) | undefined;

  #loadedAt = new Date().toISOString();
  #lastReloadAt: string | undefined;
  #reloadError: string | undefined;
  #chain: Promise<void> = Promise.resolve();

  public constructor(options: CapabilityRegistryOptions = {}) {
    this.#env = options.env ?? process.env;
    this.#now = options.now ?? (() => new Date());
    this.#probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.#onHealthChanged = options.onHealthChanged;
    if (!Number.isFinite(this.#probeTimeoutMs) || this.#probeTimeoutMs <= 0) {
      throw new RangeError("probeTimeoutMs 必须是正有限数");
    }
  }

  /**
   * 追加式加载：重复 capId（含与已登记项冲突）整体拒绝，不留下半加载状态。
   * 运行期“整体替换”请用 reloadFromYaml。
   */
  public async loadManifestFromYaml(yamlPath: string): Promise<void> {
    const incoming = await this.#readManifest(yamlPath);
    for (const capId of incoming.keys()) {
      if (this.#entries.has(capId)) {
        throw new Error(`Duplicate capability capId: ${capId}`);
      }
    }
    for (const [capId, entry] of incoming) {
      this.#entries.set(capId, entry);
      this.#health.delete(capId);
      this.#projectors.delete(capId);
    }
    this.#loadedAt = this.#now().toISOString();
  }

  public registerExecutor(
    transportType: CapabilityManifestItem["transport"]["type"],
    executor: CapabilityExecutor,
  ): void {
    this.#executors.set(transportType, executor);
  }

  public registerProjector(capId: string, projector: ResultProjector): void {
    this.#projectors.set(capId, projector);
  }

  public registerSidecar(sidecar: CognitiveSidecar): void {
    if (this.#sidecars.has(sidecar.sidecarId)) {
      throw new Error(`Duplicate cognitive sidecar id: ${sidecar.sidecarId}`);
    }
    this.#sidecars.set(sidecar.sidecarId, sidecar);
  }

  public listRouterCards(): readonly Tier1RouterCard[] {
    return Object.freeze(
      Array.from(this.#entries.values())
        .filter((entry) => this.#isRoutable(entry))
        .map((entry) => routerCard(entry.spec)),
    );
  }

  public listUnavailableCards(): readonly Tier1RouterCard[] {
    return Object.freeze(
      Array.from(this.#entries.values())
        .filter((entry) => !this.#isRoutable(entry))
        .map((entry) => routerCard(entry.spec)),
    );
  }

  public hasCapability(capId: string): boolean {
    const entry = this.#entries.get(capId);
    return entry !== undefined && this.#isRoutable(entry);
  }

  public getSpec(capId: string): CapabilityManifestItem {
    const entry = this.#entries.get(capId);
    if (!entry) {
      throw new Error(`Unknown capability: ${capId}`);
    }

    // structuredClone 包含嵌套 transport/projectionRule，调用方即使修改返回值，
    // 也无法污染后续路由、执行或投影所看到的配置。
    return clone(entry.spec);
  }

  public getExecutor(capId: string): CapabilityExecutor {
    const entry = this.#entries.get(capId);
    if (!entry) {
      throw new Error(`Unknown capability: ${capId}`);
    }
    const executor = this.#executors.get(entry.spec.transport.type);
    if (!executor) {
      throw new Error(
        `No executor registered for transport ${entry.spec.transport.type} (capability ${capId})`,
      );
    }
    return executor;
  }

  public getProjector(capId: string): ResultProjector {
    const registered = this.#projectors.get(capId);
    if (registered) {
      return registered;
    }

    const projector = new DefaultResultProjector(this.getSpec(capId));
    this.#projectors.set(capId, projector);
    return projector;
  }

  public listSidecars(): readonly CognitiveSidecar[] {
    return Object.freeze([...this.#sidecars.values()]);
  }

  /** 并发探活全部能力；任何单项失败都只降级该能力，绝不抛出。 */
  public probeAll(): Promise<CapabilitiesStatusSummary> {
    return this.#serialize(async () => this.#probeAllNow());
  }

  public status(): CapabilitiesStatusSummary {
    const items = [...this.#entries.keys()].map((capId) =>
      this.#health.get(capId) ?? this.#unprobedSnapshot(capId));
    const count = (state: CapabilityHealthState): number =>
      items.filter((item) => item.state === state).length;
    return Object.freeze({
      total: items.length,
      healthy: count("HEALTHY"),
      degraded: count("DEGRADED"),
      disabled: count("DISABLED"),
      ...(this.#lastReloadAt === undefined ? {} : { lastReloadAt: this.#lastReloadAt }),
      ...(this.#reloadError === undefined ? {} : { reloadError: this.#reloadError }),
      items: Object.freeze(items),
    });
  }

  /**
   * 运行时热重载：校验失败时保留旧配置、旧健康与旧连接，仅记录 reloadError；
   * 校验通过则原子替换注册表视图，关闭已移除/已变更的旧连接，并重新探活
   * （未变更但处于 DEGRADED 的能力也会重试，方便补完环境变量后一键恢复）。
   */
  public reloadFromYaml(yamlPath: string): Promise<CapabilityReloadOutcome> {
    return this.#serialize(async () => this.#reloadOnce(yamlPath));
  }

  /** 常驻连接意外退出时把能力标为 DEGRADED，并立刻从 Tier 1 剔除。 */
  public markDegraded(capId: string, reason: string): void {
    const entry = this.#entries.get(capId);
    if (entry === undefined) return;
    const { spec } = entry;
    const enabled = spec.enabled !== false;
    this.#publish(healthSnapshot({
      capId,
      domain: spec.domain,
      transportType: spec.transport.type,
      enabled,
      requiredEnvVars: entry.requiredEnvVars,
      missingEnvVars: entry.missingEnvVars,
      state: enabled ? "DEGRADED" : "DISABLED",
      lastCheckedAt: this.#now().toISOString(),
      ...(enabled ? { error: conciseError(reason) } : {}),
    }));
  }

  /** 关闭全部常驻连接（进程退出或组合根销毁时调用）。 */
  public async close(): Promise<void> {
    const executors = new Set(this.#executors.values());
    await Promise.all([...executors].filter(isClosableExecutor).map(async (executor) => {
      try {
        await executor.closeAll();
      } catch {
        // 关闭失败不能阻断其余资源回收；子进程由传输层自身的 SIGKILL 兜底。
      }
    }));
  }

  async #reloadOnce(yamlPath: string): Promise<CapabilityReloadOutcome> {
    let incoming: Map<string, ResolvedEntry>;
    try {
      incoming = await this.#readManifest(yamlPath);
    } catch (error) {
      const message = conciseError(error);
      this.#reloadError = message;
      return { ok: false, error: message };
    }

    const added: string[] = [];
    const changed: string[] = [];
    const removed: string[] = [];
    for (const [capId, entry] of incoming) {
      const previous = this.#entries.get(capId);
      if (previous === undefined) added.push(capId);
      else if (previous.signature !== entry.signature) changed.push(capId);
    }
    for (const capId of this.#entries.keys()) {
      if (!incoming.has(capId)) removed.push(capId);
    }

    // 先整体替换视图再做任何 I/O：读侧永远看到一致的注册表。
    this.#entries.clear();
    for (const [capId, entry] of incoming) {
      this.#entries.set(capId, entry);
    }
    this.#loadedAt = this.#now().toISOString();
    this.#lastReloadAt = this.#loadedAt;
    this.#reloadError = undefined;
    for (const capId of [...added, ...changed, ...removed]) {
      this.#health.delete(capId);
      this.#projectors.delete(capId);
    }
    // 旧连接异步关闭：close 在第一个 await 之前就同步摘除句柄，不会误伤新连接。
    for (const capId of [...removed, ...changed]) {
      void this.#closeExecutor(capId);
    }

    await this.#probeAllNow();
    return { ok: true, changed: added.length + changed.length + removed.length > 0 };
  }

  async #probeAllNow(): Promise<CapabilitiesStatusSummary> {
    const snapshots = await Promise.all(
      [...this.#entries.keys()].map((capId) => this.#probeOne(capId)),
    );
    for (const snapshot of snapshots) {
      this.#publish(snapshot);
    }
    return this.status();
  }

  async #probeOne(capId: string): Promise<CapabilityHealthSnapshot> {
    const entry = this.#entries.get(capId);
    if (entry === undefined) {
      throw new Error(`Unknown capability: ${capId}`);
    }
    const { spec } = entry;
    const base = {
      capId,
      domain: spec.domain,
      transportType: spec.transport.type,
      enabled: spec.enabled !== false,
      requiredEnvVars: entry.requiredEnvVars,
      missingEnvVars: entry.missingEnvVars,
      lastCheckedAt: this.#now().toISOString(),
    };

    // enabled:false → 不建立任何连接。
    if (spec.enabled === false) {
      return healthSnapshot({ ...base, state: "DISABLED" });
    }
    // 缺密钥 → 既不发起网络请求，也不 spawn 子进程。
    if (entry.missingEnvVars.length > 0) {
      return healthSnapshot({
        ...base,
        state: "DEGRADED",
        error: `缺少环境变量: ${entry.missingEnvVars.join(", ")}`,
      });
    }
    const executor = this.#executors.get(spec.transport.type);
    if (executor === undefined) {
      return healthSnapshot({
        ...base,
        state: "DEGRADED",
        error: `未注册 ${spec.transport.type} 执行器`,
      });
    }

    const timeoutMs = spec.executionPolicy.probeTimeoutMs ?? this.#probeTimeoutMs;
    const controller = new AbortController();
    const startedAt = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 不能只依赖 AbortSignal：第三方执行器可以忽略信号并永久挂起。
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`探活超时（${timeoutMs}ms）`);
        controller.abort(error);
        reject(error);
      }, timeoutMs);
    });

    try {
      const tools = await Promise.race([
        executor.listToolSchemas(spec, controller.signal),
        timeout,
      ]);
      const allowed = new Set(spec.transport.allowedTools);
      const exposedTools = tools
        .map((tool) => tool.name)
        .filter((name) => allowed.has(name));
      const latencyMs = performance.now() - startedAt;
      if (exposedTools.length === 0) {
        await this.#closeExecutor(capId);
        return healthSnapshot({
          ...base,
          state: "DEGRADED",
          latencyMs,
          error: "allowedTools 与服务端工具无交集",
        });
      }
      return healthSnapshot({ ...base, state: "HEALTHY", exposedTools, latencyMs });
    } catch (error) {
      // 失败连接必须关闭：半开的 stdio 子进程不能留在进程组里。
      await this.#closeExecutor(capId);
      return healthSnapshot({
        ...base,
        state: "DEGRADED",
        latencyMs: performance.now() - startedAt,
        error: conciseError(error),
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  #publish(snapshot: CapabilityHealthSnapshot): void {
    this.#health.set(snapshot.capId, snapshot);
    try {
      this.#onHealthChanged?.(snapshot);
    } catch {
      // 观测回调失败不影响健康状态本身。
    }
  }

  #isRoutable(entry: ResolvedEntry): boolean {
    if (entry.spec.enabled === false) return false;
    const health = this.#health.get(entry.spec.capId);
    // 未探活的注册表保持“已登记即可路由”的既有语义（单测与 E2E 夹具不探活）；
    // 组合根在对外服务前必须先 probeAll()。
    return health === undefined || health.state === "HEALTHY";
  }

  #unprobedSnapshot(capId: string): CapabilityHealthSnapshot {
    const entry = this.#entries.get(capId);
    if (entry === undefined) {
      throw new Error(`Unknown capability: ${capId}`);
    }
    const { spec } = entry;
    return healthSnapshot({
      capId,
      domain: spec.domain,
      transportType: spec.transport.type,
      enabled: spec.enabled !== false,
      requiredEnvVars: entry.requiredEnvVars,
      missingEnvVars: entry.missingEnvVars,
      state: spec.enabled === false ? "DISABLED" : "HEALTHY",
      lastCheckedAt: this.#loadedAt,
    });
  }

  async #readManifest(yamlPath: string): Promise<Map<string, ResolvedEntry>> {
    const source = await readFile(yamlPath, "utf8");
    const document = CapabilityManifestSchema.parse(parseYaml(source));
    const entries = new Map<string, ResolvedEntry>();

    // 先在临时 Map 中完成全部冲突检测，再统一提交。这样 YAML 后半段若出现
    // 重复 capId，不会留下“前几条已注册、后几条失败”的半加载状态。
    for (const item of document.capabilities) {
      if (entries.has(item.capId)) {
        throw new Error(`Duplicate capability capId: ${item.capId}`);
      }
      entries.set(item.capId, this.#resolve(item));
    }
    return entries;
  }

  #resolve(item: CapabilityManifestItem): ResolvedEntry {
    const spec = clone(item);
    const resolved = resolveTransportEnv(spec.transport, this.#env);
    const resolvedSpec: CapabilityManifestItem = { ...spec, transport: resolved.transport };
    return {
      spec: resolvedSpec,
      // 签名只用于判断“配置是否变更”，只参与相等比较，从不写日志或对外暴露。
      signature: JSON.stringify(resolvedSpec),
      requiredEnvVars: resolved.requiredEnvVars,
      missingEnvVars: resolved.missingEnvVars,
    };
  }

  /** 关闭某能力在所有可关闭执行器上的常驻连接；失败不影响探活结论。 */
  async #closeExecutor(capId: string): Promise<void> {
    for (const executor of new Set(this.#executors.values())) {
      if (!isClosableExecutor(executor)) continue;
      try {
        await executor.close(capId);
      } catch {
        // 关闭失败由传输层兜底；探活只关心健康结论。
      }
    }
  }

  /** 探活与重载串行执行：并发调用不会让两份健康快照交错覆盖。 */
  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(operation, operation);
    this.#chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
