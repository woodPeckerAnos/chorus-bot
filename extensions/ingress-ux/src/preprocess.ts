import {
  PreprocessInputParamsSchema,
  type InputPart,
  type MediaInputPart,
  type PreprocessInputParams,
  type PreprocessInputResult,
  type ThreadLogInputPart,
} from "@chorus-bot/contracts";

/** 可扩展的多模态预处理器接口（如接入视觉 VLM、ASR 语音转写或视频抽帧摘要）。 */
export interface MediaPreprocessor {
  summarize(part: MediaInputPart): Promise<string | undefined> | string | undefined;
}

export interface PreprocessOptions {
  readonly mediaPreprocessor?: MediaPreprocessor;
}

function normalizeTimestamp(ts: string | number): number {
  if (typeof ts === "number") return ts;
  const parsed = Date.parse(ts);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * 结构化整理 thread_log：
 * - 按时间顺序稳定排序并保留原始发送者归属；
 * - 压缩多余空白；
 * - 提取发送者清单与条数摘要写入 annotations，方便后续上下文编译与调试观测。
 */
function normalizeThreadLog(part: ThreadLogInputPart): {
  readonly part: ThreadLogInputPart;
  readonly summary: {
    readonly title: string;
    readonly messageCount: number;
    readonly participants: readonly string[];
  };
} {
  const indexed = part.messages.map((message, index) => ({
    index,
    sortTs: normalizeTimestamp(message.ts),
    message: {
      sender: message.sender.trim() || "unknown",
      ts: message.ts,
      text: message.text.replace(/\r\n/gu, "\n").trim(),
    },
  }));

  // 仅当全部消息都有可解析时间戳时执行稳定升序排序，否则保留上游原始顺序。
  const allSortable = indexed.every((item) => item.sortTs > 0);
  if (allSortable) {
    indexed.sort((a, b) => (a.sortTs === b.sortTs ? a.index - b.index : a.sortTs - b.sortTs));
  }

  const normalizedMessages = indexed.map((item) => item.message);
  const participants = [...new Set(normalizedMessages.map((item) => item.sender))];
  const title = part.title?.trim() || "thread_log";

  return {
    part: {
      type: "thread_log",
      title,
      messages: normalizedMessages,
    },
    summary: {
      title,
      messageCount: normalizedMessages.length,
      participants,
    },
  };
}

/** 无外部多模态 API Key 时的平滑本地元数据摘要。 */
function buildDefaultMediaSummary(part: MediaInputPart): string {
  const details: string[] = [`kind=${part.kind}`, `assetId=${part.assetId}`];
  if (part.mimeType !== undefined) details.push(`mime=${part.mimeType}`);
  if (part.durationMs !== undefined) details.push(`durationMs=${Math.round(part.durationMs)}`);
  return `[media metadata: ${details.join(", ")}]`;
}

/**
 * `hook.preprocess_input` 核心实现：
 * - 整理 thread_log 时序与参与者摘要；
 * - 对图片/语音/视频调用可插拔 MediaPreprocessor，未配置或失败时平滑降级到基础元数据摘要。
 */
export async function preprocessInputEnvelope(
  rawParams: PreprocessInputParams,
  options: PreprocessOptions = {},
): Promise<PreprocessInputResult> {
  const params = PreprocessInputParamsSchema.parse(rawParams);
  const threadSummaries: Array<{
    readonly title: string;
    readonly messageCount: number;
    readonly participants: readonly string[];
  }> = [];
  let mediaProcessedCount = 0;

  const nextParts: InputPart[] = [];
  for (const part of params.envelope.parts) {
    if (part.type === "text") {
      nextParts.push({
        type: "text",
        content: part.content.replace(/\r\n/gu, "\n"),
      });
      continue;
    }

    if (part.type === "thread_log") {
      const normalized = normalizeThreadLog(part);
      threadSummaries.push(normalized.summary);
      nextParts.push(normalized.part);
      continue;
    }

    // 媒体部件：保留已有 fastSummary；缺省时优先尝试外部预处理器，否则平滑返回元数据摘要。
    mediaProcessedCount += 1;
    let fastSummary = part.fastSummary?.trim();
    if (
      (fastSummary === undefined || fastSummary.length === 0) &&
      options.mediaPreprocessor !== undefined
    ) {
      try {
        fastSummary = (await options.mediaPreprocessor.summarize(part))?.trim();
      } catch {
        // 多模态外接推理异常不得打断预处理，降级为基础元数据。
      }
    }
    if (fastSummary === undefined || fastSummary.length === 0) {
      fastSummary = buildDefaultMediaSummary(part);
    }
    nextParts.push({
      ...part,
      fastSummary,
    });
  }

  return {
    envelope: {
      ...params.envelope,
      parts: nextParts,
    },
    annotations: {
      mediaProcessedCount,
      threadSummaries,
    },
  };
}
