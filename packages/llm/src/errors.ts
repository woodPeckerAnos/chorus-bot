import type { FailureTaxonomy } from "@chorus-bot/contracts";
import { ZodError } from "zod";

export class LlmError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LlmError";
  }
}

export class LlmProviderError extends LlmError {
  readonly status?: number;
  readonly responseBody?: string;

  public constructor(
    message: string,
    options: ErrorOptions & { readonly status?: number; readonly responseBody?: string } = {},
  ) {
    super(message, options);
    this.name = "LlmProviderError";
    if (options.status !== undefined) {
      this.status = options.status;
    }
    if (options.responseBody !== undefined) {
      this.responseBody = options.responseBody;
    }
  }
}

export class StructuredOutputError extends LlmError {
  readonly rawText: string;

  public constructor(message: string, rawText: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StructuredOutputError";
    this.rawText = rawText;
  }
}

/**
 * 上游内容安全 / 审核策略拦截错误。
 * - `phase === "input"`：首包前触发拦截（归类为 INPUT_BLOCKED），触发本轮的用户输入节点需被隔离；
 * - `phase === "output"`：流式生成中途被安全策略掐断（归类为 OUTPUT_BLOCKED），半截草稿必须丢弃。
 */
export class LlmContentSafetyError extends LlmError {
  public readonly phase: "input" | "output";
  public readonly status?: number;
  public readonly responseBody?: string;
  public readonly partialText?: string;

  public constructor(
    message: string,
    options: ErrorOptions & {
      readonly phase: "input" | "output";
      readonly status?: number;
      readonly responseBody?: string;
      readonly partialText?: string;
    },
  ) {
    super(message, options);
    this.name = "LlmContentSafetyError";
    this.phase = options.phase;
    if (options.status !== undefined) {
      this.status = options.status;
    }
    if (options.responseBody !== undefined) {
      this.responseBody = options.responseBody;
    }
    if (options.partialText !== undefined) {
      this.partialText = options.partialText;
    }
  }
}

export interface ClassifiedLlmFailure {
  readonly code: FailureTaxonomy;
  readonly retryable: boolean;
  readonly userHint: string;
}

const CONTENT_SAFETY_PATTERN =
  /content_filter|content_management_policy|data_inspection_failed|prohibited_content|policy_violation|safety\s*filter|moderation|inappropriate\s+content|sensitive\s+content|内容安全|审核未通过/iu;

/**
 * 将模型层异常映射为 Ring 0 统一失败分类（FailureTaxonomy）。
 * 判定优先级：显式 LlmContentSafetyError > 提供商安全策略特征 > 结构化/契约校验失败 > 瞬态上游故障。
 */
export function classifyLlmFailure(
  error: unknown,
  options: { readonly hadOutputDelta?: boolean } = {},
): ClassifiedLlmFailure {
  if (error instanceof LlmContentSafetyError) {
    if (error.phase === "input") {
      return {
        code: "INPUT_BLOCKED",
        retryable: false,
        userHint: "当前输入触发了上游内容安全策略，已自动隔离该条输入，请换一种表述后重试。",
      };
    }
    return {
      code: "OUTPUT_BLOCKED",
      retryable: false,
      userHint: "本轮回复在生成途中触发了上游内容安全策略，已丢弃半截内容，请调整问题后重试。",
    };
  }

  if (error instanceof LlmProviderError) {
    const haystack = `${error.message}\n${error.responseBody ?? ""}`;
    const isSafetyHttp = error.status === 451;
    if (isSafetyHttp || CONTENT_SAFETY_PATTERN.test(haystack)) {
      const blockedDuringOutput = options.hadOutputDelta === true;
      return blockedDuringOutput
        ? {
            code: "OUTPUT_BLOCKED",
            retryable: false,
            userHint:
              "本轮回复在生成途中触发了上游内容安全策略，已丢弃半截内容，请调整问题后重试。",
          }
        : {
            code: "INPUT_BLOCKED",
            retryable: false,
            userHint: "当前输入触发了上游内容安全策略，已自动隔离该条输入，请换一种表述后重试。",
          };
    }
  }

  if (error instanceof StructuredOutputError || error instanceof ZodError) {
    return {
      code: "TOOL_OR_SCHEMA_FAIL",
      retryable: true,
      userHint: "上游返回的数据结构校验失败，你可以直接重试一次。",
    };
  }

  return {
    code: "UPSTREAM_TRANSIENT",
    retryable: true,
    userHint: "上游模型服务暂时不稳定或网络中断，请稍后一键重试。",
  };
}
