import type { z } from "zod";

/**
 * 确定性提取回复末尾的显式 JSON 对象并做 Zod 校验。
 *
 * 设计要点：
 * - Fork 整理禁止使用会隐式改写系统提示的 `response_format` / `json_schema`；
 * - 因此模型可能先输出极短说明再附带末尾 JSON 代码块或裸 JSON 对象；
 * - 本函数优先尝试完整文本，再按**从末尾向前**顺序扫描 Markdown JSON 代码块与配对 `{...}` 块，
 *   确保在存在前置示例或说明时确定性地命中末尾最终 JSON 契约块。
 */
export function extractTrailingJsonWithSchema<T extends z.ZodTypeAny>(
  text: string,
  schema: T,
): z.infer<T> {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string): void => {
    const trimmed = raw.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      candidates.push(trimmed);
    }
  };

  // 1. 若整个响应本身就是合法 JSON，优先直接解析。
  const trimmedAll = text.trim();
  if (trimmedAll.startsWith("{") && trimmedAll.endsWith("}")) {
    add(trimmedAll);
  }

  // 2. 收集全部 fenced code block，按从末尾向前的顺序优先校验。
  const fencedBlocks: string[] = [];
  const fencePattern = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (const match of text.matchAll(fencePattern)) {
    if (match[1] !== undefined) {
      fencedBlocks.push(match[1]);
    }
  }
  for (let i = fencedBlocks.length - 1; i >= 0; i -= 1) {
    add(fencedBlocks[i]!);
  }

  // 3. 扫描所有顶层配对 `{...}` 对象，按从末尾向前的顺序优先校验。
  const balancedObjects: string[] = [];
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (start < 0) {
      if (ch === "{") {
        start = i;
        depth = 1;
        inString = false;
        escaped = false;
      }
      continue;
    }
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        balancedObjects.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  for (let i = balancedObjects.length - 1; i >= 0; i -= 1) {
    add(balancedObjects[i]!);
  }

  let lastError: unknown;
  for (const candidate of candidates) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(candidate) as unknown;
    } catch (error) {
      lastError = error;
      continue;
    }
    const result = schema.safeParse(parsedJson);
    if (result.success) {
      return result.data as z.infer<T>;
    }
    lastError = result.error;
  }

  throw new Error(
    `CacheSafeForkConsolidator failed to extract valid JSON contract from trailing response: ${
      lastError instanceof Error ? lastError.message : String(lastError ?? "no JSON object found")
    }`,
  );
}

/**
 * 合并构造期信号与单次调用信号；任一中止即触发合并信号中止，便于 Fail-Closed 优雅退出。
 */
export function combineAbortSignals(
  parentSignal: AbortSignal | undefined,
  callSignal: AbortSignal | undefined,
): { readonly signal?: AbortSignal; readonly cleanup: () => void } {
  if (parentSignal === undefined && callSignal === undefined) {
    return { cleanup: () => undefined };
  }
  if (parentSignal === undefined) {
    return { signal: callSignal!, cleanup: () => undefined };
  }
  if (callSignal === undefined) {
    return { signal: parentSignal, cleanup: () => undefined };
  }
  const controller = new AbortController();
  const onAbort = (source: AbortSignal): void => {
    if (!controller.signal.aborted) {
      controller.abort(source.reason);
    }
  };
  if (parentSignal.aborted) {
    onAbort(parentSignal);
    return { signal: controller.signal, cleanup: () => undefined };
  }
  if (callSignal.aborted) {
    onAbort(callSignal);
    return { signal: controller.signal, cleanup: () => undefined };
  }
  const onParentAbort = (): void => onAbort(parentSignal);
  const onCallAbort = (): void => onAbort(callSignal);
  parentSignal.addEventListener("abort", onParentAbort, { once: true });
  callSignal.addEventListener("abort", onCallAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      parentSignal.removeEventListener("abort", onParentAbort);
      callSignal.removeEventListener("abort", onCallAbort);
    },
  };
}
