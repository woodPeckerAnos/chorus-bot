import { describe, expect, it } from "vitest";
import {
  ChannelCapabilitiesSchema,
  encodeIpcFrame,
  ExtensionManifestSchema,
  FailureNoticeSchema,
  HotEgressFrameSchema,
  InputEnvelopeSchema,
  IPC_PROTOCOL_VERSION,
  IpcFrameSchema,
  parseIpcFrame,
  SteadyEgressEventSchema,
} from "../index.js";

describe("IO & IPC 公共协议契约校验", () => {
  it("校验 InputEnvelope 的多模态部件、thread_log、ambient 及必填 idempotencyKey", () => {
    const valid = InputEnvelopeSchema.parse({
      turnId: "turn-1",
      sessionId: "sess-1",
      idempotencyKey: "idem-001",
      parts: [
        { type: "text", content: "看看这张图和群聊记录" },
        {
          type: "media",
          kind: "image",
          assetId: "asset-img-1",
          mimeType: "image/png",
          fastSummary: "一张终端报错截图",
        },
        {
          type: "thread_log",
          title: "研发群片段",
          messages: [
            { sender: "Alice", ts: "2026-12-21T08:00:00Z", text: "部署挂了" },
            { sender: "Bob", ts: 1766304060000, text: "看下日志" },
          ],
        },
      ],
      ambient: {
        location: { label: "Tokyo", coords: [35.6762, 139.6503], precision: "city" },
        clientSurface: "web",
        quotedTurnId: "turn-0",
      },
    });
    expect(valid.parts).toHaveLength(3);
    expect(valid.ambient?.location?.precision).toBe("city");

    // 缺少必填 idempotencyKey 必须被拒绝，杜绝无幂等保护的上行请求进入内核。
    expect(() =>
      InputEnvelopeSchema.parse({
        turnId: "turn-2",
        sessionId: "sess-1",
        parts: [{ type: "text", content: "hello" }],
      }),
    ).toThrow();
  });

  it("校验热态增量帧、稳态里程碑事件、FailureTaxonomy 与 ChannelCapabilities", () => {
    const thought = HotEgressFrameSchema.parse({
      kind: "thought_delta",
      sessionId: "sess-1",
      turnId: "turn-1",
      chunkIndex: 0,
      delta: "先查一下依赖图",
    });
    expect(thought.kind).toBe("thought_delta");

    const interaction = SteadyEgressEventSchema.parse({
      seq: 12,
      sessionId: "sess-1",
      turnId: "turn-1",
      kind: "interaction_requested",
      expiresAt: 1_800_000_000_000,
      createdAt: 1_799_999_900_000,
      payload: {
        interactionId: "ix-1",
        kind: "confirm",
        title: "确认执行",
        prompt: "是否继续发布？",
        expiresAt: 1_800_000_000_000,
      },
    });
    expect(interaction.seq).toBe(12);

    const failure = FailureNoticeSchema.parse({
      code: "INPUT_BLOCKED",
      turnId: "turn-1",
      retryable: false,
      userHint: "当前输入触发上游安全策略，请换个说法重试。",
      quarantinedNodeIds: ["evt-1"],
    });
    expect(failure.code).toBe("INPUT_BLOCKED");

    const capabilities = ChannelCapabilitiesSchema.parse({
      streamingEdit: "native",
      markdown: "full",
      thinkingChannel: "collapsible",
      interactionUI: "modal_overlay",
      maxMessageChars: 8000,
      mediaInbound: ["image", "audio", "video", "location", "thread_log"],
    });
    expect(capabilities.interactionUI).toBe("modal_overlay");
  });

  it("严格校验 NDJSON IPC 帧与 ExtensionManifest（req 强制带 reqId/traceId/method/deadlineAt）", () => {
    const encoded = encodeIpcFrame({
      v: IPC_PROTOCOL_VERSION,
      kind: "req",
      reqId: "req-1",
      traceId: "trace-1",
      method: "hook.render_egress",
      deadlineAt: Date.now() + 500,
      params: { text: "hello" },
    });
    expect(encoded.endsWith("\n")).toBe(true);
    const decoded = parseIpcFrame(encoded.trim());
    expect(decoded.kind).toBe("req");

    // 缺少 deadlineAt 的 req 帧必须被拒绝。
    expect(() =>
      IpcFrameSchema.parse({
        v: 1,
        kind: "req",
        reqId: "req-2",
        traceId: "trace-2",
        method: "sys.ping",
      }),
    ).toThrow();

    const manifest = ExtensionManifestSchema.parse({
      extensionId: "platform-render",
      buildRef: "v1.0.0",
      hooks: ["hook.render_egress"],
      limits: { maxRssBytes: 128 * 1024 * 1024, defaultTimeoutMs: 500 },
    });
    expect(manifest.hooks).toEqual(["hook.render_egress"]);
  });
});
