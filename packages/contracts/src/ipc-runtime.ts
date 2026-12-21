import { createInterface } from "node:readline";
import {
  encodeIpcFrame,
  IPC_PROTOCOL_VERSION,
  parseIpcFrame,
  type ExtensionManifest,
  type IpcMethod,
  type IpcRequestFrame,
  type IpcResponseFrame,
  type SysDrainResult,
  type SysPingResult,
} from "./ipc-protocol.js";

export type IpcRequestHandler = (
  params: unknown,
  frame: IpcRequestFrame,
) => Promise<unknown> | unknown;

/** 供外层扩展处理器返回结构化业务/校验错误码（如 SCHEMA_INVALID / NOT_FOUND），避免吞成通用异常或崩进程。 */
export class IpcHandlerError extends Error {
  public readonly code: string;
  public readonly retryable: boolean;
  public readonly details?: unknown;

  public constructor(
    code: string,
    message: string,
    options: ErrorOptions & { readonly retryable?: boolean; readonly details?: unknown } = {},
  ) {
    super(message, options);
    this.name = "IpcHandlerError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.details = options.details;
  }
}

export interface ExtensionIpcServerOptions {
  readonly manifest: ExtensionManifest;
  readonly handlers: Partial<Record<IpcMethod, IpcRequestHandler>>;
  readonly onDrain?: () => Promise<void> | void;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
}

/**
 * 供 Ring 2/3 子进程外层复用的轻量 NDJSON stdio 服务端。
 *
 * 严格隔离协议流与诊断日志：仅协议帧可写往 stdout；所有业务日志与错误均写往 stderr。
 */
export function startExtensionIpcServer(options: ExtensionIpcServerOptions): {
  readonly stop: () => void;
} {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const startedAt = Date.now();
  let pendingCount = 0;
  let draining = false;
  const drainWaiters: Array<() => void> = [];

  const notifyDrainIfIdle = (): void => {
    if (pendingCount === 0 && drainWaiters.length > 0) {
      for (const resolve of drainWaiters.splice(0, drainWaiters.length)) {
        resolve();
      }
    }
  };

  const writeFrame = (frame: IpcResponseFrame): void => {
    try {
      output.write(encodeIpcFrame(frame));
    } catch {
      // 父进程关闭管道后忽略写错误，等待 stdin EOF 退出。
    }
  };

  const handleRequest = async (frame: IpcRequestFrame): Promise<void> => {
    if (frame.method === "sys.hello") {
      writeFrame({
        v: IPC_PROTOCOL_VERSION,
        kind: "res",
        reqId: frame.reqId,
        traceId: frame.traceId,
        ok: true,
        result: options.manifest,
      });
      return;
    }

    if (frame.method === "sys.ping") {
      const result: SysPingResult = {
        rssBytes: process.memoryUsage.rss(),
        pendingCount,
        uptimeMs: Math.max(0, Date.now() - startedAt),
      };
      writeFrame({
        v: IPC_PROTOCOL_VERSION,
        kind: "res",
        reqId: frame.reqId,
        traceId: frame.traceId,
        ok: true,
        result,
      });
      return;
    }

    if (frame.method === "sys.drain") {
      draining = true;
      const remainingMs = Math.max(0, frame.deadlineAt - Date.now());
      if (pendingCount > 0 && remainingMs > 0) {
        await Promise.race([
          new Promise<void>((resolve) => {
            drainWaiters.push(resolve);
          }),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, remainingMs);
            timer.unref?.();
          }),
        ]);
      }
      await options.onDrain?.();
      const result: SysDrainResult = {
        drained: pendingCount === 0,
        remainingPending: pendingCount,
      };
      writeFrame({
        v: IPC_PROTOCOL_VERSION,
        kind: "res",
        reqId: frame.reqId,
        traceId: frame.traceId,
        ok: true,
        result,
      });
      return;
    }

    if (draining) {
      writeFrame({
        v: IPC_PROTOCOL_VERSION,
        kind: "res",
        reqId: frame.reqId,
        traceId: frame.traceId,
        ok: false,
        error: {
          code: "EXTENSION_DRAINING",
          message: `Extension "${options.manifest.extensionId}" is draining`,
          retryable: true,
        },
      });
      return;
    }

    const handler = options.handlers[frame.method];
    if (handler === undefined) {
      writeFrame({
        v: IPC_PROTOCOL_VERSION,
        kind: "res",
        reqId: frame.reqId,
        traceId: frame.traceId,
        ok: false,
        error: {
          code: "METHOD_NOT_SUPPORTED",
          message: `Extension "${options.manifest.extensionId}" does not implement ${frame.method}`,
          retryable: false,
        },
      });
      return;
    }

    pendingCount += 1;
    try {
      const result = await handler(frame.params, frame);
      writeFrame({
        v: IPC_PROTOCOL_VERSION,
        kind: "res",
        reqId: frame.reqId,
        traceId: frame.traceId,
        ok: true,
        result,
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      const code = error instanceof IpcHandlerError ? error.code : "HANDLER_ERROR";
      const retryable = error instanceof IpcHandlerError ? error.retryable : true;
      const details = error instanceof IpcHandlerError ? error.details : undefined;
      process.stderr.write(`[${options.manifest.extensionId}] ${frame.method} error: ${message}\n`);
      writeFrame({
        v: IPC_PROTOCOL_VERSION,
        kind: "res",
        reqId: frame.reqId,
        traceId: frame.traceId,
        ok: false,
        error: {
          code,
          message,
          retryable,
          ...(details === undefined ? {} : { details }),
        },
      });
    } finally {
      pendingCount = Math.max(0, pendingCount - 1);
      notifyDrainIfIdle();
    }
  };

  const rl = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  rl.on("line", (rawLine) => {
    const line = rawLine.trim();
    if (line.length === 0) return;
    let frame: ReturnType<typeof parseIpcFrame>;
    try {
      frame = parseIpcFrame(line);
    } catch (error: unknown) {
      process.stderr.write(
        `[${options.manifest.extensionId}] invalid IPC frame: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
      return;
    }
    if (frame.kind === "req") {
      void handleRequest(frame);
    }
  });

  rl.on("close", () => {
    draining = true;
    notifyDrainIfIdle();
  });

  return {
    stop: () => {
      rl.close();
    },
  };
}
