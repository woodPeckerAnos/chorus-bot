import { describe, expect, it } from "vitest";
import {
  computeLiteralScore,
  extractLiteralTokens,
  preprocessForMemory,
  verifyEvidenceAttribution,
} from "../text.js";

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

describe("verifyEvidenceAttribution", () => {
  it("忽略空白差异校验原文归属，拒绝引用区与改写证据", () => {
    expect(verifyEvidenceAttribution("偏好简短回答", "我长期偏好简短回答")).toBe(true);
    expect(verifyEvidenceAttribution("偏好 简短\n回答", "我长期偏好简短回答")).toBe(true);

    const preprocessed = preprocessForMemory("[引用] 用户从没说过的偏好\n请整理这个长期观点");
    for (const evidenceQuote of ["用户从没说过的偏好", "意思相近但已改写", "", "   "]) {
      expect(verifyEvidenceAttribution(evidenceQuote, preprocessed.ownUtterance)).toBe(false);
    }
  });
});

describe("zero-dependency literal matching (zero Intl.Segmenter)", () => {
  it("extracts continuous CJK 2-grams and lowercase ASCII/digit tokens", () => {
    const tokens = extractLiteralTokens("我上周在成都吃火锅，写 Rust2026 代码");
    expect(tokens).toEqual(expect.arrayContaining(["成都", "火锅", "rust2026"]));
  });

  it("scores exact substring matches higher than unrelated text", () => {
    const hit = computeLiteralScore("花生过敏", "用户对花生过敏，不能吃花生酱");
    const miss = computeLiteralScore("花生过敏", "用户周末想去海边骑行");
    expect(hit).toBeGreaterThan(1);
    expect(miss).toBe(0);
  });
});
