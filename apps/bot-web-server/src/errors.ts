import { LlmProviderError, StructuredOutputError } from "@chorus-bot/llm";

/** 上游响应体/模型原始输出可能很长；截断后既能定位问题，又不会淹没终端与 SSE。 */
const MAX_DETAIL_CHARS = 1_000;
const MAX_CAUSE_DEPTH = 5;

export interface DescribedError {
  readonly message: string;
  /** 上游响应体、模型原始输出与 cause 链；没有可补充信息时缺省。 */
  readonly detail?: string;
}

/**
 * 把任意错误压成「一句话原因 + 可选细节」。
 *
 * `LlmProviderError.message` 只有 HTTP 状态，真正的拒绝理由（模型名不存在、
 * key 无效、余额不足……）都在 `responseBody` 里；只打印 message 会让排障停在
 * “400 Bad Request”。这里把细节一并带出，供终端日志与前端 turn.error 共用。
 */
export function describeError(error: unknown): DescribedError {
  const message = error instanceof Error ? error.message : String(error);
  const sections: string[] = [];

  if (error instanceof LlmProviderError) {
    if (error.status !== undefined) sections.push(`HTTP ${error.status}`);
    const body = error.responseBody?.trim();
    if (body !== undefined && body.length > 0) sections.push(`上游响应：${clip(redact(body))}`);
  }
  if (error instanceof StructuredOutputError) {
    const raw = error.rawText.trim();
    if (raw.length > 0) sections.push(`模型原始输出：${clip(redact(raw))}`);
  }
  const causes = causeMessages(error);
  if (causes.length > 0) sections.push(`cause: ${causes.join(" ← ")}`);

  return sections.length === 0 ? { message } : { message, detail: sections.join("\n") };
}

/** 终端友好的多行格式：首行是 message，细节缩进。 */
export function formatErrorForConsole(error: unknown): string {
  const { message, detail } = describeError(error);
  if (detail === undefined) return message;
  return `${message}\n${detail
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n")}`;
}

function causeMessages(error: unknown): string[] {
  const messages: string[] = [];
  let current: unknown = error instanceof Error ? error.cause : undefined;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (current === undefined || current === null) break;
    messages.push(current instanceof Error ? current.message : String(current));
    current = current instanceof Error ? current.cause : undefined;
  }
  return messages;
}

/** 响应体理论上不含密钥；仍按常见前缀兜底脱敏，避免网关回显请求头时泄露。 */
function redact(text: string): string {
  return text.replace(
    /\b(?:sk|rk|pk|key)-[A-Za-z0-9_-]{8,}/gu,
    (match) => `${match.slice(0, 3)}***`,
  );
}

function clip(text: string): string {
  if (text.length <= MAX_DETAIL_CHARS) return text;
  return `${text.slice(0, MAX_DETAIL_CHARS)}…（已截断，共 ${text.length} 字符）`;
}
