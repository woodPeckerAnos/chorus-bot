/**
 * MCP 工具返回值的统一读取与防撑爆预处理。
 *
 * 社区 MCP 的返回结构差异很大（Markdown 长文、JSON 字符串、image content block、
 * 文本内嵌 data URL、远端图片链接）。这里在进入 WorkerPool / 投影器之前就把
 * 二进制解码成 `WorkerStepUpdate.artifact`，并把 Base64 从摘要与 rawPayload 中
 * 彻底剔除，保证事件日志、SSE 与 MindState 永远不会承载大块二进制。
 */

export interface ExtractedArtifact {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly filenameHint?: string;
}

export interface McpResultView {
  readonly isError: boolean;
  /** 已剔除 Base64 的可读摘要；超长文本在执行器边界先做一次硬上限。 */
  readonly summary: string;
  readonly rawPayload: Readonly<Record<string, unknown>>;
  readonly artifact?: ExtractedArtifact;
  /** 结果里出现的远端图片链接；是否转存由执行器按 storeArtifact 决定。 */
  readonly remoteImageUrl?: string;
}

/** 单个产物上限；超过即放弃解码，避免一次调用把进程内存打满。 */
export const MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;
/** 执行器摘要硬上限；投影器还会按 maxSummaryTokens / maxSummaryChars 再收一次。 */
export const MAX_RAW_SUMMARY_CHARS = 2_000;

const DATA_URL_SOURCE =
  "data:([a-zA-Z0-9][\\w.+-]*\\/[\\w.+-]+);base64,([A-Za-z0-9+/=]+(?:\\s+[A-Za-z0-9+/=]+)*)";
const LONG_BASE64_SOURCE = "(?:[A-Za-z0-9+/]{4}){64,}(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?";
const REMOTE_IMAGE_URL_PATTERN =
  /https:\/\/[^\s"'<>()[\]]+\.(?:png|jpe?g|webp|gif)(?:\?[^\s"'<>()[\]]*)?/iu;

// 全局正则带 lastIndex 状态；每次使用都新建实例，避免 matchAll/replace 互相污染。
const dataUrlPattern = (): RegExp => new RegExp(DATA_URL_SOURCE, "gu");
const longBase64Pattern = (): RegExp => new RegExp(LONG_BASE64_SOURCE, "gu");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeBase64(payload: string): Uint8Array | undefined {
  const compact = payload.replace(/\s+/gu, "");
  if (compact.length === 0) return undefined;
  // Base64 每 4 个字符解码为 3 字节；先按长度挡掉超大块，再真正解码。
  if ((compact.length * 3) / 4 > MAX_ARTIFACT_BYTES) return undefined;
  const buffer = Buffer.from(compact, "base64");
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_ARTIFACT_BYTES) return undefined;
  return new Uint8Array(buffer);
}

function artifactFromBase64(payload: unknown, mimeType: unknown): ExtractedArtifact | undefined {
  if (typeof payload !== "string" || typeof mimeType !== "string" || mimeType.trim().length === 0) {
    return undefined;
  }
  const bytes = decodeBase64(payload);
  return bytes === undefined ? undefined : { bytes, mimeType: mimeType.trim().toLowerCase() };
}

function sanitizeString(text: string): string {
  return text
    .replace(dataUrlPattern(), "[data-url omitted]")
    .replace(longBase64Pattern(), "[base64 omitted]");
}

function sanitizeValue(value: unknown): unknown {
  if (typeof value === "string") return sanitizeString(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item));
  if (isRecord(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = sanitizeValue(item);
    }
    return result;
  }
  return value;
}

/**
 * 二进制 content block 的 Base64 字段按结构剔除。
 *
 * 只靠“超长 Base64 正则”会漏掉很短的图片（测试里的 1x1 PNG），而 rawPayload
 * 会原样进入事件日志与 SSE，因此对 image/audio/resource 块直接抹掉 data/blob。
 */
function sanitizeContentBlock(part: unknown): unknown {
  if (!isRecord(part)) return sanitizeValue(part);
  const type = part["type"];
  if (type === "image" || type === "audio") {
    const { data: _data, ...rest } = part;
    return { ...(sanitizeValue(rest) as Record<string, unknown>), data: "[base64 omitted]" };
  }
  if (type === "resource" && isRecord(part["resource"])) {
    const { blob: _blob, ...rest } = part["resource"];
    const { resource: _resource, ...outer } = part;
    return {
      ...(sanitizeValue(outer) as Record<string, unknown>),
      resource: { ...(sanitizeValue(rest) as Record<string, unknown>), blob: "[base64 omitted]" },
    };
  }
  return sanitizeValue(part);
}

function clip(text: string, maxChars: number): string {
  const characters = Array.from(text.trim());
  return characters.length <= maxChars
    ? characters.join("")
    : `${characters.slice(0, maxChars).join("")}…`;
}

function findRemoteImageUrl(text: string): string | undefined {
  const match = REMOTE_IMAGE_URL_PATTERN.exec(text);
  return match?.[0];
}

/** 读取并清洗一次 MCP callTool 的返回值。 */
export function readMcpResult(result: unknown): McpResultView {
  const payload = isRecord(result)
    ? result
    : { value: result === undefined ? null : String(result) };
  const content = Array.isArray(payload["content"]) ? payload["content"] : [];
  const textParts: string[] = [];
  let artifact: ExtractedArtifact | undefined;
  let remoteImageUrl: string | undefined;

  for (const part of content) {
    if (!isRecord(part)) continue;
    const type = part["type"];
    if (type === "text" && typeof part["text"] === "string") {
      const text = part["text"];
      // 文本内嵌 data URL：解码成产物后从正文里剔除，避免 Base64 进入摘要。
      for (const match of text.matchAll(dataUrlPattern())) {
        artifact ??= artifactFromBase64(match[2], match[1]);
      }
      remoteImageUrl ??= findRemoteImageUrl(text);
      textParts.push(text);
      continue;
    }
    if (type === "image" || type === "audio") {
      artifact ??= artifactFromBase64(part["data"], part["mimeType"]);
      continue;
    }
    if (type === "resource" && isRecord(part["resource"])) {
      artifact ??= artifactFromBase64(part["resource"]["blob"], part["resource"]["mimeType"]);
    }
  }

  const structured = payload["structuredContent"];
  const structuredText =
    structured === undefined ? undefined : (JSON.stringify(structured) ?? undefined);
  remoteImageUrl ??= structuredText === undefined ? undefined : findRemoteImageUrl(structuredText);

  const rawText =
    textParts.length > 0
      ? textParts.join("\n")
      : (structuredText ?? JSON.stringify(payload) ?? "MCP tool completed");
  const summary = clip(sanitizeString(rawText), MAX_RAW_SUMMARY_CHARS);
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    sanitized[key] =
      key === "content" && Array.isArray(value)
        ? value.map((part) => sanitizeContentBlock(part))
        : sanitizeValue(value);
  }

  return {
    isError: payload["isError"] === true,
    summary: summary.length > 0 ? summary : "MCP tool completed",
    rawPayload: sanitized,
    ...(artifact === undefined ? {} : { artifact }),
    ...(remoteImageUrl === undefined ? {} : { remoteImageUrl }),
  };
}
