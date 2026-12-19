import { throwIfAborted } from "../../abort.js";
import { LlmProviderError } from "../../errors.js";
import { markLlmFirstRawSse } from "../../trace.js";
import { asObject } from "./wire.js";
import type { JsonObject } from "./wire.js";

export interface PendingToolCall {
  id: string;
  name: string;
  argumentsText: string;
}

type StreamReadResult =
  | { readonly done: false; readonly value: Uint8Array }
  | { readonly done: true; readonly value?: Uint8Array | undefined };

/** 在有 AbortSignal 时也取消 reader，避免自定义 fetch 的挂起 read 让流永远无法退出。 */
async function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal | undefined,
): Promise<StreamReadResult> {
  throwIfAborted(signal);
  if (signal === undefined) {
    return await reader.read();
  }

  return await new Promise<StreamReadResult>((resolve, reject) => {
    const cleanup = (): void => signal.removeEventListener("abort", onAbort);
    const onAbort = (): void => {
      cleanup();
      void reader.cancel(signal.reason).catch(() => undefined);
      try {
        throwIfAborted(signal);
        reject(new DOMException("The operation was aborted.", "AbortError"));
      } catch (error) {
        reject(error);
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (result) => {
        cleanup();
        resolve(result);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * 增量 SSE 解码器。网络 chunk 与 SSE 事件没有一一对应关系：一个事件可能跨多个
 * chunk，一个 chunk 也可能包含多个事件。因此先按换行拆行，再以空行作为事件边界；
 * 同一事件的多条 data: 按 SSE 规范用换行连接。CRLF、注释行和 EOF 尾事件也要处理。
 */
export async function* decodeSseData(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];
  const readyEvents: string[] = [];

  const consumeLine = (rawLine: string): void => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      if (dataLines.length > 0) {
        readyEvents.push(dataLines.join("\n"));
        dataLines = [];
      }
      return;
    }
    if (line.startsWith(":")) {
      return;
    }
    if (line === "data" || line.startsWith("data:")) {
      dataLines.push(line === "data" ? "" : line.slice(5).replace(/^ /, ""));
    }
  };

  try {
    while (true) {
      const result = await readChunk(reader, signal);
      throwIfAborted(signal);
      if (result.done) {
        buffer += decoder.decode();
        if (buffer.length > 0) {
          consumeLine(buffer);
          buffer = "";
        }
        consumeLine("");
        while (readyEvents.length > 0) {
          markLlmFirstRawSse();
          yield readyEvents.shift() as string;
        }
        return;
      }

      buffer += decoder.decode(result.value, { stream: true });
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        consumeLine(buffer.slice(0, newlineIndex));
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");
      }
      while (readyEvents.length > 0) {
        markLlmFirstRawSse();
        yield readyEvents.shift() as string;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export function parseSseJson(data: string): JsonObject {
  try {
    const parsed = asObject(JSON.parse(data) as unknown);
    if (parsed === undefined) {
      throw new Error("SSE data is not an object");
    }
    return parsed;
  } catch (cause) {
    throw new LlmProviderError("OpenAI-compatible stream contained malformed JSON.", {
      cause,
      responseBody: data,
    });
  }
}
