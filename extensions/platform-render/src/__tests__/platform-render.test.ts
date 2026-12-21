import type { ChannelCapabilities } from "@chorus-bot/contracts";
import { describe, expect, it } from "vitest";
import { chunkTextSemantically, NumberedInteractionFallback, renderEgress } from "../index.js";

const PLAIN_CAPS: ChannelCapabilities = {
  streamingEdit: "none",
  markdown: "plain_text",
  thinkingChannel: "drop",
  interactionUI: "numbered_text",
  maxMessageChars: 120,
  mediaInbound: ["image"],
};

const SUBSET_CAPS: ChannelCapabilities = {
  streamingEdit: "throttled_edit",
  markdown: "subset",
  thinkingChannel: "status_hint",
  interactionUI: "inline_buttons",
  maxMessageChars: 300,
  mediaInbound: ["image", "audio"],
};

describe("extensions/platform-render", () => {
  it("plain_text 模式通过 unified/remark-gfm AST 将标题转【...】、表格转键值对列表、链接转编号尾注并语义分段", () => {
    const markdown = [
      "# 发布摘要",
      "",
      "| 服务 | 状态 | 耗时 |",
      "| --- | --- | --- |",
      "| kernel | HEALTHY | 12ms |",
      "| render | DEGRADED | 500ms |",
      "",
      "详情请看 [监控面板](https://status.example.com/chorus) 与 [回滚指南](https://docs.example.com/rollback)。",
    ].join("\n");

    const rendered = renderEgress({
      sessionId: "s1",
      turnId: "t1",
      text: markdown,
      capabilities: PLAIN_CAPS,
    });

    expect(rendered.format).toBe("plain_text");
    expect(rendered.text).toContain("【发布摘要】");
    expect(rendered.text).toContain("服务: kernel；状态: HEALTHY；耗时: 12ms");
    expect(rendered.text).toContain("监控面板[1]");
    expect(rendered.text).toContain("[1] https://status.example.com/chorus");
    expect(rendered.text).toContain("[2] https://docs.example.com/rollback");
    expect(rendered.segments.length).toBeGreaterThanOrEqual(2);
    for (const seg of rendered.segments) {
      expect(seg.length).toBeLessThanOrEqual(120);
    }
  });

  it("AST 边界保护：围栏代码块内含 ### 注释与 | a | b | 表格竖线在 plain_text 和 subset 下均绝不被误伤", () => {
    const markdown = [
      "## 排查脚本",
      "",
      "```bash",
      "### 这是 shell 注释，不是 Markdown 标题",
      "echo '| col1 | col2 |'",
      "echo '| --- | --- |'",
      "echo '| val1 | val2 |'",
      "grep -E 'foo|bar' app.log",
      "```",
      "",
      "外部正常段落中的 **重点** 照常降级。",
    ].join("\n");

    const plain = renderEgress({
      sessionId: "s-code",
      turnId: "t-code",
      text: markdown,
      capabilities: { ...PLAIN_CAPS, maxMessageChars: 500 },
    });

    expect(plain.text).toContain("【排查脚本】");
    expect(plain.text).toContain("[代码:bash]");
    expect(plain.text).toContain("### 这是 shell 注释，不是 Markdown 标题");
    expect(plain.text).not.toContain("【这是 shell 注释，不是 Markdown 标题】");
    expect(plain.text).toContain("echo '| col1 | col2 |'");
    expect(plain.text).toContain("echo '| --- | --- |'");
    expect(plain.text).toContain("grep -E 'foo|bar' app.log");
    expect(plain.text).toContain("外部正常段落中的 重点 照常降级。");
    expect(plain.text).not.toContain("**重点**");

    const subset = renderEgress({
      sessionId: "s-code",
      turnId: "t-code-2",
      text: markdown,
      capabilities: SUBSET_CAPS,
    });
    expect(subset.text).toContain("**排查脚本**");
    expect(subset.text).toContain("```bash\n### 这是 shell 注释，不是 Markdown 标题");
    expect(subset.text).toContain("echo '| col1 | col2 |'");
  });

  it("Intl.Segmenter 安全分段：绝不从中间劈断复合 ZWJ Emoji 或完整 URL", () => {
    const familyEmoji = "👨‍👩‍👧‍👦"; // 11 UTF-16 code units, 1 grapheme cluster
    const devEmoji = "👩🏽‍💻"; // 7 UTF-16 code units, 1 grapheme cluster
    const textWithEmojis = `${"测".repeat(15)}${familyEmoji}${"试".repeat(12)}${devEmoji}${"完".repeat(10)}`;

    const emojiSegments = chunkTextSemantically(textWithEmojis, 24, false);
    expect(emojiSegments.length).toBeGreaterThanOrEqual(2);
    // 拼接回原串后复合 Emoji 必须完整无损，且任一分段内不存在孤立代理项或断裂 ZWJ。
    expect(emojiSegments.join("")).toBe(textWithEmojis);
    expect(emojiSegments.some((seg) => seg.includes(familyEmoji))).toBe(true);
    expect(emojiSegments.some((seg) => seg.includes(devEmoji))).toBe(true);
    for (const seg of emojiSegments) {
      expect(seg.length).toBeLessThanOrEqual(24);
      // 严禁出现被腰斩的高/低代理项或首尾裸露 ZWJ (\u200d)。
      expect(seg.startsWith("\u200d")).toBe(false);
      expect(seg.endsWith("\u200d")).toBe(false);
      expect(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(seg),
      ).toBe(false);
    }

    const longUrl = "https://docs.chorus-bot.example.com/guide/ring0-gateway/architecture";
    const textWithUrl = `请直接查阅这份完整的架构规范文档：${longUrl}，并在核对后把改动推送到测试分支。`;
    const urlSegments = chunkTextSemantically(textWithUrl, 80, false);
    expect(urlSegments.length).toBeGreaterThanOrEqual(2);
    // 完整 URL 必须整体落在同一分段中，绝不被劈成两半。
    expect(urlSegments.some((seg) => seg.includes(longUrl))).toBe(true);
    for (const seg of urlSegments) {
      expect(seg.length).toBeLessThanOrEqual(80);
    }
  });

  it("受限 IM 强交互编号文本降级与本地拦截：命中合法编号直接生成 interaction.resolve，不惊动 LLM", () => {
    let now = 1_700_000_000_000;
    const fallback = new NumberedInteractionFallback({ now: () => now });

    const confirmText = fallback.renderPrompt("s-im", {
      interactionId: "ix-confirm-1",
      kind: "confirm",
      title: "执行生产回滚",
      prompt: "确认回滚至 v1.0.0？",
      expiresAt: now + 30_000,
    });
    expect(confirmText).toContain("回复 1 确认 / 2 取消");

    // 无关闲聊不误拦截。
    expect(fallback.tryInterceptReply("s-im", "等一下先别动")).toEqual({ intercepted: false });
    // 回复编号 1 直接产出 interaction.resolve。
    const hit = fallback.tryInterceptReply("s-im", "1", "user-42");
    expect(hit).toEqual({
      intercepted: true,
      resolveParams: {
        interactionId: "ix-confirm-1",
        sessionId: "s-im",
        response: { confirmed: true },
        actorId: "user-42",
      },
    });
    // 消费后不再重复拦截。
    expect(fallback.tryInterceptReply("s-im", "1")).toEqual({ intercepted: false });

    // select + 过期场景：过期后不再拦截。
    fallback.renderPrompt("s-im", {
      interactionId: "ix-select-1",
      kind: "select",
      title: "选择环境",
      prompt: "部署到哪个集群？",
      options: [
        { id: "staging", label: "预发" },
        { id: "prod", label: "生产" },
      ],
      expiresAt: now + 1_000,
    });
    now += 2_000;
    expect(fallback.tryInterceptReply("s-im", "2")).toEqual({ intercepted: false });
  });
});
