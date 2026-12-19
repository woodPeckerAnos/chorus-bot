#!/usr/bin/env node
/**
 * 零依赖 MCP stdio stub server（E2E 专用）。
 *
 * 只实现 initialize / tools/list / tools/call，足够验证连接池、探活、
 * 取消与产物落盘；不引入 @modelcontextprotocol/sdk，避免测试依赖安装顺序。
 *
 * 环境变量：
 * - STUB_MCP_DELAY_MS：tools/call 的响应延迟（验证取消与慢任务）
 * - STUB_MCP_TOOLS：逗号分隔的工具名覆盖（验证 allowedTools 交集为空）
 */
import { createInterface } from "node:readline";

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const ALL_TOOLS = [
  { name: "search", description: "返回一段检索文本", inputSchema: { type: "object" } },
  { name: "generate_image", description: "返回一张 PNG", inputSchema: { type: "object" } },
  { name: "secret", description: "不在白名单里的工具", inputSchema: { type: "object" } },
];

const delayMs = Number(process.env["STUB_MCP_DELAY_MS"] ?? "0");
const toolOverride = process.env["STUB_MCP_TOOLS"];
const tools =
  toolOverride === undefined
    ? ALL_TOOLS
    : ALL_TOOLS.filter((tool) => toolOverride.split(",").includes(tool.name));

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const reader = createInterface({ input: process.stdin });
reader.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }

  if (message.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        // 回显客户端请求的版本，避免 SDK 版本升级后协议不匹配。
        protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "chorus-stub-mcp", version: "0.1.0" },
      },
    });
    return;
  }

  if (message.method === "tools/list") {
    send({ jsonrpc: "2.0", id: message.id, result: { tools } });
    return;
  }

  if (message.method === "tools/call") {
    const name = message.params?.name;
    const respond = () => {
      if (name === "generate_image") {
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [
              { type: "image", data: PNG_BASE64, mimeType: "image/png" },
              { type: "text", text: "插画《雨夜和弦》已经完成。" },
            ],
          },
        });
        return;
      }
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          content: [
            { type: "text", text: `检索结果：${String(message.params?.arguments?.query ?? "")}` },
          ],
        },
      });
    };
    if (delayMs > 0) setTimeout(respond, delayMs);
    else respond();
    return;
  }

  // 通知（无 id）不得回复；有 id 的未知方法返回标准错误。
  if (message.id !== undefined) {
    send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
  }
});
