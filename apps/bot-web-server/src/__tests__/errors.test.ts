import { describe, expect, it } from "vitest";
import { LlmProviderError, StructuredOutputError } from "@chorus-bot/llm";
import { describeError, formatErrorForConsole } from "../errors.js";

describe("describeError", () => {
  it("上游错误带上状态码与响应体，而不是只留一句 HTTP 400", () => {
    const error = new LlmProviderError(
      "OpenAI-compatible request failed with HTTP 400 Bad Request.",
      {
        status: 400,
        responseBody: '{"error":{"message":"The supported API model names are deepseek-flash"}}',
      },
    );

    expect(describeError(error)).toEqual({
      message: "OpenAI-compatible request failed with HTTP 400 Bad Request.",
      detail:
        'HTTP 400\n上游响应：{"error":{"message":"The supported API model names are deepseek-flash"}}',
    });
  });

  it("结构化输出错误带模型原始输出", () => {
    const error = new StructuredOutputError(
      "LLM response did not contain valid JSON.",
      "抱歉，我无法输出 JSON。",
    );

    expect(describeError(error).detail).toBe("模型原始输出：抱歉，我无法输出 JSON。");
  });

  it("过长的细节被截断并注明原始长度", () => {
    const body = "x".repeat(1_500);
    const { detail } = describeError(
      new LlmProviderError("boom", { status: 500, responseBody: body }),
    );

    expect(detail).toContain("…（已截断，共 1500 字符）");
    expect(detail?.length).toBeLessThan(1_200);
  });

  it("响应体里的疑似密钥被脱敏", () => {
    const { detail } = describeError(
      new LlmProviderError("boom", {
        status: 401,
        responseBody: "echo Authorization: Bearer sk-live-abcdefgh12345678",
      }),
    );

    expect(detail).toContain("sk-***");
    expect(detail).not.toContain("abcdefgh12345678");
  });

  it("cause 链被展开且有深度上限", () => {
    const root = new Error("socket hang up");
    let current = root;
    for (let index = 0; index < 8; index += 1) {
      const next = new Error(`layer-${index}`, { cause: current });
      current = next;
    }

    const { detail } = describeError(new Error("top", { cause: current }));

    expect(detail).toContain("cause: layer-7 ← layer-6");
    expect(detail?.split("←")).toHaveLength(5);
  });

  it("普通错误与非 Error 值只有 message", () => {
    expect(describeError(new Error("plain"))).toEqual({ message: "plain" });
    expect(describeError("just a string")).toEqual({ message: "just a string" });
  });
});

describe("formatErrorForConsole", () => {
  it("首行是 message，细节缩进到后续行", () => {
    const text = formatErrorForConsole(
      new LlmProviderError("request failed", { status: 401, responseBody: "Authentication Fails" }),
    );

    expect(text).toBe("request failed\n  HTTP 401\n  上游响应：Authentication Fails");
  });

  it("没有细节时只输出一行", () => {
    expect(formatErrorForConsole(new Error("plain"))).toBe("plain");
  });
});
