import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  EffectScope,
  resolveProbeTimeoutMs,
  type CapabilityExecutor,
  type CapabilityManifestItem,
  type ScopeSnapshot,
  type ToolJsonSchema,
  type WorkerStepUpdate,
} from "@chorus-bot/contracts";

import { redactSecrets } from "./env-placeholder.js";
import {
  McpToolNotAllowedError,
  mcpTransport,
  processEnvironment,
  toolSchemas,
  type McpClientLike,
  type McpTransportConfig,
} from "./mcp-adapter.js";
import {
  MAX_ARTIFACT_BYTES,
  readMcpResult,
  type ExtractedArtifact,
} from "./mcp-result.js";

export interface McpClientPoolOptions {
  readonly clientFactory?: () => McpClientLike;
  readonly transportFactory?: (spec: McpTransportConfig) => unknown;
  /** 诊断日志器；stdio 子进程的 stderr 只会进这里，绝不透出到主进程 stdout。 */
  readonly diagnostics?: (capId: string, message: string) => void;
  /** 连接意外退出时回调；注册表据此把能力标为 DEGRADED。 */
  readonly onConnectionLost?: (capId: string, reason: string) => void;
  /** 单个连接 close 的兜底限时；超时后对仍存活的 stdio 子进程发 SIGKILL。 */
  readonly closeTimeoutMs?: number;
  /** 远端图片转存用；默认全局 fetch。 */
  readonly fetchImpl?: typeof fetch;
  /** 父作用域；缺省时自建独立作用域，既有调用方无需改动。 */
  readonly parentScope?: EffectScope;
}

interface PooledConnection {
  readonly capId: string;
  readonly signature: string;
  readonly generation: number;
  readonly client: McpClientLike;
  readonly transport: unknown;
  /** 该连接独占的子域：连接、探活信号与清理项全部挂在它下面。 */
  readonly scope: EffectScope;
  tools: readonly ToolJsonSchema[] | undefined;
  closed: boolean;
  /**
   * 传输层已自行关闭（如子进程意外退出）。此时清理项只回收信号与子域节点，
   * 不得再调用 client.close()/transport.close()，否则会对已死的句柄二次关闭。
   */
  transportClosed: boolean;
}

const DEFAULT_CLOSE_TIMEOUT_MS = 6_000;

function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactSecrets(message.length > 300 ? `${message.slice(0, 300)}…` : message);
}

