import { DatabaseSync } from "node:sqlite";

import { FakeLlmClient } from "@chorus-bot/llm";
import { afterEach, describe, expect, it } from "vitest";

import { estimateCanvasTokens, MemorySidecar } from "../../index.js";
import {
  cleanupMemorySidecarTestResources,
  emptyPlan,
  temporaryDatabasePath,
  track,
} from "./helpers.js";

afterEach(cleanupMemorySidecarTestResources);

describe("WorkingCanvasManager 3-tier watermarks, compaction retry & rollback", () => {
  it("supports partial replace/append, skips version bump on identical hash, rejects over hard limit, and rolls back", async () => {
    const warnings: string[] = [];
    const llm = new FakeLlmClient({
      structured: [
        // 第 1 次编辑超出 hardLimitChars (60)
        emptyPlan({
          canvasEdits: [{ op: "append", newText: "超长内容".repeat(30) }],
        }),
        // 触发 1 次原地收缩重试，仍超硬上限
        {
          canvasEdits: [{ op: "append", newText: "还是超长".repeat(25) }],
        },
        // 转入 1 次安全阀翻页交接，carryOverMarkdown 依然超限
        {
          canvasEdits: [
            {
              op: "seal_and_fork",
              chapterSummary: "饮食过敏记录",
              carryOverMarkdown: "翻页交接也超限".repeat(25),
            },
          ],
        },
        // 触发 1 次翻页轻装精简重试，依然超限 -> 整体回滚零脏写
        {
          canvasEdits: [
            {
              op: "seal_and_fork",
              chapterSummary: "饮食过敏记录",
              carryOverMarkdown: "轻装重试依然超限".repeat(25),
            },
          ],
        },
      ],
    });
    const sidecar = track(
      new MemorySidecar({
        llmClient: llm,
        canvasLimits: { targetChars: 30, softLimitChars: 45, hardLimitChars: 60 },
        onCanvasWarning: (msg) => warnings.push(msg),
      }),
    );

    const v1 = sidecar.canvasManager.applyEdits({
      sessionId: "s-canvas",
      edits: [{ op: "append", newText: "## 饮食\n- 花生过敏" }],
      triggerReason: "init",
      triggerSeq: 1,
    });
    expect(v1.ok && v1.changed && v1.snapshot.canvasVersion === 1).toBe(true);

    // 相同内容 hash 不递增版本。
    const noop = sidecar.canvasManager.applyEdits({
      sessionId: "s-canvas",
      edits: [{ op: "replace", oldText: "花生过敏", newText: "花生过敏" }],
      triggerReason: "noop",
      triggerSeq: 2,
    });
    expect(noop.ok && !noop.changed && noop.snapshot.canvasVersion === 1).toBe(true);

    // 局部 replace 生效并递增至 v2。
    const v2 = sidecar.canvasManager.applyEdits({
      sessionId: "s-canvas",
      edits: [{ op: "replace", oldText: "花生过敏", newText: "花生与腰果过敏" }],
      triggerReason: "update",
      triggerSeq: 3,
    });
    expect(v2.ok && v2.changed && v2.snapshot.canvasVersion === 2).toBe(true);

    // 通过侧车触发超硬上限 + 重试仍失败 -> 回滚至 v2 并记录告警。
    await sidecar.onTurnCommitted({
      sessionId: "s-canvas",
      userText: "顺便记住我喜欢很多很多非常复杂的细节内容",
      actualBotSpokenText: "好的",
    });
    expect(warnings.length).toBeGreaterThan(0);
    expect(sidecar.canvasManager.getCurrentSnapshot("s-canvas")?.canvasVersion).toBe(2);

    // 回滚到 v1 产生单调递增的 v3 快照。
    const rolled = sidecar.canvasManager.rollbackToVersion({
      sessionId: "s-canvas",
      targetVersion: 1,
      triggerSeq: 5,
    });
    expect(rolled?.canvasVersion).toBe(3);
    expect(rolled?.contentMarkdown).toContain("- 花生过敏");
  });

  it("supports atomic rewrite with hardLimitTokens guard, sha256 dedup, and 20 high-density turns with COMPACT telemetry", async () => {
    const dbPath = temporaryDatabasePath();
    const hardLimitTokens = 180;
    const softLimitTokens = 130;
    const targetTokens = 90;
    let turnCounter = 0;

    // 模拟连续 20 轮高密度英文对话更新：
    // - 未超软压力线时增量 append；
    // - 超软压力线或逼近安全阀时自主使用 rewrite 重组提炼（不强迫 <= targetTokens，只要 <= hardLimitTokens）；
    // - 第 10 轮故意首次超安全阀，验证携带超限草稿与精确超额 Token 原地收缩重试成功。
    const llm = new FakeLlmClient({
      onStructured: (req) => {
        if (req.schemaName === "chorus_canvas_compaction") {
          const payload = JSON.parse(req.messages[0]!.content) as {
            proposedTokens: number;
            safetyValveTokens: number;
            overByTokens: number;
            proposedDraftMarkdown: string;
          };
          expect(payload.proposedTokens).toBeGreaterThan(payload.safetyValveTokens);
          expect(payload.overByTokens).toBe(payload.proposedTokens - payload.safetyValveTokens);
          expect(payload.proposedDraftMarkdown).toContain("Turn 10 overflow payload");
          return {
            canvasEdits: [
              {
                op: "rewrite",
                content: `# Summary (Turn ${turnCounter})\n- Compacted facts up to turn ${turnCounter} within safety valve.`,
              },
            ],
          };
        }

        turnCounter += 1;
        const payload = JSON.parse(req.messages[0]!.content) as {
          meter?: string;
          sessionTimestamp?: string;
          currentCanvas: {
            markdown: string;
            estimatedTokens: number;
            targetTokens: number;
            softLimitTokens: number;
            hardLimitTokens: number;
            overSoftLimit: boolean;
          };
        };
        expect(payload.meter).toMatch(/^\[meter\] active_page: \d+ \/ 90 target/);
        expect(payload.sessionTimestamp).toMatch(/^2026-12-/);
        expect(payload.currentCanvas.hardLimitTokens).toBe(hardLimitTokens);

        // 第 10 轮故意超出 hardLimitTokens（ASCII 4 chars/token，故需 > 720 ASCII chars）
        if (turnCounter === 10) {
          return emptyPlan({
            canvasEdits: [
              {
                op: "append",
                newText: `- Turn 10 overflow payload ${"x".repeat(hardLimitTokens * 5)}`,
              },
            ],
          });
        }

        // 超软水位时自主用 rewrite 重组并保留最新轮次（刻意保持在 targetTokens..softLimitTokens 之间，验证不做 <= targetTokens 机械拦截）。
        if (payload.currentCanvas.overSoftLimit) {
          return emptyPlan({
            canvasEdits: [
              {
                op: "rewrite",
                content: `# Ongoing Notes (v${turnCounter})\n- Condensed history through turn ${turnCounter - 1} with rich project context and timeline highlights.\n- Latest update from turn ${turnCounter}: milestone reached.`,
              },
            ],
          });
        }

        return emptyPlan({
          canvasEdits: [
            {
              op: "append",
              newText: `- Turn ${turnCounter}: Caroline shared a detailed update #${turnCounter} about her ongoing community project and upcoming milestones.`,
            },
          ],
        });
      },
    });

    let clockMs = Date.parse("2026-12-01T10:00:00.000Z");
    const sidecar = track(
      new MemorySidecar({
        databasePath: dbPath,
        llmClient: llm,
        canvasLimits: { targetTokens, softLimitTokens, hardLimitTokens },
        now: () => new Date(clockMs),
      }),
    );

    // 先直接验证 rewrite 遵守 hardLimitTokens 与 sha256 去重。
    const directTooBig = sidecar.canvasManager.applyEdits({
      sessionId: "s-rewrite-direct",
      edits: [{ op: "rewrite", content: "a".repeat(hardLimitTokens * 4 + 1) }],
      triggerReason: "test",
      triggerSeq: 1,
    });
    expect(directTooBig.ok).toBe(false);
    if (!directTooBig.ok && directTooBig.reason === "hard_limit_exceeded") {
      expect(directTooBig.excessTokens).toBe(1);
    }

    const directOk = sidecar.canvasManager.applyEdits({
      sessionId: "s-rewrite-direct",
      edits: [{ op: "rewrite", content: "Clean reorganized notes." }],
      triggerReason: "test",
      triggerSeq: 2,
    });
    expect(directOk.ok && directOk.changed && directOk.snapshot.canvasVersion === 1).toBe(true);

    const directDup = sidecar.canvasManager.applyEdits({
      sessionId: "s-rewrite-direct",
      edits: [{ op: "rewrite", content: "Clean reorganized notes." }],
      triggerReason: "test",
      triggerSeq: 3,
    });
    expect(directDup.ok && !directDup.changed && directDup.snapshot.canvasVersion === 1).toBe(true);

    // 连续推进 20 轮高密度更新。
    for (let i = 1; i <= 20; i += 1) {
      clockMs += 24 * 60 * 60 * 1_000;
      await sidecar.onTurnCommitted({
        sessionId: "s-20turns",
        userText: `Turn ${i}: Caroline and Melanie discussed project milestone ${i} in detail.`,
        actualBotSpokenText: "",
      });
    }

    const finalSnap = sidecar.canvasManager.getCurrentSnapshot("s-20turns");
    expect(finalSnap).toBeDefined();
    expect(finalSnap!.contentMarkdown.toLowerCase()).toContain("turn 20");
    expect(finalSnap!.estimatedTokens ?? 0).toBeLessThanOrEqual(hardLimitTokens);

    const telemetry = sidecar.getCanvasTelemetry("s-20turns");
    expect(telemetry.hardLimitRollback).toBe(0);
    expect(telemetry.safetyValveRetryCount).toBe(1);
    expect(telemetry.safetyValveRescuedCount).toBe(1);

    sidecar.dispose();
    const rawDb = new DatabaseSync(dbPath, { readOnly: true });
    const rows = rawDb
      .prepare(`
      SELECT canvas_version, content_markdown, char_count, hard_limit_chars, trigger_reason
      FROM working_canvas_snapshots
      WHERE session_id = ?
      ORDER BY canvas_version ASC
    `)
      .all("s-20turns") as unknown as readonly {
      readonly canvas_version: number;
      readonly content_markdown: string;
      readonly char_count: number;
      readonly hard_limit_chars: number;
      readonly trigger_reason: string;
    }[];
    rawDb.close();

    expect(rows.length).toBeGreaterThanOrEqual(15);
    const compactRows = rows.filter((r) => r.trigger_reason === "COMPACT");
    const breaches = rows.filter((r) => estimateCanvasTokens(r.content_markdown) > hardLimitTokens);
    expect(compactRows.length).toBeGreaterThan(0);
    expect(breaches).toHaveLength(0);
  });

  it("commits elastic-zone edits (targetTokens < tokens <= hardLimitTokens) without rollback and exposes objective [meter] + last_edit receipt on next turn", async () => {
    const seenMeters: string[] = [];
    // 目标 50 tokens，软线 80 tokens，安全阀 150 tokens
    const elasticDraft = "Elastic workspace detail sentence with timeline context. ".repeat(8); // ~114 tokens (50 < 114 <= 150)
    const elasticTokens = estimateCanvasTokens(elasticDraft.trimEnd());
    expect(elasticTokens).toBeGreaterThan(80);
    expect(elasticTokens).toBeLessThanOrEqual(150);

    const llm = new FakeLlmClient({
      onStructured: (req) => {
        const payload = JSON.parse(req.messages[0]!.content) as { meter: string };
        seenMeters.push(payload.meter);
        if (seenMeters.length === 1) {
          return emptyPlan({
            canvasEdits: [{ op: "rewrite", content: elasticDraft }],
          });
        }
        return emptyPlan();
      },
    });

    const sidecar = track(
      new MemorySidecar({
        llmClient: llm,
        canvasLimits: { targetTokens: 50, softLimitTokens: 80, hardLimitTokens: 150 },
      }),
    );

    // 预埋 2 条冷库节点以核验 cold_store 计数透出
    for (let i = 1; i <= 2; i += 1) {
      await sidecar.coldStore.archiveNode({
        sessionId: "s-elastic",
        content: `冷库节点 ${i}`,
        evidenceQuote: `冷库事实${i}`,
        ownUtterance: `记录一下冷库事实${i}供后续参考`,
        turnId: `seed:${i}`,
        createdSeq: i,
      });
    }

    const r1 = await sidecar.onTurnCommitted({
      sessionId: "s-elastic",
      userText: "Today we finished the elastic workspace design and benchmark planning.",
      actualBotSpokenText: "Got it.",
    });
    const mem1 = r1["memory"] as { canvasOutcome: string; canvasUpdated: boolean };
    expect(mem1.canvasOutcome).toBe("applied");
    expect(mem1.canvasUpdated).toBe(true);
    expect(sidecar.canvasManager.getCurrentSnapshot("s-elastic")?.estimatedTokens).toBe(
      elasticTokens,
    );

    // 下一轮应收到包含弹性水位百分比、cold_store: 2 nodes 与上轮 applied 回执的单行客观 [meter]
    await sidecar.onTurnCommitted({
      sessionId: "s-elastic",
      userText: "Just checking in on our next milestone for the project.",
      actualBotSpokenText: "Sure.",
    });

    expect(seenMeters).toHaveLength(2);
    expect(seenMeters[0]).toBe(
      "[meter] active_page: 0 / 50 target (valve: 150, fork_start_limit: 75) | archived_index: 0 tokens (0 chapters) | total_projection: 0 tokens | cold_store: 2 nodes | last_edit: none",
    );
    expect(seenMeters[1]).toBe(
      `[meter] active_page: ${elasticTokens} / 50 target (valve: 150, fork_start_limit: 75) | archived_index: 0 tokens (0 chapters) | total_projection: ${elasticTokens} tokens | cold_store: 2 nodes | last_edit: applied (0 -> ${elasticTokens} tokens)`,
    );
  });
});
