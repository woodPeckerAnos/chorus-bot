import { DatabaseSync } from "node:sqlite";

import { FakeLlmClient } from "@chorus-bot/llm";
import { afterEach, describe, expect, it } from "vitest";

import { estimateCanvasTokens, MemorySidecar } from "../../index.js";
import { cleanupCanvasTestResources, emptyPlan, temporaryDatabasePath, track } from "./helpers.js";

afterEach(cleanupCanvasTestResources);

describe("Working Canvas seal_and_fork paging channel (V2.1.3)", () => {
  it("Scenario 4: when fork handoff carryOverMarkdown also exceeds hardLimitTokens, SQLite transaction rolls back with zero dirty chapters and increments hardLimitRollback", async () => {
    const dbPath = temporaryDatabasePath();
    const warnings: string[] = [];

    const llm = new FakeLlmClient({
      onStructured: (req) => {
        if (req.schemaName === "chorus_canvas_compaction") {
          return {
            canvasEdits: [
              { op: "rewrite", content: "Still over limit during compaction. ".repeat(20) },
            ],
          };
        }
        if (req.schemaName === "chorus_canvas_fork") {
          return {
            canvasEdits: [
              {
                op: "seal_and_fork",
                chapterSummary: "Should never be committed because carryOverMarkdown is over limit",
                carryOverMarkdown: "Carry-over page itself blows past hardLimitTokens. ".repeat(20),
              },
            ],
          };
        }
        return emptyPlan({
          canvasEdits: [
            { op: "append", newText: "Initial over-limit append payload. ".repeat(20) },
          ],
        });
      },
    });

    const sidecar = track(
      new MemorySidecar({
        databasePath: dbPath,
        llmClient: llm,
        canvasLimits: { targetTokens: 40, softLimitTokens: 60, hardLimitTokens: 80 },
        onCanvasWarning: (msg) => warnings.push(msg),
      }),
    );

    // 先写入稳定快照 v1
    sidecar.canvasManager.applyEdits({
      sessionId: "s-fork-rollback",
      edits: [{ op: "append", newText: "- Stable v1 active page content." }],
      triggerReason: "init",
      triggerSeq: 1,
    });

    // 1) 直接调用 applyEdits 触发超限 seal_and_fork -> 验证事务原子回滚、不残留章节。
    const directOverLimitFork = sidecar.canvasManager.applyEdits({
      sessionId: "s-fork-rollback",
      edits: [
        {
          op: "seal_and_fork",
          chapterSummary: "Must roll back atomically",
          carryOverMarkdown: "Too large carry over content for direct test. ".repeat(20),
        },
      ],
      triggerReason: "FORK",
      triggerSeq: 2,
    });
    expect(directOverLimitFork.ok).toBe(false);
    if (!directOverLimitFork.ok) {
      expect(directOverLimitFork.reason).toBe("fork_carry_over_limit_exceeded");
    }
    expect(sidecar.canvasManager.listChapters("s-fork-rollback")).toHaveLength(0);
    expect(sidecar.canvasManager.getCurrentSnapshot("s-fork-rollback")?.canvasVersion).toBe(1);

    // 2) 通过 onTurnCommitted 全链路触发常规超限 -> 收缩超限 -> 翻页交接也超限 -> 完整回滚零脏写。
    const commit = await sidecar.onTurnCommitted({
      sessionId: "s-fork-rollback",
      userText: "Sending a giant update that fails every tier including fork handoff.",
      actualBotSpokenText: "",
    });
    const mem = commit["memory"] as {
      canvasOutcome: string;
      canvasUpdated: boolean;
      canvasForked: boolean;
      chapterCount: number;
    };
    expect(mem.canvasOutcome).toBe("hardLimitRollback");
    expect(mem.canvasUpdated).toBe(false);
    expect(mem.canvasForked).toBe(false);
    expect(mem.chapterCount).toBe(0);
    expect(warnings.length).toBeGreaterThan(0);

    const telemetry = sidecar.getCanvasTelemetry("s-fork-rollback");
    expect(telemetry.hardLimitRollback).toBe(1);
    expect(telemetry.chapterCount).toBe(0);
    expect(telemetry.voluntaryForkCount).toBe(0);
    expect(telemetry.safetyValveForkCount).toBe(0);

    // 直接查底层 SQLite 确认 working_canvas_chapters = 0 行且快照停留在 v1。
    sidecar.dispose();
    const rawDb = new DatabaseSync(dbPath, { readOnly: true });
    const chapterRows = rawDb
      .prepare("SELECT COUNT(*) AS cnt FROM working_canvas_chapters WHERE session_id = ?")
      .get("s-fork-rollback") as { cnt: number };
    const snapRows = rawDb
      .prepare("SELECT COUNT(*) AS cnt FROM working_canvas_snapshots WHERE session_id = ?")
      .get("s-fork-rollback") as { cnt: number };
    rawDb.close();
    expect(Number(chapterRows.cnt)).toBe(0);
    expect(Number(snapRows.cnt)).toBe(1);
  });

  it("Scenario 5: 30-turn high-density stress test triggers >= 2 healthy forks (voluntary + safety-valve), lands turn 30 on latest page, and has 0 hard-limit breaches", async () => {
    const dbPath = temporaryDatabasePath();
    const hardLimitTokens = 140;
    const softLimitTokens = 95;
    const targetTokens = 65;
    let turnNum = 0;

    // 模拟 30 轮持续高密度英文会话：
    // - 常规轮次不断向活跃页 append 丰富事件；
    // - 第 1 次逼近软线且处于阶段切换点时，模型主动发起 `seal_and_fork`（voluntaryForkCount >= 1）；
    // - 后续某些轮次故意不主动整理直至撞破安全阀且原地收缩也失败，由 `safetyValveFork` 自动兜底翻页（safetyValveForkCount >= 1）；
    // - 最终第 30 轮的新事实必须完整落盘在最新活跃页，且全历史快照硬上限越界数为 0。
    const llm = new FakeLlmClient({
      onStructured: (req) => {
        if (req.schemaName === "chorus_canvas_compaction") {
          // 模拟小模型原地收缩失败（仍超 hardLimitTokens），交由 safetyValveFork 接管。
          return {
            canvasEdits: [
              {
                op: "rewrite",
                content: "In-place compaction failed to shrink below limit. ".repeat(20),
              },
            ],
          };
        }
        if (req.schemaName === "chorus_canvas_fork") {
          const payload = JSON.parse(req.messages[0]!.content) as {
            nextChapterIndex: number;
            latestTurnText: string;
          };
          return {
            canvasEdits: [
              {
                op: "seal_and_fork",
                chapterSummary: `Chapter ${payload.nextChapterIndex}: High-density milestones up through session ${turnNum - 1}.`,
                carryOverMarkdown: `- Ongoing thread: Multi-month project tracking.\n- Latest (Session ${turnNum}): ${payload.latestTurnText.slice(0, 90)}`,
              },
            ],
          };
        }

        turnNum += 1;
        const payload = JSON.parse(req.messages[0]!.content) as {
          archivedChapterCount: number;
          currentCanvas: { activePageTokens: number; overSoftLimit: boolean };
        };

        // 第 1 次超软线且尚未翻页时，模拟模型主动举手翻页（voluntary seal_and_fork）。
        if (payload.archivedChapterCount === 0 && payload.currentCanvas.overSoftLimit) {
          return emptyPlan({
            canvasEdits: [
              {
                op: "seal_and_fork",
                chapterSummary: `Early phase (Sessions 1..${turnNum - 1}): Initial planning and team onboarding.`,
                carryOverMarkdown: `- Carry-over: Core project goals.\n- Session ${turnNum}: Entered phase 2 with milestone #${turnNum}.`,
              },
            ],
          });
        }

        // 其余轮次持续向活跃页增量追加，自然积累并多次触达安全阀 -> 触发 safetyValveFork。
        return emptyPlan({
          canvasEdits: [
            {
              op: "append",
              newText: `- Session ${turnNum} (2022-${String(Math.min(12, Math.ceil(turnNum / 3))).padStart(2, "0")}): Recorded detailed milestone #${turnNum} and participant follow-up notes.`,
            },
          ],
        });
      },
    });

    let clockMs = Date.parse("2022-01-05T12:00:00.000Z");
    const sidecar = track(
      new MemorySidecar({
        databasePath: dbPath,
        llmClient: llm,
        canvasLimits: { targetTokens, softLimitTokens, hardLimitTokens },
        now: () => new Date(clockMs),
      }),
    );

    for (let i = 1; i <= 30; i += 1) {
      clockMs += 9 * 24 * 60 * 60 * 1_000;
      await sidecar.onTurnCommitted({
        sessionId: "s-30-stress",
        userText: `Session ${i}: Discussed deliverable #${i} and scheduled follow-up review for milestone ${i}.`,
        actualBotSpokenText: "",
      });
    }

    const telemetry = sidecar.getCanvasTelemetry("s-30-stress");
    expect(telemetry.totalTurns).toBe(30);
    expect(telemetry.hardLimitRollback).toBe(0);
    expect(telemetry.schemaFallback).toBe(0);
    expect(telemetry.chapterCount).toBeGreaterThanOrEqual(2);
    expect(telemetry.voluntaryForkCount).toBeGreaterThanOrEqual(1);
    expect(telemetry.safetyValveForkCount).toBeGreaterThanOrEqual(1);
    expect(telemetry.voluntaryForkCount + telemetry.safetyValveForkCount).toBe(
      telemetry.chapterCount,
    );

    const finalSnap = sidecar.canvasManager.getCurrentSnapshot("s-30-stress")!;
    expect(finalSnap.archivedChapterCount).toBe(telemetry.chapterCount);
    expect(finalSnap.activePageTokens ?? 0).toBeLessThanOrEqual(hardLimitTokens);
    // 第 30 轮新事实完整写入最新活跃页，同时上方包含完整的已封存章节目录。
    expect(finalSnap.contentMarkdown).toContain("## Archived Chapters (Cold Store Index)");
    expect(finalSnap.contentMarkdown).toContain(
      `## Active Working Canvas (Page ${telemetry.chapterCount + 1})`,
    );
    expect(finalSnap.contentMarkdown).toContain("milestone #30");

    // 审计底层 SQLite 全历史快照与章节表：活跃页硬上限越界严格为 0，且冷库 memory_nodes 零污染。
    sidecar.dispose();
    const rawDb = new DatabaseSync(dbPath, { readOnly: true });
    const snapshotRows = rawDb
      .prepare(`
      SELECT canvas_version, content_markdown, trigger_reason
      FROM working_canvas_snapshots
      WHERE session_id = ?
      ORDER BY canvas_version ASC
    `)
      .all("s-30-stress") as unknown as readonly {
      readonly canvas_version: number;
      readonly content_markdown: string;
      readonly trigger_reason: string;
    }[];
    const chapterRows = rawDb
      .prepare(`
      SELECT chapter_index, summary, archived_markdown
      FROM working_canvas_chapters
      WHERE session_id = ?
      ORDER BY chapter_index ASC
    `)
      .all("s-30-stress") as unknown as readonly {
      readonly chapter_index: number;
      readonly summary: string;
      readonly archived_markdown: string;
    }[];
    const coldCount = rawDb
      .prepare("SELECT COUNT(*) AS cnt FROM memory_nodes WHERE session_id = ?")
      .get("s-30-stress") as { cnt: number };
    rawDb.close();

    const breaches = snapshotRows.filter(
      (r) => estimateCanvasTokens(r.content_markdown) > hardLimitTokens,
    );
    expect(breaches).toHaveLength(0);
    expect(snapshotRows.filter((r) => r.trigger_reason === "FORK").length).toBe(chapterRows.length);
    expect(chapterRows.map((c) => c.chapter_index)).toEqual(
      Array.from({ length: chapterRows.length }, (_, idx) => idx + 1),
    );
    expect(Number(coldCount.cnt)).toBe(0);
  });

  it("Scenario 6 (V2.1.3a): enforces forkCarryOverMaxTokens (1000) with 1x light-start retry carrying exact over_by draft, succeeding when trimmed and rolling back cleanly when still over", async () => {
    // 子用例 A：主动 seal_and_fork 的 carryOverMarkdown 超出默认 1000 tokens -> 1 次带超限草稿与精确超额量的轻装重试成功
    const heavyCarryOver =
      "Copied old biography and open thread entry for carry-over stress. ".repeat(75); // ~1238 tokens > 1000
    const heavyTokens = estimateCanvasTokens(heavyCarryOver.trimEnd());
    expect(heavyTokens).toBeGreaterThan(1000);
    expect(heavyTokens).toBeLessThan(2000);

    let slimRetrySystemPrompt = "";
    let slimRetryPayload: Record<string, unknown> | undefined;
    let slimRetryCount = 0;

    const rescueLlm = new FakeLlmClient({
      onStructured: (req) => {
        if (req.schemaName === "chorus_canvas_fork") {
          slimRetryCount += 1;
          slimRetrySystemPrompt = req.systemPrompt;
          slimRetryPayload = JSON.parse(req.messages[0]!.content) as Record<string, unknown>;
          return {
            canvasEdits: [
              {
                op: "seal_and_fork",
                chapterSummary: "Jan–Mar 2022: Early screenplay drafts and gaming tournaments.",
                carryOverMarkdown:
                  "- Active Page 2: Focusing on next writing festival and upcoming tournament.",
              },
            ],
          };
        }
        return emptyPlan({
          canvasEdits: [
            {
              op: "seal_and_fork",
              chapterSummary: "Jan–Mar 2022: Early screenplay drafts and gaming tournaments.",
              carryOverMarkdown: heavyCarryOver,
            },
          ],
        });
      },
    });

    const sidecarOk = track(new MemorySidecar({ llmClient: rescueLlm })); // 默认 hard=2000, forkCarryOverMax=1000
    expect(sidecarOk.canvasManager.limits.forkCarryOverMaxTokens).toBe(1000);
    sidecarOk.canvasManager.applyEdits({
      sessionId: "s-fork-start-ok",
      edits: [{ op: "append", newText: "- Page 1 content: Joanna & Nate early sessions." }],
      triggerReason: "seed",
      triggerSeq: 1,
    });

    const rescued = await sidecarOk.onTurnCommitted({
      sessionId: "s-fork-start-ok",
      userText: "Let's start a fresh chapter for the spring milestones.",
      actualBotSpokenText: "",
    });
    const rescuedMem = rescued["memory"] as {
      canvasOutcome: string;
      canvasForked: boolean;
      inPlaceShrinkRetryTriggered: number;
      inPlaceShrinkRetryRescued: number;
      safetyValveForkTriggered: number;
      safetyValveForkRescued: number;
    };
    expect(slimRetryCount).toBe(1);
    expect(slimRetrySystemPrompt).toContain(
      `carry_over: ${heavyTokens} tokens, new_page_start_limit: 1000 tokens, over_by: ${heavyTokens - 1000} tokens`,
    );
    expect(slimRetryPayload!["overLimitCarryOverMarkdown"]).toBe(heavyCarryOver.trimEnd());
    expect(slimRetryPayload!["proposedCarryOverTokens"]).toBe(heavyTokens);
    expect(slimRetryPayload!["newPageStartLimitTokens"]).toBe(1000);
    expect(slimRetryPayload!["overByTokens"]).toBe(heavyTokens - 1000);
    expect(rescuedMem.canvasOutcome).toBe("applied");
    expect(rescuedMem.canvasForked).toBe(true);
    expect(rescuedMem.inPlaceShrinkRetryTriggered).toBe(0);
    expect(rescuedMem.inPlaceShrinkRetryRescued).toBe(0);
    expect(rescuedMem.safetyValveForkTriggered).toBe(1);
    expect(rescuedMem.safetyValveForkRescued).toBe(1);
    expect(sidecarOk.canvasManager.listChapters("s-fork-start-ok")).toHaveLength(1);

    // 子用例 B：轻装重试后 carryOverMarkdown 依然 > 1000 -> 整个 SQLite 事务回滚、零幽灵章节、计入 hardLimitRollback
    const dbPath = temporaryDatabasePath();
    const failLlm = new FakeLlmClient({
      onStructured: (req) => {
        if (req.schemaName === "chorus_canvas_fork") {
          return {
            canvasEdits: [
              {
                op: "seal_and_fork",
                chapterSummary: "Still too heavy carry-over after retry",
                carryOverMarkdown: heavyCarryOver,
              },
            ],
          };
        }
        return emptyPlan({
          canvasEdits: [
            {
              op: "seal_and_fork",
              chapterSummary: "Initial too heavy carry-over",
              carryOverMarkdown: heavyCarryOver,
            },
          ],
        });
      },
    });
    const sidecarFail = track(new MemorySidecar({ databasePath: dbPath, llmClient: failLlm }));
    sidecarFail.canvasManager.applyEdits({
      sessionId: "s-fork-start-fail",
      edits: [{ op: "append", newText: "- Page 1 content that must stay untouched on rollback." }],
      triggerReason: "seed",
      triggerSeq: 1,
    });
    const rolled = await sidecarFail.onTurnCommitted({
      sessionId: "s-fork-start-fail",
      userText:
        "Today we reviewed the spring conference schedule and booked flights for next month.",
      actualBotSpokenText: "",
    });
    expect((rolled["memory"] as { canvasOutcome: string }).canvasOutcome).toBe("hardLimitRollback");
    const telFail = sidecarFail.getCanvasTelemetry("s-fork-start-fail");
    expect(telFail.hardLimitRollback).toBe(1);
    expect(telFail.chapterCount).toBe(0);
    expect(telFail.safetyValveForkTriggered).toBe(1);
    expect(telFail.safetyValveForkRescued).toBe(0);

    sidecarFail.dispose();
    const rawDb = new DatabaseSync(dbPath, { readOnly: true });
    const chapterCnt = rawDb
      .prepare("SELECT COUNT(*) AS cnt FROM working_canvas_chapters WHERE session_id = ?")
      .get("s-fork-start-fail") as { cnt: number };
    rawDb.close();
    expect(Number(chapterCnt.cnt)).toBe(0);
  });
});
