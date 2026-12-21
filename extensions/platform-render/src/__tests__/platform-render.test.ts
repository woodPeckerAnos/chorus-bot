import type { ChannelCapabilities } from "@chorus-bot/contracts";
import { describe, expect, it } from "vitest";
import { NumberedInteractionFallback, renderEgress } from "../index.js";

describe("extensions/platform-render", () => {
  it("plain_text 模式通过确定性 AST 将标题转段落标识、表格转键值对列表、链接转尾注并语义分段", () => {
    const plainCaps: ChannelCapabilities = {
      streamingEdit: "none",
      markdown: "plain_text",
      thinkingChannel: "drop",
      interactionUI: "numbered_text",
      maxMessageChars: 120,
      mediaInbound: ["image"],
    };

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
      capabilities: plainCaps,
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
