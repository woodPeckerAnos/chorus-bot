import { describe, expect, it } from "vitest";
import {
  acceptMemoryCandidate,
  MemoryExtractionSchema,
  preprocessForMemory,
  type MemoryExtraction,
} from "../text.js";

function candidate(overrides: Partial<MemoryExtraction> = {}): MemoryExtraction {
  return MemoryExtractionSchema.parse({
    shouldRemember: true,
    category: "STABLE_PREFERENCE",
    fact: "用户长期偏好简短回答",
    evidenceQuote: "偏好简短回答",
    keywords: [],
    ...overrides,
  });
}

describe("preprocessForMemory", () => {
  it("完整剥离历史连发 envelope，普通编号列表保持原样", () => {
    const wrapped = "「用户连发多条，合并处理：\n1. [[USER]] 以后叫我小林\n2. [[USER]] 我长期偏好简短回答」";
    expect(preprocessForMemory(wrapped)).toMatchObject({
      ownUtterance: "以后叫我小林\n我长期偏好简短回答",
      quotedContext: "",
      shouldExtract: true,
    });
    const ordinaryList = "1. 我喜欢海边散步\n2. 我长期偏好简洁回答";
    expect(preprocessForMemory(ordinaryList).ownUtterance).toBe(ordinaryList);
    const incomplete = "用户连发多条，合并处理：\n1. [[USER]] 以后叫我小林\n2. 普通续行";
    expect(preprocessForMemory(incomplete).ownUtterance).toBe(incomplete);
  });

  it("引用只读背景与本人发言分离，仅引用直接跳过", () => {
    const result = preprocessForMemory("[引用] 其它人的长篇观点\r\n我长期偏好简洁回复");
    expect(result).toEqual({
      ownUtterance: "我长期偏好简洁回复",
      quotedContext: "[引用] 其它人的长篇观点",
      shouldExtract: true,
    });
    expect(preprocessForMemory("[引用] 只有别人的话").shouldExtract).toBe(false);
  });

  it("有效字符少于六、Bot 元讨论跳过，但明确持久规则保留", () => {
    expect(preprocessForMemory("哈哈哈哈哈！").shouldExtract).toBe(false);
    expect(preprocessForMemory("这个助手回复实在太长，而且思考过程很多").shouldExtract).toBe(false);
    expect(preprocessForMemory("以后请把回复控制在三行以内").shouldExtract).toBe(true);
    expect(preprocessForMemory("请记住我长期偏好简洁回答").shouldExtract).toBe(true);
  });
});

describe("acceptMemoryCandidate", () => {
  it("只接受非 REJECTED 且证据属于本人原文的候选", () => {
    expect(acceptMemoryCandidate(candidate(), "我长期偏好简短回答")).toBe(true);
    expect(acceptMemoryCandidate(candidate({ evidenceQuote: "偏好 简短\n回答" }), "我长期偏好简短回答")).toBe(true);
    expect(acceptMemoryCandidate(candidate({ shouldRemember: false }), "我长期偏好简短回答")).toBe(false);
    expect(acceptMemoryCandidate(candidate({ category: "REJECTED" }), "我长期偏好简短回答")).toBe(false);
    expect(acceptMemoryCandidate(candidate({ fact: " " }), "我长期偏好简短回答")).toBe(false);
  });

  it("引用区证据、模型改写与空证据都不能通过归属校验", () => {
    const preprocessed = preprocessForMemory("[引用] 用户从没说过的偏好\n请整理这个长期观点");
    for (const evidenceQuote of ["用户从没说过的偏好", "意思相近但已改写", "", "   "]) {
      expect(acceptMemoryCandidate(candidate({ evidenceQuote }), preprocessed.ownUtterance)).toBe(false);
    }
  });
});
