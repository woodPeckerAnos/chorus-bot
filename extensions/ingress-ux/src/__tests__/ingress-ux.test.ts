import type { InputEnvelope } from "@chorus-bot/contracts";
import { describe, expect, it, vi } from "vitest";
import { IngressCoalescer, preprocessInputEnvelope } from "../index.js";

describe("extensions/ingress-ux", () => {
  it("纯文本包即时放行；纯媒体与后续补充文本在防抖窗内合并为单个 InputEnvelope", async () => {
    vi.useFakeTimers();
    try {
      const flushed: InputEnvelope[] = [];
      const coalescer = new IngressCoalescer({
        windowMs: 1_500,
        maxWaitMs: 6_000,
        onFlush: (env) => {
          flushed.push(env);
        },
        now: () => Date.now(),
      });

      // 1. 纯文本单包：0ms 即时放行。
      const plain: InputEnvelope = {
        turnId: "t-plain",
        sessionId: "s1",
        idempotencyKey: "k-plain",
        parts: [{ type: "text", content: "今天天气怎么样" }],
      };
      await coalescer.push(plain);
      expect(flushed).toHaveLength(1);
      expect(flushed[0]?.turnId).toBe("t-plain");

      // 2. 先发图片 -> 挂起 1500ms；1000ms 后补发说明文本 -> 续期并合并成一个信封。
      const mediaOnly: InputEnvelope = {
        turnId: "t-img",
        sessionId: "s1",
        idempotencyKey: "k-img",
        parts: [{ type: "media", kind: "image", assetId: "img-1", mimeType: "image/png" }],
      };
      const p1 = coalescer.push(mediaOnly);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(flushed).toHaveLength(1);

      const followUp: InputEnvelope = {
        turnId: "t-caption",
        sessionId: "s1",
        idempotencyKey: "k-caption",
        parts: [{ type: "text", content: "帮我看看这张图里哪里报错" }],
      };
      const p2 = coalescer.push(followUp);
      await vi.advanceTimersByTimeAsync(1_000);
      // 续期后还没满 1500ms，尚未 flush。
      expect(flushed).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(500);
      const [m1, m2] = await Promise.all([p1, p2]);
      expect(flushed).toHaveLength(2);
      expect(m1).toEqual(m2);
      expect(m1.parts).toHaveLength(2);
      expect(m1.parts[0]?.type).toBe("media");
      expect(m1.parts[1]?.type).toBe("text");
      coalescer.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preprocessInputEnvelope 整理 thread_log 时序并为无外部 Key 的媒体生成元数据摘要", async () => {
    const result = await preprocessInputEnvelope({
      envelope: {
        turnId: "t-pre",
        sessionId: "s1",
        idempotencyKey: "k-pre",
        parts: [
          {
            type: "media",
            kind: "audio",
            assetId: "aud-7",
            mimeType: "audio/ogg",
            durationMs: 4200,
          },
          {
            type: "thread_log",
            title: "故障复盘",
            messages: [
              { sender: "Bob", ts: "2026-12-21T08:05:00Z", text: "已经回滚好了" },
              { sender: "Alice", ts: "2026-12-21T08:00:00Z", text: "线上 502 了" },
            ],
          },
        ],
      },
    });

    const media = result.envelope.parts[0];
    expect(media?.type === "media" && media.fastSummary).toContain("assetId=aud-7");
    expect(media?.type === "media" && media.fastSummary).toContain("durationMs=4200");

    const thread = result.envelope.parts[1];
    expect(thread?.type === "thread_log" && thread.messages[0]?.sender).toBe("Alice");
    expect(thread?.type === "thread_log" && thread.messages[1]?.sender).toBe("Bob");
  });
});
