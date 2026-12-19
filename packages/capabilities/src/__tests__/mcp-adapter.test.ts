import { describe, expect, it } from "vitest";

import {
  McpAdapter,
  McpToolNotAllowedError,
  type McpClientLike,
  type McpRequestOptions,
} from "../mcp-adapter.js";
import { makeSpec } from "./fixtures.js";

function mcpSpec() {
  const spec = makeSpec("mcp.research");
  spec.transport = {
    type: "mcp_streamable_http",
    endpoint: "https://example.test/mcp",
    allowedTools: ["search"],
  };
  return spec;
}

describe("McpAdapter", () => {
  it("filters schemas, executes allowed tools and forwards AbortSignal", async () => {
    const controller = new AbortController();
    let connectSignal: AbortSignal | undefined;
    let listSignal: AbortSignal | undefined;
    let callSignal: AbortSignal | undefined;
    let closeCount = 0;
    const transport = { transport: "fake" };
    const client: McpClientLike = {
      connect: async (_transport, options?: McpRequestOptions) => {
        connectSignal = options?.signal;
      },
      listTools: async (_params, options?: McpRequestOptions) => {
        listSignal = options?.signal;
        return {
          tools: [
            { name: "search", description: "Search", inputSchema: { type: "object" } },
            { name: "secret", description: "Hidden", inputSchema: { type: "object" } },
          ],
        };
      },
      callTool: async (params, _schema, options?: McpRequestOptions) => {
        callSignal = options?.signal;
        expect(params).toEqual({ name: "search", arguments: { query: "chorus" } });
        return { content: [{ type: "text", text: "result text" }] };
      },
      close: async () => {
        closeCount += 1;
      },
    };
    const adapter = new McpAdapter({
      clientFactory: () => client,
      transportFactory: () => transport,
    });
    const spec = mcpSpec();

    expect(await adapter.listToolSchemas(spec, controller.signal)).toEqual([
      { name: "search", description: "Search", inputSchema: { type: "object" } },
    ]);
    const result = await adapter.execute({
      actionId: "mcp-action",
      spec,
      toolName: "search",
      args: { query: "chorus" },
      signal: controller.signal,
    });

    expect(result).toMatchObject({
      actionId: "mcp-action",
      capId: "mcp.research",
      status: "DONE",
      summary: "result text",
    });
    expect(connectSignal).toBe(controller.signal);
    expect(listSignal).toBe(controller.signal);
    expect(callSignal).toBe(controller.signal);
    expect(closeCount).toBe(2);
  });

  it("rejects a non-whitelisted tool before opening a client", async () => {
    let clients = 0;
    const adapter = new McpAdapter({
      clientFactory: () => {
        clients += 1;
        throw new Error("must not connect");
      },
      transportFactory: () => ({}),
    });

    await expect(
      adapter.execute({
        actionId: "mcp-action",
        spec: mcpSpec(),
        toolName: "secret",
        args: {},
        signal: new AbortController().signal,
      }),
    ).rejects.toBeInstanceOf(McpToolNotAllowedError);
    expect(clients).toBe(0);
  });

  it("maps MCP tool errors to FAILED", async () => {
    const client: McpClientLike = {
      connect: async () => undefined,
      listTools: async () => ({ tools: [] }),
      callTool: async () => ({
        isError: true,
        content: [{ type: "text", text: "upstream error" }],
      }),
      close: async () => undefined,
    };
    const adapter = new McpAdapter({ clientFactory: () => client, transportFactory: () => ({}) });
    const update = await adapter.execute({
      actionId: "mcp-action",
      spec: mcpSpec(),
      toolName: "search",
      args: {},
      signal: new AbortController().signal,
    });
    expect(update).toMatchObject({
      status: "FAILED",
      summary: "upstream error",
      errorCode: "MCP_TOOL_ERROR",
    });
  });
});
