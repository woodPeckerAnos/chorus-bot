import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { EffectScope } from "@chorus-bot/contracts";

import { redactSecrets } from "../env-placeholder.js";
import { processEnvironment, type McpClientLike, type McpTransportConfig } from "../mcp-adapter.js";
import { MAX_ARTIFACT_BYTES, type ExtractedArtifact } from "../mcp-result.js";

export const DEFAULT_CLOSE_TIMEOUT_MS = 6_000;

export function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactSecrets(message.length > 300 ? `${message.slice(0, 300)}…` : message);
}

function abortError(reason: unknown): Error {
  const error = new Error(
    typeof reason === "string" && reason.length > 0 ? reason : "MCP 调用已取消",
  );
  error.name = "AbortError";
  return error;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/**
 * 子域销毁或探活限时造成的 abort 不能原样冒泡：execute / WorkerPool 一律把 AbortError
 * 当成“调用方取消”，会把连接故障伪装成 CANCELLED。只有调用方自己的信号才算取消，
 * 且必须真的由内部信号触发才改写，SDK 自身的 AbortError 保持原样。
 */
export function internalAbortError(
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
export function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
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

export function isReadableStream(value: unknown): value is NodeJS.ReadableStream {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { on?: unknown }).on === "function"
  );
}

export function defaultPoolTransport(spec: McpTransportConfig): unknown {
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

export function defaultClient(): McpClientLike {
  return new Client({
    name: "@chorus-bot/capabilities",
    version: "0.1.0",
  }) as unknown as McpClientLike;
}

// 远端图片转存：仅 https，限制大小，失败时退回透传。
export async function downloadRemoteImage(
  url: string,
  signal: AbortSignal,
  fetchImplOption: typeof fetch | undefined,
  diagnostics: (capId: string, message: string) => void,
): Promise<ExtractedArtifact | undefined> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  // 协议白名单：只拉取 https，拒绝 file:/http: 等一切可能指向内网的协议。
  if (parsed.protocol !== "https:") return undefined;
  const fetchImpl = fetchImplOption ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return undefined;
  try {
    const response = await fetchImpl(parsed, { signal, redirect: "follow" });
    if (!response.ok) {
      diagnostics("remote-image", `下载失败：HTTP ${response.status}`);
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
    diagnostics("remote-image", `下载失败：${describe(error)}`);
    return undefined;
  }
}
