/**
 * `@chorus-bot/capabilities` 公共入口：统一导出注册表、默认投影器、worker pool、
 * MCP adapter/client pool、本地执行器与测试辅助。详细实现位于相邻模块及其子目录。
 */
export * from "./registry.js";
export * from "./default-projector.js";
export * from "./worker-pool.js";
export * from "./mcp-adapter.js";
export * from "./mcp-client-pool.js";
export * from "./mcp-client-pool/tombstone-transport.js";
export * from "./mcp-result.js";
export * from "./env-placeholder.js";
export * from "./local-executor.js";
export * from "./testing.js";
