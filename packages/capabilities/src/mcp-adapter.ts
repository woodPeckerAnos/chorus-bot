import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  CapabilityExecutor,
  CapabilityManifestItem,
  ToolJsonSchema,
  TransportConfig,
  WorkerStepUpdate,
} from "@chorus-bot/contracts";

export type McpTransportConfig = Extract<
  TransportConfig,
  { type: "mcp_stdio" | "mcp_streamable_http" | "mcp_sse" }
>;

export interface McpRequestOptions {
  readonly signal?: AbortSignal;
}

/** 最小 SDK client 表面；让传输细节可替换，也避免测试必须启动真实 MCP 进程。 */
export interface McpClientLike {
  connect(transport: unknown, options?: McpRequestOptions): Promise<void>;
  listTools(params?: undefined, options?: McpRequestOptions): Promise<unknown>;
  callTool(
    params: { name: string; arguments: Record<string, unknown> },
    resultSchema?: undefined,
    options?: McpRequestOptions,
  ): Promise<unknown>;
  close(): Promise<void>;
  /** 连接池据此感知意外退出；单次连接用的适配器可以不实现。 */
  onclose?: () => void;
  onerror?: (error: Error) => void;
}

export interface McpAdapterOptions {
  readonly clientFactory?: () => McpClientLike;
  readonly transportFactory?: (spec: McpTransportConfig) => unknown;
}

export class McpToolNotAllowedError extends Error {
  public override readonly name = "McpToolNotAllowedError";
  public readonly code = "MCP_TOOL_NOT_ALLOWED";

  public constructor(toolName: string) {
    super(`MCP tool is not in allowedTools: ${toolName}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function processEnvironment(): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  // 确保非登录子 Shell 启动时也能解析常见用户级工具目录（例如 ~/.local/bin 下的 uvx 与 /opt/homebrew/bin）。
  const currentPath = env["PATH"] ?? "";
  const segments = currentPath.split(delimiter).filter((item) => item.length > 0);
  const extraDirs = [join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  for (const dir of extraDirs) {
    if (!segments.includes(dir)) {
      segments.push(dir);
    }
  }
  env["PATH"] = segments.join(delimiter);
  return env;
}

function defaultTransport(spec: McpTransportConfig): unknown {
  switch (spec.type) {
    case "mcp_stdio":
      return new StdioClientTransport({
        command: spec.command,
        args: [...spec.args],
        env: { ...processEnvironment(), ...spec.env },
      });
    case "mcp_streamable_http":
      return new StreamableHTTPClientTransport(new URL(spec.endpoint), {
        requestInit: {
          ...(spec.headers ? { headers: spec.headers } : {}),
        },
      });
    case "mcp_sse":
      return new SSEClientTransport(new URL(spec.endpoint), {
        requestInit: {
          ...(spec.headers ? { headers: spec.headers } : {}),
        },
      });
  }
}

function defaultClient(): McpClientLike {
  return new Client({
    name: "@chorus-bot/capabilities",
    version: "0.1.0",
  }) as unknown as McpClientLike;
}

export function mcpTransport(spec: CapabilityManifestItem): McpTransportConfig {
  if (spec.transport.type === "local_ts") {
    throw new TypeError("McpAdapter cannot execute local_ts transport");
  }
  return spec.transport;
}

export function toolSchemas(
  value: unknown,
  allowedTools: ReadonlySet<string>,
): readonly ToolJsonSchema[] {
  if (!isRecord(value) || !Array.isArray(value["tools"])) {
    throw new Error("MCP listTools returned an invalid result");
  }

  return value["tools"].flatMap((candidate): ToolJsonSchema[] => {
    if (!isRecord(candidate) || typeof candidate["name"] !== "string") {
      return [];
    }
    if (!allowedTools.has(candidate["name"])) {
      return [];
    }
    const inputSchema = isRecord(candidate["inputSchema"])
      ? structuredClone(candidate["inputSchema"])
      : { type: "object" };
    return [
      {
        name: candidate["name"],
        description: typeof candidate["description"] === "string" ? candidate["description"] : "",
        inputSchema,
      },
    ];
  });
}

function resultPayload(value: unknown): Readonly<Record<string, unknown>> {
  if (isRecord(value)) {
    return structuredClone(value);
  }
  return { value: value === undefined ? null : String(value) };
}

function resultSummary(payload: Readonly<Record<string, unknown>>): string {
  const content = payload["content"];
  if (Array.isArray(content)) {
    const text = content.flatMap((part): string[] => {
      if (isRecord(part) && part["type"] === "text" && typeof part["text"] === "string") {
        return [part["text"]];
      }
      return [];
    });
    if (text.length > 0) {
      return text.join("\n");
    }
  }

  const structured = payload["structuredContent"];
  if (structured !== undefined) {
    return JSON.stringify(structured) ?? "MCP tool completed";
  }
  return JSON.stringify(payload) ?? "MCP tool completed";
}

export class McpAdapter implements CapabilityExecutor {
  readonly #clientFactory: () => McpClientLike;
  readonly #transportFactory: (spec: McpTransportConfig) => unknown;

  public constructor(options: McpAdapterOptions = {}) {
    this.#clientFactory = options.clientFactory ?? defaultClient;
    this.#transportFactory = options.transportFactory ?? defaultTransport;
  }

  async #withClient<T>(
    spec: McpTransportConfig,
    signal: AbortSignal | undefined,
    operation: (client: McpClientLike) => Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    const client = this.#clientFactory();
    const transport = this.#transportFactory(spec);
    try {
      await client.connect(transport, signal ? { signal } : undefined);
      return await operation(client);
    } finally {
      // close 是资源清理而非业务结果。若 connect/callTool 已失败，不能用 close
      // 的二次异常覆盖真正原因；单独 catch 也确保 finally 不产生悬空 rejection。
      try {
        await client.close();
      } catch {
        // 清理失败没有可靠的异步上报通道，由 SDK/transport 自身记录诊断。
      }
    }
  }

  public listToolSchemas(
    spec: CapabilityManifestItem,
    signal?: AbortSignal,
  ): Promise<readonly ToolJsonSchema[]> {
    const transport = mcpTransport(spec);
    const allowed = new Set(transport.allowedTools);
    return this.#withClient(transport, signal, async (client) => {
      const result = await client.listTools(undefined, signal ? { signal } : undefined);
      return toolSchemas(result, allowed);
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

    const result = await this.#withClient(transport, input.signal, (client) =>
      client.callTool({ name: input.toolName, arguments: structuredClone(input.args) }, undefined, {
        signal: input.signal,
      }),
    );
    const rawPayload = resultPayload(result);
    const summary = resultSummary(rawPayload);
    const failed = rawPayload["isError"] === true;

    return {
      actionId: input.actionId,
      capId: input.spec.capId,
      status: failed ? "FAILED" : "DONE",
      summary,
      rawPayload,
      ...(failed ? { errorCode: "MCP_TOOL_ERROR" } : {}),
    };
  }
}

/** 语义等价别名，便于按 CapabilityExecutor 的命名习惯注入 registry。 */
export { McpAdapter as McpExecutor };
