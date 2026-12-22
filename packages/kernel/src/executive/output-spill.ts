/**
 * Freehand 风格大输出头尾截断落盘与多模态媒体指纹票根工具模块。
 *
 * 移植自 `FreeHand/src/freehand/runtime/agent.py`（`truncate_middle`）与 `imagefiles.py` 的核心思想：
 * 1. 超长工具输出绝不撑爆主循环 `transcript.json` 与上游上下文：超过阈值时采用
 *    「头一半 + 尾一半」截断，同时将完整原文原子落盘到 `<outputDir>/<filename>.txt` 并在
 *    截断标记中附带绝对文件路径，模型可按需用 `sed`/`tail`/`rg` 精准回查；
 * 2. 多模态媒体附件（图片/音频/视频）在进入主循环前统一生成短小确定性指纹票根，
 *    绝不把大体积 base64 字节流写入主循环上下文。
 */
import { createHash } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { estimateCanvasTokens, type InputPart } from "@chorus-bot/contracts";
import type { LlmMessage } from "@chorus-bot/llm";
import type { MediaTicket } from "./types.js";

/** 默认单次工具输出头尾截断字符上限（兼顾信息保真与主循环上下文紧凑度）。 */
export const DEFAULT_TOOL_OUTPUT_MAX_CHARS = 16_000;

export interface TruncateAndSpillResult {
  /** 写回 `role: "tool"` 或事件负载的（可能已截断）文本。 */
  readonly text: string;
  /** 是否发生了头尾截断。 */
  readonly truncated: boolean;
  /** 若落盘了完整原文，返回其落盘路径。 */
  readonly fullOutputPath?: string;
  /** 原始输出字符总数。 */
  readonly originalChars: number;
}

/**
 * 纯内存头尾截断（与 Freehand `truncate_middle` 行为 1:1 对齐）。
 * 保留前 `limit/2` 与后 `limit - limit/2` 字符，中间替换为省略字符数与可选全文路径提示。
 */
export function truncateMiddle(
  text: string,
  limit: number = DEFAULT_TOOL_OUTPUT_MAX_CHARS,
  fullPath?: string,
): string {
  if (limit <= 0 || text.length <= limit) {
    return text;
  }
  const head = Math.floor(limit / 2);
  const tail = limit - head;
  const removed = text.length - head - tail;
  const where = fullPath !== undefined && fullPath.length > 0 ? `; full output: ${fullPath}` : "";
  return `${text.slice(0, head)}\n…[${removed} chars truncated${where}]…\n${text.slice(text.length - tail)}`;
}

/**
 * 若文本超过 `maxChars` 且提供了 `outputDir`，将完整原文以 `.tmp + rename` 原子落盘，
 * 并返回附带完整路径的头尾截断文本；未超限时零磁盘 I/O。
 */
export async function truncateMiddleAndSpill(input: {
  readonly text: string;
  readonly maxChars?: number;
  readonly outputDir?: string;
  readonly fileStem?: string;
}): Promise<TruncateAndSpillResult> {
  const limit = Math.max(256, Math.floor(input.maxChars ?? DEFAULT_TOOL_OUTPUT_MAX_CHARS));
  const originalChars = input.text.length;
  if (originalChars <= limit) {
    return {
      text: input.text,
      truncated: false,
      originalChars,
    };
  }

  let fullOutputPath: string | undefined;
  if (input.outputDir !== undefined && input.outputDir.trim().length > 0) {
    try {
      await mkdir(input.outputDir, { recursive: true });
      const safeStem = (input.fileStem ?? `out-${Date.now()}`).replace(/[^a-zA-Z0-9_.-]/gu, "_");
      const targetPath = join(input.outputDir, `${safeStem}.txt`);
      const tempPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
      await writeFile(tempPath, input.text, "utf8");
      await rename(tempPath, targetPath);
      fullOutputPath = targetPath;
    } catch {
      // 落盘失败不阻断工具结果回报，退化为纯截断文本。
      fullOutputPath = undefined;
    }
  }

  return {
    text: truncateMiddle(input.text, limit, fullOutputPath),
    truncated: true,
    ...(fullOutputPath === undefined ? {} : { fullOutputPath }),
    originalChars,
  };
}

/**
 * 为 `InputEnvelope.parts` 中的媒体部件生成确定性轻量指纹票根（供主循环感知与跨步引用）。
 */
export function buildMediaTickets(parts: readonly InputPart[]): readonly MediaTicket[] {
  const tickets: MediaTicket[] = [];
  for (const part of parts) {
    if (part.type !== "media") continue;
    const fingerprint = createHash("sha256")
      .update(`${part.kind}:${part.assetId}:${part.mimeType ?? ""}:${part.durationMs ?? ""}`)
      .digest("hex")
      .slice(0, 12);
    tickets.push({
      kind: part.kind,
      assetId: part.assetId,
      ...(part.mimeType === undefined ? {} : { mimeType: part.mimeType }),
      ...(part.durationMs === undefined ? {} : { durationMs: part.durationMs }),
      ...(part.fastSummary === undefined ? {} : { fastSummary: part.fastSummary }),
      fingerprint,
    });
  }
  return Object.freeze(tickets);
}

/** 将媒体票根渲染为单行紧凑文本，避免大体积媒体内容撑爆主循环上下文。 */
export function formatMediaTicket(ticket: MediaTicket): string {
  const attrs = [
    `kind=${ticket.kind}`,
    `assetId=${ticket.assetId}`,
    `fp=${ticket.fingerprint}`,
    ...(ticket.mimeType === undefined ? [] : [`mime=${ticket.mimeType}`]),
    ...(ticket.durationMs === undefined ? [] : [`durationMs=${ticket.durationMs}`]),
    ...(ticket.fastSummary === undefined || ticket.fastSummary.trim().length === 0
      ? []
      : [`summary=${JSON.stringify(ticket.fastSummary.trim())}`]),
  ];
  return `[MEDIA_TICKET ${attrs.join(" ")}]`;
}

/**
 * 估算单条 `LlmMessage` 的物理 Token 占用（复用零依赖 `estimateCanvasTokens`，计入 toolCalls 与 reasoningContent）。
 */
export function estimateLlmMessageTokens(message: LlmMessage): number {
  let total = estimateCanvasTokens(message.content);
  if (message.reasoningContent !== undefined && message.reasoningContent.length > 0) {
    total += estimateCanvasTokens(message.reasoningContent);
  }
  if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
    for (const call of message.toolCalls) {
      total += estimateCanvasTokens(call.name) + estimateCanvasTokens(JSON.stringify(call.arguments));
    }
  }
  return Math.max(1, total);
}

/** 估算一组消息的总物理 Token 数。 */
export function estimateMessagesTokens(messages: readonly LlmMessage[]): number {
  let sum = 0;
  for (const msg of messages) {
    sum += estimateLlmMessageTokens(msg);
  }
  return sum;
}
