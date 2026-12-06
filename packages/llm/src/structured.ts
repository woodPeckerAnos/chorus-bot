import type { z } from "zod";
import { StructuredOutputError } from "./errors.js";

/**
 * 从模型文本中收集可能的 JSON，而不是用一个贪婪正则截取首尾大括号。
 * 后者遇到“示例 {not json}，真正答案 {...}”或尾随说明时很容易截错。
 */
function collectJsonCandidates(text: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string): void => {
    const trimmed = candidate.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      candidates.push(trimmed);
    }
  };

  add(text);

  // 优先采用 json 代码块，也兼容没有语言标注的代码块。块内不会再次执行
  // Markdown 清理，因此字符串里的反引号之外的 JSON 内容会原样交给 JSON.parse。
  const fencePattern = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (const match of text.matchAll(fencePattern)) {
    if (match[1] !== undefined) {
      add(match[1]);
    }
  }

  /**
   * 扫描对象/数组的配对边界。inString 与 escaped 两个状态非常关键：
   * 字符串中的 `{`、`}` 不参与深度计算；`\"` 也不能错误地结束字符串。
   * 每找到一个完整候选就恢复扫描，因此可兼容答案后的普通说明文字。
   */
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (start < 0) {
      if (character === "{" || character === "[") {
        start = index;
        depth = 1;
        inString = false;
        escaped = false;
      }
      continue;
    }

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }

    if (character === '"') {
      inString = true;
    } else if (character === "{" || character === "[") {
      depth += 1;
    } else if (character === "}" || character === "]") {
      depth -= 1;
      if (depth === 0) {
        add(text.slice(start, index + 1));
        start = -1;
      }
    }
  }

  return candidates;
}

function invalidJsonError(text: string, cause: unknown): StructuredOutputError {
  return new StructuredOutputError("LLM response did not contain valid JSON.", text, { cause });
}

export function parseStructuredOutput<T extends z.ZodTypeAny>(text: string, schema: T): z.infer<T> {
  const candidates = collectJsonCandidates(text);
  let lastError: unknown;

  for (const candidate of candidates) {
    let value: unknown;
    try {
      value = JSON.parse(candidate) as unknown;
    } catch (error) {
      lastError = error;
      continue;
    }

    const parsed = schema.safeParse(value);
    if (parsed.success) {
      return parsed.data as z.infer<T>;
    }
    lastError = parsed.error;
  }

  if (lastError !== undefined) {
    throw new StructuredOutputError("LLM JSON output did not match the requested schema.", text, {
      cause: lastError,
    });
  }
  throw invalidJsonError(text, lastError);
}

/** 与同步版本相同，但额外支持 Zod 的异步 refinement/transform。 */
export async function parseStructuredOutputAsync<T extends z.ZodTypeAny>(
  text: string,
  schema: T,
): Promise<z.infer<T>> {
  const candidates = collectJsonCandidates(text);
  let lastError: unknown;
  let parsedAnyJson = false;

  for (const candidate of candidates) {
    let value: unknown;
    try {
      value = JSON.parse(candidate) as unknown;
      parsedAnyJson = true;
    } catch (error) {
      lastError = error;
      continue;
    }

    const parsed = await schema.safeParseAsync(value);
    if (parsed.success) {
      return parsed.data as z.infer<T>;
    }
    lastError = parsed.error;
  }

  if (parsedAnyJson) {
    throw new StructuredOutputError("LLM JSON output did not match the requested schema.", text, {
      cause: lastError,
    });
  }
  throw invalidJsonError(text, lastError);
}
