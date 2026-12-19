import { FakeLlmClient } from "@chorus-bot/llm";
import { afterEach, describe, expect, it } from "vitest";

import { MemorySidecar } from "../../index.js";
import { cleanupCanvasTestResources, emptyPlan, track } from "./helpers.js";

afterEach(cleanupCanvasTestResources);

describe("Working Canvas seal_and_fork paging channel (V2.1.3)", () => {
  it("Scenario 7 (V2.1.3a): deterministic duplicate-chapter guard blocks re-archiving same sourceSnapshotVersion or identical archived_markdown hash", () => {
    const sidecar = track(new MemorySidecar());
    const sessionId = "s-dedup-guard";

    // Seed v1
    sidecar.canvasManager.applyEdits({
      sessionId,
      edits: [{ op: "append", newText: "- Page 1 unique facts about Woodhaven trip." }],
      triggerReason: "seed",
      triggerSeq: 1,
    });

    // 正常封存 v1 为 Ch.1，并开启 Page 2 (v2)
    const ch1 = sidecar.canvasManager.sealAndFork({
      sessionId,
      chapterSummary: "Ch.1: Woodhaven trip.",
      carryOverMarkdown: "- Page 1 unique facts about Woodhaven trip.", // 故意让 v2 正文与 Ch.1 archived_markdown 哈希完全相同
      triggerSeq: 2,
    });
    expect(ch1.ok && ch1.forked).toBe(true);
    expect(sidecar.canvasManager.listChapters(sessionId)).toHaveLength(1);

    // 1) 尝试对与最新章 archived_markdown 哈希完全一致的活跃页二次封章 -> 被 archived_markdown_hash 防重守卫拦截！
    const dupHash = sidecar.canvasManager.sealAndFork({
      sessionId,
      chapterSummary: "Ch.2 duplicate of Ch.1",
      carryOverMarkdown: "- Fresh page 3",
      triggerSeq: 3,
    });
    expect(dupHash.ok).toBe(false);
    if (!dupHash.ok) {
      expect(dupHash.reason).toBe("duplicate_chapter_rejected");
      if (dupHash.reason === "duplicate_chapter_rejected") {
        expect(dupHash.duplicateBy).toBe("archived_markdown_hash");
        expect(dupHash.existingChapterIndex).toBe(1);
      }
    }
    expect(sidecar.canvasManager.listChapters(sessionId)).toHaveLength(1);

    // 2) 通过单事务组合编辑 [seal_and_fork, append, seal_and_fork] 尝试在同一 sourceSnapshotVersion 上连续封章 -> 被 source_snapshot_version 防重守卫拦截并整事务回滚！
    sidecar.canvasManager.applyEdits({
      sessionId,
      edits: [{ op: "rewrite", content: "- Page 2 genuinely evolved new content." }],
      triggerReason: "turn_committed",
      triggerSeq: 4,
    });
    const dupSameSourceVer = sidecar.canvasManager.applyEdits({
      sessionId,
      edits: [
        {
          op: "seal_and_fork",
          chapterSummary: "Ch.2 genuine",
          carryOverMarkdown: "- Page 3 intermediate",
        },
        {
          op: "seal_and_fork",
          chapterSummary: "Ch.3 same source version must abort",
          carryOverMarkdown: "- Page 4",
        },
      ],
      triggerReason: "FORK",
      triggerSeq: 5,
    });
    expect(dupSameSourceVer.ok).toBe(false);
    if (!dupSameSourceVer.ok) {
      expect(dupSameSourceVer.reason).toBe("duplicate_chapter_rejected");
      if (dupSameSourceVer.reason === "duplicate_chapter_rejected") {
        expect(dupSameSourceVer.duplicateBy).toBe("source_snapshot_version");
      }
    }
    // 整个事务原子回滚，仍只保留最初的 Ch.1。
    expect(sidecar.canvasManager.listChapters(sessionId)).toHaveLength(1);
  });

  it("Scenario 8 (V2.1.3a): exposes 3-metric [meter], freed-token fork receipt, and recent 6 archivedChapters window in planner payload", async () => {
    const seenPayloads: Array<{
      meter: string;
      archivedChapterCount: number;
      archivedChapters?: Array<{ chapterIndex: number; summary: string }>;
    }> = [];

    const llm = new FakeLlmClient({
      onStructured: (req) => {
        const payload = JSON.parse(req.messages[0]!.content) as {
          meter: string;
          archivedChapterCount: number;
          archivedChapters?: Array<{ chapterIndex: number; summary: string }>;
        };
        seenPayloads.push(payload);
        if (seenPayloads.length === 1) {
          return emptyPlan({
            canvasEdits: [
              {
                op: "seal_and_fork",
                chapterSummary: "Ch.8 incremental summary for latest phase.",
                carryOverMarkdown: "- Fresh Page 9 concise start.",
              },
            ],
          });
        }
        return emptyPlan();
      },
    });

    const sidecar = track(new MemorySidecar({ llmClient: llm }));
    const sessionId = "s-meter-window";

    // 先构造 7 个已封存章节（Ch.1..Ch.7），验证传给模型的 archivedChapters 自动窗口化为最近 6 条（Ch.2..Ch.7）
    sidecar.canvasManager.applyEdits({
      sessionId,
      edits: [{ op: "append", newText: "- Seed page 1 content." }],
      triggerReason: "seed",
      triggerSeq: 1,
    });
    for (let ch = 1; ch <= 7; ch += 1) {
      const res = sidecar.canvasManager.sealAndFork({
        sessionId,
        chapterSummary: `Ch.${ch} summary covering phase ${ch}.`,
        carryOverMarkdown: `- Page ${ch + 1} content ${"detail ".repeat(ch * 5)}`,
        triggerSeq: ch + 1,
      });
      expect(res.ok && res.forked).toBe(true);
    }

    const activeBefore = sidecar.canvasManager.getActivePageState(sessionId)!;
    await sidecar.onTurnCommitted({
      sessionId,
      userText: "Turn triggering Ch.8 fork to verify 3-metric meter and freed receipt.",
      actualBotSpokenText: "",
    });
    await sidecar.onTurnCommitted({
      sessionId,
      userText: "Follow-up turn to inspect forked Ch.8 receipt and windowed archivedChapters.",
      actualBotSpokenText: "",
    });

    expect(seenPayloads).toHaveLength(2);
    // 第 1 次调用：总章节 7，archivedChapters 窗口为最近 6 条（Ch.2..Ch.7），[meter] 含三口径读数
    expect(seenPayloads[0]!.archivedChapterCount).toBe(7);
    expect(seenPayloads[0]!.archivedChapters?.map((c) => c.chapterIndex)).toEqual([
      2, 3, 4, 5, 6, 7,
    ]);
    expect(seenPayloads[0]!.meter).toContain(
      `active_page: ${activeBefore.activeTokens} / 900 target (valve: 2000, fork_start_limit: 1000)`,
    );
    expect(seenPayloads[0]!.meter).toContain(
      `archived_index: ${activeBefore.archivedIndexTokens} tokens (7 chapters)`,
    );
    expect(seenPayloads[0]!.meter).toContain(
      `total_projection: ${activeBefore.totalProjectionTokens} tokens`,
    );

    // 第 2 次调用：总章节 8，archivedChapters 窗口推进为 Ch.3..Ch.8，last_edit 精确展示 forked Ch.8 (old -> new tokens, freed delta tokens)
    const activeAfter = sidecar.canvasManager.getActivePageState(sessionId)!;
    const expectedFreed = activeBefore.activeTokens - activeAfter.activeTokens;
    expect(seenPayloads[1]!.archivedChapterCount).toBe(8);
    expect(seenPayloads[1]!.archivedChapters?.map((c) => c.chapterIndex)).toEqual([
      3, 4, 5, 6, 7, 8,
    ]);
    expect(seenPayloads[1]!.meter).toContain(
      `last_edit: forked Ch.8 (${activeBefore.activeTokens} -> ${activeAfter.activeTokens} tokens, freed ${expectedFreed} tokens)`,
    );
  });

  it("Scenario 9 (V2.1.3a): maintains strict rescued <= triggered invariant across in-place shrink rescue, safety-valve fork rescue, and rollback paths", async () => {
    let turn = 0;
    const llm = new FakeLlmClient({
      onStructured: (req) => {
        if (req.schemaName === "chorus_canvas_compaction") {
          // Turn 1: 原地收缩救回成功；Turn 2 & Turn 3: 原地收缩失败
          if (turn === 1) {
            return {
              canvasEdits: [
                { op: "rewrite", content: "- Turn 1 rescued cleanly by in-place shrink." },
              ],
            };
          }
          return {
            canvasEdits: [
              { op: "rewrite", content: "In-place compaction still over limit. ".repeat(25) },
            ],
          };
        }
        if (req.schemaName === "chorus_canvas_fork") {
          // Turn 2: 安全阀翻页接管救回成功（<= forkCarryOverMaxTokens = 60）
          if (turn === 2) {
            return {
              canvasEdits: [
                {
                  op: "seal_and_fork",
                  chapterSummary: "Ch.1: Turn 1 content sealed by safety-valve takeover.",
                  carryOverMarkdown: "- Page 2 light start after Turn 2.",
                },
              ],
            };
          }
          // Turn 3: 安全阀翻页接管与轻装重试均超限 -> 回滚
          return {
            canvasEdits: [
              {
                op: "seal_and_fork",
                chapterSummary: "Ch.2 will roll back.",
                carryOverMarkdown: "Way too heavy carry-over that fails fork limit. ".repeat(20),
              },
            ],
          };
        }

        turn += 1;
        // 3 轮初始编辑全部超 hardLimitTokens (120)
        return emptyPlan({
          canvasEdits: [
            { op: "append", newText: `Turn ${turn} massive over-limit draft. `.repeat(25) },
          ],
        });
      },
    });

    const sidecar = track(
      new MemorySidecar({
        llmClient: llm,
        canvasLimits: {
          targetTokens: 50,
          softLimitTokens: 80,
          hardLimitTokens: 120,
          forkCarryOverMaxTokens: 60,
        },
        maxInPlaceShrinkRetries: 1,
      }),
    );
    const sessionId = "s-split-telemetry";

    sidecar.canvasManager.applyEdits({
      sessionId,
      edits: [{ op: "append", newText: "- Seed active page content." }],
      triggerReason: "seed",
      triggerSeq: 1,
    });

    // Path 1: 原地收缩救回 -> inPlaceTriggered=1, inPlaceRescued=1, forkTriggered=0, forkRescued=0
    const r1 = await sidecar.onTurnCommitted({
      sessionId,
      userText: "Turn 1 heavy content for shrink rescue.",
      actualBotSpokenText: "",
    });
    expect((r1["memory"] as { canvasOutcome: string }).canvasOutcome).toBe("applied");

    // Path 2: 原地收缩失败转安全阀翻页救回 -> inPlaceTriggered+=1, inPlaceRescued+=0, forkTriggered+=1, forkRescued+=1
    const r2 = await sidecar.onTurnCommitted({
      sessionId,
      userText: "Turn 2 heavy content for fork takeover rescue.",
      actualBotSpokenText: "",
    });
    expect((r2["memory"] as { canvasOutcome: string }).canvasOutcome).toBe("applied");

    // Path 3: 原地收缩失败转翻页也失败回滚 -> inPlaceTriggered+=1, inPlaceRescued+=0, forkTriggered+=1, forkRescued+=0, rollback+=1
    const r3 = await sidecar.onTurnCommitted({
      sessionId,
      userText: "Turn 3 heavy content that fails every rescue tier.",
      actualBotSpokenText: "",
    });
    expect((r3["memory"] as { canvasOutcome: string }).canvasOutcome).toBe("hardLimitRollback");

    const telemetry = sidecar.getCanvasTelemetry(sessionId);
    expect(telemetry.inPlaceShrinkRetryTriggered).toBe(3);
    expect(telemetry.inPlaceShrinkRetryRescued).toBe(1);
    expect(telemetry.safetyValveForkTriggered).toBe(2);
    expect(telemetry.safetyValveForkRescued).toBe(1);
    expect(telemetry.safetyValveForkCount).toBe(1);
    expect(telemetry.hardLimitRollback).toBe(1);
    expect(telemetry.chapterCount).toBe(1);
    // 核心不变量：两组独立遥测均严格满足 rescued <= triggered，杜绝 0 / 9 错配
    expect(telemetry.inPlaceShrinkRetryRescued).toBeLessThanOrEqual(
      telemetry.inPlaceShrinkRetryTriggered,
    );
    expect(telemetry.safetyValveForkRescued).toBeLessThanOrEqual(
      telemetry.safetyValveForkTriggered,
    );
  });
});
