import { describe, expect, it } from "vitest";
import { z } from "zod";
import { StructuredOutputError } from "../errors.js";
import { parseStructuredOutput, parseStructuredOutputAsync } from "../structured.js";

const schema = z.object({
  answer: z.string(),
  nested: z.object({ count: z.number() }),
});

describe("structured output parsing", () => {
  it.each([
    ['{"answer":"plain","nested":{"count":1}}', "plain"],
    ['```json\n{"answer":"fenced","nested":{"count":2}}\n```', "fenced"],
    [
      '示例 {not json}。答案是 {"answer":"brace } and \\" quote","nested":{"count":3}}，以上。',
      'brace } and " quote',
    ],
  ])("extracts JSON without greedy brace matching", (text, answer) => {
    expect(parseStructuredOutput(text, schema).answer).toBe(answer);
  });

  it("validates with Zod and retains the original response", () => {
    expect(() =>
      parseStructuredOutput('{"answer":"bad","nested":{"count":"three"}}', schema),
    ).toThrow(StructuredOutputError);
    try {
      parseStructuredOutput('{"answer":"bad","nested":{"count":"three"}}', schema);
    } catch (error) {
      expect(error).toBeInstanceOf(StructuredOutputError);
      expect((error as StructuredOutputError).rawText).toContain('"bad"');
      expect((error as StructuredOutputError).cause).toBeInstanceOf(z.ZodError);
    }
  });

  it("supports asynchronous Zod refinements", async () => {
    const asyncSchema = z.object({ value: z.string().refine(async (value) => value === "ok") });
    await expect(
      parseStructuredOutputAsync('prefix {"value":"ok"} suffix', asyncSchema),
    ).resolves.toEqual({
      value: "ok",
    });
  });

  it("rejects responses with no complete JSON value", () => {
    expect(() => parseStructuredOutput("not JSON at all", schema)).toThrow(StructuredOutputError);
  });
});
