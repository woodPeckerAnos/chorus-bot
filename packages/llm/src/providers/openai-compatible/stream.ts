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

export type ThinkSplitSegment =
  | { readonly type: "thought"; readonly text: string }
  | { readonly type: "text"; readonly text: string };

const OPEN_THINK_TAG = "<think>";
const CLOSE_THINK_TAG = "</think>";

/**
 * 计算 `buffer` 末尾与目标标签 `tag` 前缀重叠的最大长度（用于跨 chunk 边界安全切分）。
 * 例如当 `tag` 为 `"<think>"`、`buffer` 为 `"答案 <thi"` 时返回 `4`，
 * 调用方只保留末尾 4 字符待下一帧拼接，前面安全部分立即可流式下发，零额外延迟。
 */
function trailingPartialTagLength(lowerBuffer: string, lowerTag: string): number {
  const maxCandidate = Math.min(lowerBuffer.length, lowerTag.length - 1);
  for (let len = maxCandidate; len >= 1; len -= 1) {
    if (lowerBuffer.endsWith(lowerTag.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

/**
 * 流式内嵌 `<think>...</think>` 标签切分状态机（兼容 OpenRouter / vLLM / Ollama 等推理模型）。
 *
 * 关键不变量：
 * 1. 标签可能被网络分包在任意字节位置切开（如 `"<th"` + `"ink>"`、`"</thi"` + `"nk>"`），
 *    通过“仅保留末尾最大可能标签前缀”的滑动边界缓冲，既保证零误拆，又保证普通文本即时流出；
 * 2. 大小写不敏感匹配 `<think>` 与 `</think>`，支持单次回复内出现多段思考块；
 * 3. 流结束时必须调用 `flush()`：未匹配成完整标签的残余字符（如 `"a <"`）按当前状态安全吐出，
 *    未闭合的 `<think>` 尾段仍归属 `thought`，严禁泄露进正文 `text`。
 */
export class InlineThinkTagSplitter {
  #buffer = "";
  #inThink = false;

  public push(chunk: string): ThinkSplitSegment[] {
    if (chunk.length === 0) {
      return [];
    }
    this.#buffer += chunk;
    const segments: ThinkSplitSegment[] = [];

    while (this.#buffer.length > 0) {
      const lower = this.#buffer.toLowerCase();
      if (!this.#inThink) {
        const openIdx = lower.indexOf(OPEN_THINK_TAG);
        if (openIdx >= 0) {
          if (openIdx > 0) {
            segments.push({ type: "text", text: this.#buffer.slice(0, openIdx) });
          }
          this.#buffer = this.#buffer.slice(openIdx + OPEN_THINK_TAG.length);
          this.#inThink = true;
          continue;
        }
        // 未发现完整 `<think>`：仅暂存末尾可能构成 `<think>` 前缀的片段，其余正文立刻放出。
        const holdLen = trailingPartialTagLength(lower, OPEN_THINK_TAG);
        const safeLen = this.#buffer.length - holdLen;
        if (safeLen > 0) {
          segments.push({ type: "text", text: this.#buffer.slice(0, safeLen) });
          this.#buffer = this.#buffer.slice(safeLen);
        }
        break;
      }

      const closeIdx = lower.indexOf(CLOSE_THINK_TAG);
      if (closeIdx >= 0) {
        if (closeIdx > 0) {
          segments.push({ type: "thought", text: this.#buffer.slice(0, closeIdx) });
        }
        this.#buffer = this.#buffer.slice(closeIdx + CLOSE_THINK_TAG.length);
        this.#inThink = false;
        continue;
      }
      // 仍在思考块内：仅暂存末尾可能构成 `</think>` 前缀的片段，其余思考增量即时流出。
      const holdLen = trailingPartialTagLength(lower, CLOSE_THINK_TAG);
      const safeLen = this.#buffer.length - holdLen;
      if (safeLen > 0) {
        segments.push({ type: "thought", text: this.#buffer.slice(0, safeLen) });
        this.#buffer = this.#buffer.slice(safeLen);
      }
      break;
    }

    return segments;
  }

  public flush(): ThinkSplitSegment[] {
    if (this.#buffer.length === 0) {
      return [];
    }
    const remainder = this.#buffer;
    this.#buffer = "";
    return [{ type: this.#inThink ? "thought" : "text", text: remainder }];
  }
}
