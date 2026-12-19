import { FakeLlmClient } from "@chorus-bot/llm";
import { afterEach, describe, expect, it } from "vitest";

import { estimateCanvasTokens, MemorySidecar } from "../../index.js";
import { cleanupMemorySidecarTestResources, emptyPlan, track } from "./helpers.js";

afterEach(cleanupMemorySidecarTestResources);

describe("WorkingCanvasManager 3-tier watermarks, compaction retry & rollback", () => {
  it("carries full over-limit draft and exact excess tokens into safety-valve retry and succeeds on first in-place trim with hardLimitRollback=0", async () => {
    const overLimitDraft = "Over-limit candidate draft content with dense facts. ".repeat(15); // ~199 tokens > 120
    const overLimitTokens = estimateCanvasTokens(overLimitDraft.trimEnd());
    expect(overLimitTokens).toBeGreaterThan(120);

    let retryPayload: Record<string, unknown> | undefined;
    let retrySystemPrompt = "";

    const llm = new FakeLlmClient({
      onStructured: (req) => {
        if (req.schemaName === "chorus_canvas_compaction") {
          retrySystemPrompt = req.systemPrompt;
          retryPayload = JSON.parse(req.messages[0]!.content) as Record<string, unknown>;
          return {
            canvasEdits: [
              {
                op: "rewrite",
                content:
                  "## Trimmed In-Place\n- Kept essential updates within the 120-token safety valve.",
              },
            ],
          };
        }
        return emptyPlan({
          canvasEdits: [{ op: "rewrite", content: overLimitDraft }],
        });
      },
    });

    const sidecar = track(
      new MemorySidecar({
        llmClient: llm,
        canvasLimits: { targetTokens: 60, softLimitTokens: 90, hardLimitTokens: 120 },
        maxSafetyRetries: 2,
      }),
    );

    const commit = await sidecar.onTurnCommitted({
      sessionId: "s-safety-rescue",
      userText: "Here is a huge batch of new milestones from today's planning session.",
      actualBotSpokenText: "Noted.",
    });

    const mem = commit["memory"] as {
      canvasOutcome: string;
      canvasUpdated: boolean;
      canvasCompacted: boolean;
      safetyValveRetries: number;
      safetyValveRescued: boolean;
    };
    expect(mem.canvasOutcome).toBe("applied");
    expect(mem.canvasUpdated).toBe(true);
    expect(mem.canvasCompacted).toBe(true);
    expect(mem.safetyValveRetries).toBe(1);
    expect(mem.safetyValveRescued).toBe(true);

    // 验证安全阀重试请求确实收到了超限草稿全文与精确超额 Token 数
    expect(retryPayload).toBeDefined();
    expect(retryPayload!["proposedDraftMarkdown"]).toBe(overLimitDraft.trimEnd());
    expect(retryPayload!["proposedTokens"]).toBe(overLimitTokens);
    expect(retryPayload!["safetyValveTokens"]).toBe(120);
    expect(retryPayload!["overByTokens"]).toBe(overLimitTokens - 120);
    expect(retrySystemPrompt).toContain(`proposed: ${overLimitTokens} tokens`);
    expect(retrySystemPrompt).toContain(
      `safety_valve: 120 tokens, over_by: ${overLimitTokens - 120} tokens`,
    );

    const telemetry = sidecar.getCanvasTelemetry("s-safety-rescue");
    expect(telemetry.applied).toBe(1);
    expect(telemetry.hardLimitRollback).toBe(0);
    expect(telemetry.safetyValveRetryCount).toBe(1);
    expect(telemetry.safetyValveRescuedCount).toBe(1);
  });

  it("classifies all 4 no-change outcomes (intentionalNoOp, replaceMiss, hardLimitRollback, schemaFallback) mutually exclusively with exact counts", async () => {
    let callIdx = 0;
    const seenMeters: string[] = [];

    const llm = new FakeLlmClient({
      onStructured: (req) => {
        if (req.schemaName === "chorus_canvas_compaction") {
          // 2 次安全阀原地重试均故意继续超限
          return {
            canvasEdits: [{ op: "rewrite", content: "超安全阀重试依然过长".repeat(40) }],
          };
        }
        if (req.schemaName === "chorus_canvas_fork") {
          // 安全阀翻页交接也故意继续超限 -> 整体回滚，触发 hardLimitRollback
          return {
            canvasEdits: [
              {
                op: "seal_and_fork",
                chapterSummary: "Initial chapter summary",
                carryOverMarkdown: "翻页交接依然超过安全阀".repeat(30),
              },
            ],
          };
        }
        callIdx += 1;
        const payload = JSON.parse(req.messages[0]!.content) as { meter: string };
        seenMeters.push(payload.meter);

        // Turn 1: applied (seed canvas)
        if (callIdx === 1) {
          return emptyPlan({
            canvasEdits: [{ op: "rewrite", content: "## Active\n- Initial fact" }],
          });
        }
        // Turn 2: intentionalNoOp (empty edits)
        if (callIdx === 2) {
          return emptyPlan();
        }
        // Turn 3: replaceMiss (oldText not found)
        if (callIdx === 3) {
          return emptyPlan({
            canvasEdits: [{ op: "replace", oldText: "NON_EXISTENT_SUBSTRING", newText: "Updated" }],
          });
        }
        // Turn 4: hardLimitRollback (exceeds hardLimitTokens=60 and exhausts 2 retries)
        if (callIdx === 4) {
          return emptyPlan({
            canvasEdits: [{ op: "rewrite", content: "初始草稿就严重超过安全阀上限".repeat(20) }],
          });
        }
        // Turn 5: schemaFallback (throws parse / LLM error)
        if (callIdx === 5) {
          throw new Error("Simulated malformed JSON / schema validation failure");
        }
        // Turn 6: intentionalNoOp to inspect schemaFallback receipt in meter
        return emptyPlan();
      },
    });

    const sidecar = track(
      new MemorySidecar({
        llmClient: llm,
        canvasLimits: { targetTokens: 30, softLimitTokens: 45, hardLimitTokens: 60 },
        maxSafetyRetries: 2,
      }),
    );

    const outcomes: string[] = [];
    for (let i = 1; i <= 6; i += 1) {
      const res = await sidecar.onTurnCommitted({
        sessionId: "s-outcomes",
        userText: `Turn ${i}: sharing enough substantive context for extraction.`,
        actualBotSpokenText: "Noted.",
      });
      outcomes.push((res["memory"] as { canvasOutcome: string }).canvasOutcome);
    }

    expect(outcomes).toEqual([
      "applied",
      "intentionalNoOp",
      "replaceMiss",
      "hardLimitRollback",
      "schemaFallback",
      "intentionalNoOp",
    ]);

    // 核验每一轮的失败回执都在下一轮 `[meter]` 中明文透出给模型
    expect(seenMeters[3]).toContain("last_edit: replaceMiss");
    expect(seenMeters[4]).toContain("last_edit: hardLimitRollback");
    expect(seenMeters[5]).toContain("last_edit: schemaFallback");

    const telemetry = sidecar.getCanvasTelemetry("s-outcomes");
    expect(telemetry).toEqual({
      totalTurns: 6,
      applied: 1,
      compactApplied: 1, // Turn 1 used rewrite -> COMPACT
      intentionalNoOp: 2,
      hardLimitRollback: 1,
      replaceMiss: 1,
      schemaFallback: 1,
      inPlaceShrinkRetryTriggered: 2,
      inPlaceShrinkRetryRescued: 0,
      safetyValveForkTriggered: 1,
      safetyValveForkRescued: 0,
      safetyValveRetryCount: 2,
      safetyValveRescuedCount: 0,
      chapterCount: 0,
      voluntaryForkCount: 0,
      safetyValveForkCount: 0,
    });
  });
});
