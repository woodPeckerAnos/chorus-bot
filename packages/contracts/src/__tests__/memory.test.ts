import { describe, expect, it } from "vitest";
import {
  MemoryAnnotationViewSchema,
  MemoryRecallPayloadSchema,
  MindStateSchema,
  PragmaticTelemetryItemSchema,
  PriorityDirectiveSchema,
  RecalledMemoryNodeSchema,
  WorkingCanvasProjectionSchema,
} from "../index.js";

describe("V2 memory contracts", () => {
  it("parses PriorityDirective, WorkingCanvasProjection, and PragmaticTelemetryItem", () => {
    const now = "2026-12-16T00:00:00.000Z";
    const directive = PriorityDirectiveSchema.parse({
      ruleId: "rule-1",
      ruleText: "严禁推荐含花生食物",
      source: "USER_EXPLICIT",
      createdAt: now,
    });
    expect(directive.source).toBe("USER_EXPLICIT");

    expect(() => PriorityDirectiveSchema.parse({
      ruleId: "rule-2",
      ruleText: "invalid source",
      source: "MODEL_AUTO",
      createdAt: now,
    })).toThrow();

    const canvas = WorkingCanvasProjectionSchema.parse({
      canvasVersion: 3,
      sha256Hash: "abc123",
      contentMarkdown: "## 当前关注\n- 正在准备马拉松",
      charCount: 16,
      hardLimitChars: 2200,
      referencedNodeIds: ["node-1"],
      updatedAt: now,
    });
    expect(canvas.canvasVersion).toBe(3);

    const telemetry = PragmaticTelemetryItemSchema.parse({
      cueKey: "马拉松",
      mentionsInLast3h: 2,
      botMentionsInLast3h: 1,
      mentionsInLast7d: 5,
      lastMentionedAt: now,
      lastInitiatedBy: "bot",
    });
    expect(telemetry.botMentionsInLast3h).toBe(1);
  });

  it("parses MemoryRecallPayload with ordered annotations and mode", () => {
    const now = "2026-12-16T00:00:00.000Z";
    const annotation = MemoryAnnotationViewSchema.parse({
      annotationId: "ann-1",
      note: "用户后来澄清其实只是少放辣，不是完全不吃辣",
      sourceTurnId: "turn-9",
      createdSeq: 9,
      createdAt: now,
    });
    const node = RecalledMemoryNodeSchema.parse({
      nodeId: "node-1",
      content: "用户偏好清淡饮食",
      evidenceQuote: "最近吃清淡点",
      evidenceCount: 2,
      createdSeq: 3,
      score: 0.88,
      annotations: [annotation],
    });
    const payload = MemoryRecallPayloadSchema.parse({
      query: "饮食口味",
      mode: "hybrid_online",
      nodes: [node],
    });
    expect(payload.nodes[0]?.annotations).toHaveLength(1);
  });

  it("keeps MindStateSchema backwards-compatible with V1 snapshots while adding V2 slots", () => {
    const v1Parsed = MindStateSchema.parse({
      sessionId: "s1",
      stateVersion: 1,
      updatedAt: "2026-12-16T00:00:00.000Z",
      recalledMemories: ["旧记忆摘要"],
    });
    expect(v1Parsed.recalledMemories).toEqual(["旧记忆摘要"]);
    expect(v1Parsed.priorityDirectives).toEqual([]);
    expect(v1Parsed.workingCanvas).toBeUndefined();
    expect(v1Parsed.pragmaticTelemetry).toEqual([]);
  });
});
