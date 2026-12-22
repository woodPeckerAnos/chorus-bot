/**
 * MCP 60 秒迟到响应墓碑表单测：验证超时取消后的迟到 JSON-RPC 响应被安全静默吸收，
 * 绝不抛出 `Received a response for an unknown message ID`，且不破坏共享连接健康态。
 */
import type { CapabilityManifestItem } from "@chorus-bot/contracts";
import { describe, expect, it } from "vitest";
import {
  LateResponseTombstoneTracker,
  McpClientPool,
  wrapTransportWithLateResponseTombstone,
  type McpClientLike,
} from "../index.js";
import { makeSpec } from "./fixtures.js";

describe("MCP 60s 迟到响应墓碑表（LateResponseTombstoneTracker + McpClientPool）", () => {
  it("记录取消的 requestId 后，60s 内到达的迟到响应在 transport.onmessage 入口被直接吸收", () => {
    let clock = 1_000;
    const tracker = new LateResponseTombstoneTracker({
      ttlMs: 60_000,
      now: () => clock,
    });

    const forwarded: unknown[] = [];
    const absorbed: Array<string | number> = [];

    const rawTransport: {
      onmessage?: (msg: unknown) => void;
      send: (msg: unknown) => Promise<void>;
    } = {
      send: async () => undefined,
    };

    const guarded = wrapTransportWithLateResponseTombstone(rawTransport, tracker, (id) =>
      absorbed.push(id),
    );
    guarded.onmessage = (msg) => forwarded.push(msg);

    // 发送请求 id=42，随后超时发送 notifications/cancelled
    void guarded.send({ jsonrpc: "2.0", id: 42, method: "tools/call", params: {} });
    void guarded.send({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 42 },
    });

    // 10s 后远端迟到发回 id=42 的响应 -> 必须被拦截吸收，绝不进入 downstream onmessage
    clock += 10_000;
    rawTransport.onmessage?.({ jsonrpc: "2.0", id: 42, result: { content: [] } });
    expect(forwarded).toHaveLength(0);
    expect(absorbed).toEqual([42]);
    expect(tracker.absorbedCount).toBe(1);

    // 正常未取消的请求 id=43 必须照常放行
    void guarded.send({ jsonrpc: "2.0", id: 43, method: "tools/call", params: {} });
    rawTransport.onmessage?.({ jsonrpc: "2.0", id: 43, result: { ok: true } });
    expect(forwarded).toHaveLength(1);

    // 61s 后墓碑自动过期清理
    clock += 61_000;
    expect(tracker.isTombstoned(42)).toBe(false);
  });

  it("McpClientPool 在 callTool 超时中止后吸收迟到响应与 unknown message ID 报错且不标记连接丢失", async () => {
    const diagnostics: string[] = [];
    const connectionLost: string[] = [];
    let deliveredLateToClient = 0;

    interface MockTransport {
      onmessage?: (msg: unknown) => void;
      send: (msg: unknown) => Promise<void>;
      close: () => Promise<void>;
    }

    let rawTransportRef!: MockTransport;
    let clientRef!: McpClientLike;
    let nextId = 1;

    const pool = new McpClientPool({
      diagnostics: (_cap, msg) => diagnostics.push(msg),
      onConnectionLost: (cap, reason) => connectionLost.push(`${cap}:${reason}`),
      transportFactory: () => {
        rawTransportRef = {
          send: async () => undefined,
          close: async () => undefined,
        };
        return rawTransportRef;
      },
      clientFactory: () => {
        let attachedTransport: MockTransport | undefined;
        const handlers = new Map<number, (res: unknown) => void>();
        clientRef = {
          connect: async (transport) => {
            attachedTransport = transport as MockTransport;
            attachedTransport.onmessage = (msg) => {
              deliveredLateToClient += 1;
              const rec = msg as { id?: number };
              if (rec.id !== undefined && !handlers.has(rec.id)) {
                clientRef.onerror?.(
                  new Error(`Received a response for an unknown message ID: ${JSON.stringify(msg)}`),
                );
              }
            };
          },
          listTools: async () => ({
            tools: [{ name: "tavily_search", description: "search", inputSchema: { type: "object" } }],
          }),
          callTool: async (_params, _schema, options) => {
            const id = nextId++;
            await attachedTransport?.send({ jsonrpc: "2.0", id, method: "tools/call" });
            return await new Promise((_resolve, reject) => {
              handlers.set(id, () => undefined);
              options?.signal?.addEventListener(
                "abort",
                () => {
                  handlers.delete(id);
                  void attachedTransport?.send({
                    jsonrpc: "2.0",
                    method: "notifications/cancelled",
                    params: { requestId: id },
                  });
                  const err = new Error("aborted");
                  err.name = "AbortError";
                  reject(err);
                },
                { once: true },
              );
            });
          },
          close: async () => undefined,
        };
        return clientRef;
      },
    });

    const spec: CapabilityManifestItem = makeSpec("realtime_search");
    spec.transport = {
      type: "mcp_streamable_http",
      endpoint: "https://mcp.example.test/mcp",
      allowedTools: ["tavily_search"],
    };

    try {
      const controller = new AbortController();
      const pending = pool.execute({
        actionId: "job_01",
        spec,
        toolName: "tavily_search",
        args: { query: "gold" },
        signal: controller.signal,
      });

      await new Promise((resolve) => setTimeout(resolve, 15));
      controller.abort("timeout");
      const cancelled = await pending;
      expect(cancelled.status).toBe("CANCELLED");

      // 模拟远端 MCP 服务端在超时后迟到返回 id=1 的响应
      rawTransportRef.onmessage?.({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: "late gold price" }] },
      });

      // 迟到响应在传输包装层即被吸收，绝不触达 SDK client，也不产生 unknown message ID 错误
      expect(deliveredLateToClient).toBe(0);
      expect(diagnostics.some((line) => line.includes("unknown message ID"))).toBe(false);
      expect(connectionLost).toEqual([]);
      expect(pool.has("realtime_search")).toBe(true);
    } finally {
      await pool.closeAll();
    }
  });
});
