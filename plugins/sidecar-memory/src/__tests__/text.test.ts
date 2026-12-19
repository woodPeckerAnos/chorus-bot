import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  computeLiteralScore,
  estimateCanvasTokens,
  extractLiteralTokens,
  preprocessForMemory,
  truncateCanvasTextByTokens,
  verifyEvidenceAttribution,
} from "../text.js";
import {
  DEFAULT_CHAPTER_SUMMARY_MAX_TOKENS,
  DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS,
  sanitizeChapterSummary,
} from "../working-canvas-manager.js";

describe("preprocessForMemory", () => {
  it("完整剥离历史连发 envelope，普通编号列表保持原样", () => {
    const wrapped =
      "「用户连发多条，合并处理：\n1. [[USER]] 以后叫我小林\n2. [[USER]] 我长期偏好简短回答」";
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

describe("estimateCanvasTokens (language-agnostic, zero Intl.Segmenter)", () => {
  it("estimates English ASCII at 0.25 token/char, CJK & fullwidth at 1.0 token/char, and mixed text with Math.ceil", () => {
    expect(estimateCanvasTokens("")).toBe(0);
    // 纯英文（ASCII）：400 chars -> 100 tokens；401 chars -> ceil(100.25) = 101 tokens
    expect(estimateCanvasTokens("a".repeat(400))).toBe(100);
    expect(estimateCanvasTokens("a".repeat(401))).toBe(101);
    // 纯中文 + 全角标点：100 chars -> 100 tokens
    const chinese100 = "中文测试，。".repeat(16) + "中文测试";
    expect(Array.from(chinese100).length).toBe(100);
    expect(estimateCanvasTokens(chinese100)).toBe(100);
    // 中英混排：10 个 CJK/全角 (10.0) + 17 个 ASCII (4.25) -> ceil(14.25) = 15 tokens
    expect(estimateCanvasTokens("今天进度：1234567890abcdefg")).toBe(10); // 5 CJK/fullwidth + 17 ASCII = 5 + 4.25 = 9.25 -> 10
    expect(estimateCanvasTokens("今天完成了全部测试：1234567890abcdefg")).toBe(15); // 10 CJK/fullwidth + 17 ASCII = 10 + 4.25 = 14.25 -> 15
    // 同等 Token 预算下英文字符容量约为中文的 4 倍（消除 2/3 容量压扁）
    expect(estimateCanvasTokens("Hello world! ".repeat(300))).toBeLessThan(1000);
  });

  it("never invokes or references Intl.Segmenter in text.ts", () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(path.join(dir, "..", "text.ts"), "utf8");
    // 剥离注释后严禁出现 Intl.Segmenter 调用
    const codeOnly = source.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/\/\/.*$/gmu, "");
    expect(codeOnly).not.toContain("Segmenter");
  });
});

describe("V2.2b truncateCanvasTextByTokens & chapterSummary guardrail (140 tokens, sentence-boundary safe)", () => {
  it("preserves summaries <= 140 tokens verbatim without trailing ellipsis", () => {
    expect(DEFAULT_CHAPTER_SUMMARY_MAX_TOKENS).toBe(140);
    expect(DEFAULT_CHAPTER_SUMMARY_RECOMMENDED_TOKENS).toBe(110);

    const summaryWithin140 =
      "Between 2022-01-21 and 2022-05-02, Joanna printed her first screenplay (2022-01-21), auditioned for a writing gig (2022-03-23), joined a writers group (2022-04-21), and started developing Finding Home while testing dairy-free dessert recipes. Nate won his first gaming tournament (mid-Jan 2022), dyed his hair purple (week of 2022-04-08), and won his second tournament (week of 2022-04-25).";
    const tokens = estimateCanvasTokens(summaryWithin140);
    expect(tokens).toBeGreaterThan(80);
    expect(tokens).toBeLessThanOrEqual(DEFAULT_CHAPTER_SUMMARY_MAX_TOKENS);

    expect(truncateCanvasTextByTokens(summaryWithin140, DEFAULT_CHAPTER_SUMMARY_MAX_TOKENS)).toBe(
      summaryWithin140,
    );
    expect(sanitizeChapterSummary(summaryWithin140)).toBe(summaryWithin140);
    expect(sanitizeChapterSummary(summaryWithin140)).not.toMatch(/…$/u);
  });

  it("cuts cleanly at sentence/semicolon boundary in [65%, 100%] without slicing '(week of 2022-06-03)' in half", () => {
    // 构造超过 140 tokens 的多句摘要，且末句末尾含日期括号 `(week of 2022-06-03)`：
    // 若粗暴硬截断会产生 `(week of 202…`；V2.2b 应在 [65%, 100%] 区间内的前一句句号处干净收尾。
    const sentence1 =
      "Between 2022-05-12 and 2022-06-05, Joanna hiked new forest trails near her town and photographed Whispering Falls (2022-05-12), while Nate adopted a playful rescue dog named Max (2022-05-20) and kept practicing for upcoming regional competitions.";
    const sentence2 =
      "Joanna finished her third screenplay about loss, identity, and connection, shared full revisions with her writing group, and received a generic rejection letter from a major production company (2022-06-03).";
    const sentence3 =
      "Nate also won another regional video game tournament (week of 2022-06-03) and planned a summer gaming party for his local friends to celebrate together.";
    const overLimit = `${sentence1} ${sentence2} ${sentence3}`;

    expect(estimateCanvasTokens(overLimit)).toBeGreaterThan(DEFAULT_CHAPTER_SUMMARY_MAX_TOKENS);
    const expectedClean = `${sentence1} ${sentence2}`;
    expect(estimateCanvasTokens(expectedClean)).toBeGreaterThanOrEqual(
      Math.ceil(DEFAULT_CHAPTER_SUMMARY_MAX_TOKENS * 0.65),
    );
    expect(estimateCanvasTokens(expectedClean)).toBeLessThanOrEqual(
      DEFAULT_CHAPTER_SUMMARY_MAX_TOKENS,
    );

    const truncated = truncateCanvasTextByTokens(overLimit, DEFAULT_CHAPTER_SUMMARY_MAX_TOKENS);
    expect(truncated).toBe(expectedClean);
    expect(truncated).toMatch(/\(2022-06-03\)\.$/u);
    expect(truncated).not.toContain("(week of 202");
    expect(truncated).not.toMatch(/…$/u);
    expect(estimateCanvasTokens(truncated)).toBeLessThanOrEqual(DEFAULT_CHAPTER_SUMMARY_MAX_TOKENS);

    // 同步校验分号 `; ` 与中文句界 `。` / `；` 干净截断
    const semicolonSummary = `${"A".repeat(120)}; ${"B".repeat(180)}; ${"C".repeat(200)} (week of 2022-06-03)`;
    const cutSemicolon = truncateCanvasTextByTokens(semicolonSummary, 100);
    expect(cutSemicolon).toBe(`${"A".repeat(120)}; ${"B".repeat(180)};`);
    expect(estimateCanvasTokens(cutSemicolon)).toBeLessThanOrEqual(100);

    const cjkSummary = `${"一月到三月期间完成了多轮排练与初稿整理。".repeat(3)}四月完成了剧场首演并复盘记录；五月计划继续巡演与录制工作。`;
    const cutCjk = truncateCanvasTextByTokens(cjkSummary, 80);
    expect(cutCjk).toMatch(/[。；]$/u);
    expect(cutCjk).not.toMatch(/…$/u);
    expect(estimateCanvasTokens(cutCjk)).toBeLessThanOrEqual(80);
  });

  it("falls back safely to word/code-point boundary with ellipsis when no punctuation exists in [65%, 100%]", () => {
    // 1. 纯英文无标点长串：应在词边界断开并附 `…`，且不超限
    const wordsOnly = Array.from({ length: 120 }, (_, i) => `milestone${i}`).join(" ");
    const cutWords = truncateCanvasTextByTokens(wordsOnly, 80);
    expect(cutWords).toMatch(/…$/u);
    expect(estimateCanvasTokens(cutWords)).toBeLessThanOrEqual(80);
    // 词边界回退不应把末尾词切半（应以完整 milestone<digits> 结尾后接 …）
    expect(cutWords).toMatch(/milestone\d+…$/u);

    // 2. 完全无标点、无空格的超长连续串（含 emoji 代理对）：按 Unicode 码点安全截断，绝不撕裂代理对
    const unspaced = `${"🔥".repeat(20)}${"x".repeat(700)}`;
    const cutUnspaced = truncateCanvasTextByTokens(unspaced, 140);
    expect(cutUnspaced).toMatch(/…$/u);
    expect(estimateCanvasTokens(cutUnspaced)).toBeLessThanOrEqual(140);
    // 确保不含孤立 UTF-16 代理码元
    expect(/[\uD800-\uDFFF]/u.test(cutUnspaced)).toBe(false);
  });
});