function abortError(reason: unknown): Error {
  const error = new Error(typeof reason === "string" && reason.length > 0 ? reason : "MCP 调用已取消");
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/**
 * 子域销毁或探活限时造成的 abort 不能原样冒泡：execute / WorkerPool 一律把 AbortError
 * 当成“调用方取消”，会把连接故障伪装成 CANCELLED。只有调用方自己的信号才算取消，
 * 且必须真的由内部信号触发才改写，SDK 自身的 AbortError 保持原样。
 */
function internalAbortError(
  error: unknown,
  scope: EffectScope,
  probeSignal: AbortSignal | undefined,
  probeTimeoutMs: number,
  signal: AbortSignal | undefined,
): unknown {
  if (!isAbortError(error) || signal?.aborted) return error;
  if (scope.signal.aborted) return new Error("MCP 连接已被销毁");
  if (probeSignal?.aborted) return new Error(`探活超时（${probeTimeoutMs}ms）`);
  return error;
}

/**
 * 取消时立即 settle，且永不采纳原 Promise 之后的滞回结果。
 *
 * 底层调用即使忽略 AbortSignal，它的 resolve/reject 也已被这里的 then 接管：
 * 既不会形成 unhandled rejection，也无法越过已经 settle 的 race。
 */
function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(abortError(signal.reason));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortError(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function isReadableStream(value: unknown): value is NodeJS.ReadableStream {
  return typeof value === "object" && value !== null
    && typeof (value as { on?: unknown }).on === "function";
}

function defaultPoolTransport(spec: McpTransportConfig): unknown {
  switch (spec.type) {
    case "mcp_stdio":
      // stderr 必须走管道：默认 inherit 会把子进程噪声直接灌进主进程终端。
      return new StdioClientTransport({
        command: spec.command,
        args: [...spec.args],
        env: { ...processEnvironment(), ...spec.env },
        stderr: "pipe",
      });
    case "mcp_streamable_http":
      return new StreamableHTTPClientTransport(new URL(spec.endpoint), {
        requestInit: { ...(spec.headers ? { headers: spec.headers } : {}) },
      });
    case "mcp_sse":
      return new SSEClientTransport(new URL(spec.endpoint), {
        requestInit: { ...(spec.headers ? { headers: spec.headers } : {}) },
      });
  }
}

function defaultClient(): McpClientLike {
  return new Client({
    name: "@chorus-bot/capabilities",
    version: "0.1.0",
  }) as unknown as McpClientLike;
}

/**
 * 常驻 MCP 连接池：按 capId 复用已握手的 Client + Transport 与 tools/list 结果。
 *
 * 按次 spawn 会给每次工具调用叠加 2~5 秒冷启动，并留下僵尸子进程；这里让连接
 * 跨调用存活，只在配置变更、意外退出或显式关闭时重建。连接池同时是
 * CapabilityExecutor：注册到 mcp_stdio / mcp_streamable_http / mcp_sse 三种传输。
 */
export class McpClientPool implements CapabilityExecutor {
  readonly #clientFactory: () => McpClientLike;
  readonly #transportFactory: (spec: McpTransportConfig) => unknown;
  readonly #diagnostics: (capId: string, message: string) => void;
  readonly #onConnectionLost: ((capId: string, reason: string) => void) | undefined;
  readonly #closeTimeoutMs: number;
  readonly #fetchImpl: typeof fetch | undefined;
  /** 连接池自身的作用域；每个 capId 的连接是它的 `cap:<capId>` 子域。 */
  readonly #scope: EffectScope;

  readonly #connections = new Map<string, PooledConnection>();
  readonly #connecting = new Map<string, Promise<PooledConnection>>();
  #generation = 0;

  public constructor(options: McpClientPoolOptions = {}) {
    this.#clientFactory = options.clientFactory ?? defaultClient;
    this.#transportFactory = options.transportFactory ?? defaultPoolTransport;
    this.#diagnostics = options.diagnostics
      ?? ((capId, message) => console.error(`[mcp:${capId}] ${redactSecrets(message)}`));
    this.#onConnectionLost = options.onConnectionLost;
    this.#closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
    this.#fetchImpl = options.fetchImpl;
    this.#scope = options.parentScope?.fork("mcp-pool") ?? new EffectScope("mcp-pool");
  }

  /** 组合根据此把连接池挂进统一的作用域树。 */
  public get scope(): EffectScope {
    return this.#scope;
  }

  /** 诊断视图：/api/debug/scopes 用它确认没有残留的 `cap:*` 子域。 */
  public scopesSnapshot(): ScopeSnapshot {
    return this.#scope.snapshot();
  }

  /** 当前持有常驻连接的 capId；探活与诊断用。 */
  public connectedCapIds(): readonly string[] {
    return Object.freeze([...this.#connections.keys()]);
  }

  public has(capId: string): boolean {
    return this.#connections.has(capId);
  }

  public async listToolSchemas(
    spec: CapabilityManifestItem,
    signal?: AbortSignal,
  ): Promise<readonly ToolJsonSchema[]> {
    const transport = mcpTransport(spec);
    const allowed = new Set(transport.allowedTools);
    const probeTimeoutMs = resolveProbeTimeoutMs(spec);
    return this.#withConnection(spec.capId, transport, probeTimeoutMs, signal, async (connection) => {
      if (connection.tools !== undefined) {
        return connection.tools;
      }
      // 探活与握手共享同一组信号：子域销毁（evict / 替换 / 连接丢失）必须能立刻中止 tools/list。
      const probeSignal = this.#probeSignal(connection, probeTimeoutMs, signal);
      let result: unknown;
      try {
        result = await raceWithAbort(
          connection.client.listTools(undefined, { signal: probeSignal }),
          probeSignal,
        );
      } catch (error) {
        throw internalAbortError(error, connection.scope, probeSignal, probeTimeoutMs, signal);
      }
      // 只缓存 allowedTools 交集：manifest 之外的服务端工具永远不进入 Tier 2。
      const tools = Object.freeze(toolSchemas(result, allowed));
      connection.tools = tools;
      return tools;
    });
  }

  public async execute(input: {
    readonly actionId: string;
    readonly spec: CapabilityManifestItem;
    readonly toolName: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly signal: AbortSignal;
    readonly onStepClue?: (update: WorkerStepUpdate) => Promise<void>;
  }): Promise<WorkerStepUpdate> {
    const transport = mcpTransport(input.spec);
    input.signal.throwIfAborted();
    if (!transport.allowedTools.includes(input.toolName)) {
      throw new McpToolNotAllowedError(input.toolName);
    }

    let result: unknown;
    try {
      result = await this.#withConnection(
        input.spec.capId,
        transport,
        resolveProbeTimeoutMs(input.spec),
        input.signal,
        (connection) =>
          // SDK 在 abort 时会尽力发送 notifications/cancelled；race 保证本地立即返回，
          // 远端滞回结果一律丢弃。
          raceWithAbort(
            connection.client.callTool(
              { name: input.toolName, arguments: structuredClone(input.args) },
              undefined,
              { signal: input.signal },
            ),
            input.signal,
          ),
      );
    } catch (error) {
      if (isAbortError(error) || input.signal.aborted) {
        return McpClientPool.cancelled(input);
      }
      throw error;
    }
    if (input.signal.aborted) {
      return McpClientPool.cancelled(input);
    }

    const view = readMcpResult(result);
    let artifact = view.artifact;
    if (
      artifact === undefined
      && view.remoteImageUrl !== undefined
      && input.spec.projectionRule.storeArtifact
    ) {
      // 第三方临时链接会过期：按配置转存本地，失败则退回 https 透传。
      artifact = await this.#downloadRemoteImage(view.remoteImageUrl, input.signal);
    }
    if (input.signal.aborted) {
      return McpClientPool.cancelled(input);
    }

    const passthroughUrl = artifact === undefined ? view.remoteImageUrl : undefined;
    return {
      actionId: input.actionId,
      capId: input.spec.capId,
      status: view.isError ? "FAILED" : "DONE",
      summary: view.summary,
      rawPayload: {
        ...view.rawPayload,
        ...(view.remoteImageUrl === undefined ? {} : { remoteImageUrl: view.remoteImageUrl }),
        ...(passthroughUrl === undefined ? {} : { artifactUrl: passthroughUrl }),
      },
      ...(artifact === undefined ? {} : { artifact }),
      ...(view.isError ? { errorCode: "MCP_TOOL_ERROR" } : {}),
    };
  }

  /** 销毁单个 capId 的子域（连接 + 传输 + 探活信号）；调用方无需等待即可继续建立新连接。 */
  public async evict(capId: string, reason = "evicted"): Promise<void> {
    const connection = this.#connections.get(capId);
    // 同步摘除：此后同一 capId 的新连接不会被这次关闭误伤。
    this.#connections.delete(capId);
    if (connection === undefined) {
      return;
    }
    connection.closed = true;
    await connection.scope.dispose(reason);
  }

  /** 注册表的 ClosableExecutor 依赖 close/closeAll；close 只是 evict 的别名。 */
  public async close(capId: string): Promise<void> {
    await this.evict(capId, "closed");
  }

  /** 销毁整个连接池作用域；关闭期间仍在握手的连接会在完成后立即被回收。 */
  public async closeAll(): Promise<void> {
    this.#generation += 1;
    // 先同步置位再销毁：作用域销毁触发的 onclose 不会被误报成“连接丢失”。
    for (const connection of this.#connections.values()) {
      connection.closed = true;
    }
    this.#connections.clear();
    await this.#scope.dispose("pool closed");
  }

  async #withConnection<T>(
    capId: string,
    transport: McpTransportConfig,
    probeTimeoutMs: number,
    signal: AbortSignal | undefined,
    operation: (connection: PooledConnection) => Promise<T>,
  ): Promise<T> {
    const connection = await this.#acquire(capId, transport, probeTimeoutMs, signal);
    try {
      return await operation(connection);
    } catch (error) {
      // 先判定中止原因再销毁子域：销毁后 scope.signal 必然 aborted，会把探活超时误判成销毁。
      const normalized = internalAbortError(error, connection.scope, undefined, probeTimeoutMs, signal);
      // 调用方取消不拆共享连接（取消是按请求的）；真正的协议/连接错误才丢弃句柄。
      if (!signal?.aborted && !connection.closed) {
        connection.closed = true;
        if (this.#connections.get(capId) === connection) {
          this.#connections.delete(capId);
        }
        await connection.scope.dispose("operation failed");
      }
      throw normalized;
    }
  }

  /** 子域信号 + 探活限时 + 调用方信号：三者任一中止都立即止损。 */
  #probeSignal(
    connection: PooledConnection,
    probeTimeoutMs: number,
    signal: AbortSignal | undefined,
  ): AbortSignal {
    return AbortSignal.any([
      connection.scope.signal,
      AbortSignal.timeout(probeTimeoutMs),
      ...(signal ? [signal] : []),
    ]);
  }

  async #acquire(
    capId: string,
    transport: McpTransportConfig,
    probeTimeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<PooledConnection> {
    signal?.throwIfAborted();
    const signature = JSON.stringify(transport);
    const existing = this.#connections.get(capId);
    if (existing !== undefined) {
      if (!existing.closed && existing.signature === signature) {
        return existing;
      }
      // 配置已变更或旧连接已失效：先同步摘除旧句柄，新连接不等待旧子进程退出。
      this.#connections.delete(capId);
      existing.closed = true;
      void existing.scope.dispose("replaced");
    }

    const pending = this.#connecting.get(capId);
    if (pending !== undefined) {
      return raceWithAbort(pending, signal);
    }
    const connecting = this.#connect(capId, transport, signature, probeTimeoutMs, signal);
    this.#connecting.set(capId, connecting);
    try {
      return await raceWithAbort(connecting, signal);
    } finally {
      if (this.#connecting.get(capId) === connecting) {
        this.#connecting.delete(capId);
      }
    }
  }

  async #connect(
    capId: string,
    transport: McpTransportConfig,
    signature: string,
    probeTimeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<PooledConnection> {
    const capScope = this.#scope.fork(`cap:${capId}`);
    const client = this.#clientFactory();
    const transportInstance = this.#transportFactory(transport);
    const connection: PooledConnection = {
      capId,
      signature,
      generation: this.#generation,
      client,
      transport: transportInstance,
      scope: capScope,
      tools: undefined,
      closed: false,
      transportClosed: false,
    };
    // 先登记清理、再建立连接：半开握手（已 spawn 的 stdio 子进程）也一定能被回收。
    this.#registerCleanup(connection);
    this.#attachLifecycle(connection);

    const connectSignal = this.#probeSignal(connection, probeTimeoutMs, signal);
    try {
      // 子域已销毁（pool 已关闭）时不再发起握手，避免在已死的域里再 spawn 子进程。
      if (connection.scope.signal.aborted) {
        throw new Error("MCP 连接在握手完成前已被关闭");
      }
      await raceWithAbort(
        client.connect(transportInstance, { signal: connectSignal }),
        connectSignal,
      );
    } catch (error) {
      // 先判定中止原因再销毁子域：销毁后 scope.signal 必然 aborted，会把探活超时误判成销毁。
      const normalized = internalAbortError(error, capScope, connectSignal, probeTimeoutMs, signal);
      // 连接失败：子域必须回收，绝不留孤儿 stdio 子进程。
      connection.closed = true;
      await capScope.dispose("probe failed");
      // 栅栏优先：握手期间 pool 已关闭时报统一语义，不泄漏底层 abort 细节。
      if (connection.generation !== this.#generation) {
        throw new Error("MCP 连接在握手完成前已被关闭");
      }
      throw normalized;
    }
    if (connection.closed || connection.generation !== this.#generation) {
      connection.closed = true;
      await capScope.dispose("closed during handshake");
      throw new Error("MCP 连接在握手完成前已被关闭");
    }
    // 原子替换映射：旧子域异步销毁，新连接不等待旧子进程退出。
    const previous = this.#connections.get(capId);
    this.#connections.set(capId, connection);
    if (previous !== undefined && previous !== connection) {
      previous.closed = true;
      void previous.scope.dispose("replaced");
    }
    this.#diagnostics(capId, "连接已建立");
    return connection;
  }

  /**
   * 清理项按 LIFO 执行：先登记 transport 兜底、再登记 client，销毁时先 client.close()
   * 再兜底 transport.close()。显式 timeoutMs 让 close 竞速 + SIGKILL 兜底跑完，
   * 不被作用域默认的 3s 单步守卫提前截断。
   */
  #registerCleanup(connection: PooledConnection): void {
    const stepTimeoutMs = this.#closeTimeoutMs + 1_000;
    connection.scope.onDispose("transport.close", async () => {
      if (connection.transportClosed) return;
      await this.#closeTransport(connection);
    }, stepTimeoutMs);
    connection.scope.onDispose("client.close", async () => {
      if (connection.transportClosed) return;
      await this.#closeClient(connection);
    }, stepTimeoutMs);
  }

  #attachLifecycle(connection: PooledConnection): void {
    const { client, transport, capId } = connection;
    client.onclose = () => this.#handleLost(connection, "MCP 连接已关闭");
    client.onerror = (error) => {
      // 主动关闭时传输层会再报一次 AbortError；那不是连接故障，不写诊断。
      if (connection.closed) return;
      this.#diagnostics(capId, `连接错误：${describe(error)}`);
    };
    const stderr = (transport as { stderr?: unknown } | null)?.stderr;
    if (isReadableStream(stderr)) {
      stderr.on("data", (chunk: unknown) => {
        const text = String(chunk).trimEnd();
        if (text.length > 0) this.#diagnostics(capId, `[stderr] ${text}`);
      });
      // stderr 流的 error 事件若无人监听会直接抛；诊断通道自身不能打断主流程。
      stderr.on("error", () => undefined);
    }
  }

  #handleLost(connection: PooledConnection, reason: string): void {
    if (connection.closed) return;
    connection.closed = true;
    // 传输层已自行关闭：清理项必须跳过 close，只回收信号与子域节点。
    connection.transportClosed = true;
    if (this.#connections.get(connection.capId) === connection) {
      this.#connections.delete(connection.capId);
    }
    // 子域已中止说明这次 onclose 是我们自己销毁触发的（父域停机 / evict / closeAll），
    // 不是连接意外退出，不能把能力误标成 DEGRADED。
    if (!connection.scope.signal.aborted) {
      this.#diagnostics(connection.capId, reason);
      this.#onConnectionLost?.(connection.capId, reason);
    }
    void connection.scope.dispose("connection lost");
  }

  async #closeClient(connection: PooledConnection): Promise<void> {
    // SDK 的 stdio close 会先 end stdin 再等子进程自然退出（最长 2000ms 的窗口）。
    // 挂起 tools/call 的子进程会把整个窗口吃满；SIGTERM 本就是 SDK 的下一步升级，
    // 这里直接发出，把优雅退出压缩到毫秒级，拒不退出的仍由 SDK SIGKILL 与 #forceKill 兜底。
    this.#sigtermChild(connection);
    try {
      await this.#raceClose(() => connection.client.close());
    } catch (error) {
      this.#diagnostics(connection.capId, `关闭连接失败：${describe(error)}`);
      this.#forceKill(connection);
    }
  }

  /** 对仍存活的 stdio 子进程抢先发 SIGTERM；非 stdio 传输（无 pid）与已死句柄直接跳过。 */
  #sigtermChild(connection: PooledConnection): void {
    if (connection.transportClosed) return;
    const pid = (connection.transport as { pid?: unknown } | null)?.pid;
    if (typeof pid !== "number") return;
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // 进程已退出；无需处理。
    }
  }

  /** client.close() 成功后的兜底：自定义传输可能不随 client 一起释放。 */
  async #closeTransport(connection: PooledConnection): Promise<void> {
    const transport = connection.transport as { close?: () => unknown } | null | undefined;
    const close = transport?.close;
    if (typeof close !== "function") return;
    try {
      await this.#raceClose(async () => {
        await close.call(transport);
      });
    } catch (error) {
      this.#diagnostics(connection.capId, `关闭传输失败：${describe(error)}`);
      this.#forceKill(connection);
    }
  }

  /** close 的兜底限时；超时后由调用方对仍存活的 stdio 子进程发 SIGKILL。 */
  async #raceClose(close: () => Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        close(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(`关闭超时（${this.#closeTimeoutMs}ms）`)),
            this.#closeTimeoutMs,
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** SDK 的 stdio close 已含 SIGTERM→SIGKILL 升级；这里只兜底自定义传输与超时。 */
  #forceKill(connection: PooledConnection): void {
    const pid = (connection.transport as { pid?: unknown } | null)?.pid;
    if (typeof pid !== "number") return;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 进程已退出；无需处理。
    }
  }

  async #downloadRemoteImage(
    url: string,
    signal: AbortSignal,
  ): Promise<ExtractedArtifact | undefined> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return undefined;
    }
    // 协议白名单：只拉取 https，拒绝 file:/http: 等一切可能指向内网的协议。
    if (parsed.protocol !== "https:") return undefined;
    const fetchImpl = this.#fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") return undefined;
    try {
      const response = await fetchImpl(parsed, { signal, redirect: "follow" });
      if (!response.ok) {
        this.#diagnostics("remote-image", `下载失败：HTTP ${response.status}`);
        return undefined;
      }
      const mimeType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (mimeType === undefined || !mimeType.startsWith("image/")) return undefined;
      const declared = Number(response.headers.get("content-length") ?? "0");
      if (Number.isFinite(declared) && declared > MAX_ARTIFACT_BYTES) return undefined;
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_ARTIFACT_BYTES) return undefined;
      return { bytes, mimeType };
    } catch (error) {
      this.#diagnostics("remote-image", `下载失败：${describe(error)}`);
      return undefined;
    }
  }

  private static cancelled(input: {
    readonly actionId: string;
    readonly spec: CapabilityManifestItem;
  }): WorkerStepUpdate {
    return {
      actionId: input.actionId,
      capId: input.spec.capId,
      status: "CANCELLED",
      summary: "MCP 调用已取消。",
      errorCode: "CANCELLED",
    };
  }
}
