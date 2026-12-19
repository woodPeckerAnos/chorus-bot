import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { FakeLlmClient } from "@chorus-bot/llm";
import { afterEach, describe, expect, it } from "vitest";

import {
  AutonomousMemoryPlanSchema,
  DEFAULT_CHAPTER_SUMMARY_MAX_TOKENS,
  estimateCanvasTokens,
  MemorySidecar,
  type AutonomousMemoryPlan,
} from "../index.js";

const temporaryDirectories: string[] = [];
const sidecars: MemorySidecar[] = [];

function temporaryDatabasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "chorus-canvas-fork-test-"));
  temporaryDirectories.push(directory);
  return join(directory, "canvas-fork.sqlite");
}

function track(sidecar: MemorySidecar): MemorySidecar {
  sidecars.push(sidecar);
  return sidecar;
}

function emptyPlan(overrides: Partial<AutonomousMemoryPlan> = {}): AutonomousMemoryPlan {
  return AutonomousMemoryPlanSchema.parse(overrides);
}

afterEach(() => {
  for (const sidecar of sidecars.splice(0)) sidecar.dispose();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("Working Canvas seal_and_fork paging channel (V2.1.3)", () => {
  it("Scenario 1: voluntary seal_and_fork atomically archives old page to working_canvas_chapters (zero memory_nodes pollution), stitches read-only index, and preserves sha256 stability", async () => {
    const dbPath = temporaryDatabasePath();
    const longChapterSummary = `Jan–Apr 2022: ${"Caroline organized community workshops, adopted Milo, and completed pottery classes. ".repeat(12)}`;
    expect(estimateCanvasTokens(longChapterSummary)).toBeGreaterThan(DEFAULT_CHAPTER_SUMMARY_MAX_TOKENS);

    let turn = 0;
    const llm = new FakeLlmClient({
      onStructured: (req) => {
        turn += 1;
        const payload = JSON.parse(req.messages[0]!.content) as {
          meter: string;
          archivedChapterCount: number;
          archivedChapters?: Array<{ chapterIndex: number; summary: string }>;
          currentCanvas: { markdown: string; pageNumber: number };
        };

        if (turn === 1) {
          return emptyPlan({
            canvasEdits: [
              { op: "append", newText: "- 2022-01-10: Caroline joined the local pottery workshop.\n- 2022-03-05: Adopted rescue dog Milo." },
            ],
          });
        }
        if (turn === 2) {
          // 刻意以 `type` 代替 `op` 测试 json_object 字段名漂移兼容归一化，同时传入超 100 Token 的 chapterSummary 验证宽松护栏截断。
          return {
            canvasEdits: [
              {
                type: "seal_and_fork",
                chapterSummary: longChapterSummary,
                carryOverMarkdown: "- Ongoing: Caroline & Melanie stay in close touch; Milo is healthy.\n- 2022-05-02: Caroline started training for an autumn half-marathon.",
              },
            ],
            referencedNodeIdsToAdd: [],
            archiveNodes: [],
            annotateNodes: [],
          };
        }
        // 第 3 轮：验证下轮 [meter] 透出三口径读数与翻页释放量回执，且无净变更时 sha256 严格稳定。
        expect(payload.meter).toContain("archived_index:");
        expect(payload.meter).toContain("(1 chapters)");
        expect(payload.meter).toContain("total_projection:");
        expect(payload.meter).toContain("last_edit: forked Ch.1 (");
        expect(payload.archivedChapterCount).toBe(1);
        expect(payload.archivedChapters).toHaveLength(1);
        expect(payload.currentCanvas.pageNumber).toBe(2);
        // 传给模型的 currentCanvas.markdown 严格只含活跃页本体，绝不混入上方只读目录标题。
        expect(payload.currentCanvas.markdown).not.toContain("## Archived Chapters");
        expect(payload.currentCanvas.markdown).toContain("autumn half-marathon");
        return emptyPlan({
          canvasEdits: [
            { op: "replace", oldText: "autumn half-marathon", newText: "autumn half-marathon" },
          ],
        });
      },
    });

    let clockMs = Date.parse("2022-01-10T10:00:00.000Z");
    const sidecar = track(new MemorySidecar({
      databasePath: dbPath,
      llmClient: llm,
      now: () => new Date(clockMs),
    }));

    // 预埋 1 条原始冷库节点，后续断言 seal_and_fork 绝不往 memory_nodes 新增任何行。
    await sidecar.coldStore.archiveNode({
      sessionId: "s-voluntary-fork",
      content: "Caroline joined pottery workshop",
      evidenceQuote: "joined the local pottery workshop",
      ownUtterance: "I joined the local pottery workshop today.",
      turnId: "seed:1",
      createdSeq: 1,
    });

    await sidecar.onTurnCommitted({
      sessionId: "s-voluntary-fork",
      userText: "2022-01-10: Caroline joined the local pottery workshop and later adopted Milo.",
      actualBotSpokenText: "",
    });
    const beforeForkSnap = sidecar.canvasManager.getCurrentSnapshot("s-voluntary-fork")!;
    expect(beforeForkSnap.archivedChapterCount).toBe(0);
    expect(beforeForkSnap.contentMarkdown).not.toContain("## Archived Chapters");

    clockMs = Date.parse("2022-05-02T10:00:00.000Z");
    const forkCommit = await sidecar.onTurnCommitted({
      sessionId: "s-voluntary-fork",
      userText: "2022-05-02: Caroline started training for an autumn half-marathon.",
      actualBotSpokenText: "",
    });
    const forkMem = forkCommit["memory"] as {
      canvasOutcome: string;
      canvasForked: boolean;
      voluntaryForked: boolean;
      safetyValveForked: boolean;
      chapterCount: number;
    };
    expect(forkMem.canvasOutcome).toBe("applied");
    expect(forkMem.canvasForked).toBe(true);
    expect(forkMem.voluntaryForked).toBe(true);
    expect(forkMem.safetyValveForked).toBe(false);
    expect(forkMem.chapterCount).toBe(1);

    const afterForkSnap = sidecar.canvasManager.getCurrentSnapshot("s-voluntary-fork")!;
    expect(afterForkSnap.canvasVersion).toBe(2);
    expect(afterForkSnap.archivedChapterCount).toBe(1);
    expect(afterForkSnap.contentMarkdown).toContain("## Archived Chapters (Cold Store Index)\n- [Ch.1] ");
    expect(afterForkSnap.contentMarkdown).toContain("\n\n## Active Working Canvas (Page 2)\n");
    expect(afterForkSnap.contentMarkdown).toContain("autumn half-marathon");

    const chapters = sidecar.canvasManager.listChapters("s-voluntary-fork");
    expect(chapters).toHaveLength(1);
    expect(chapters[0]!.chapterIndex).toBe(1);
    expect(chapters[0]!.sourceSnapshotVersion).toBe(1);
    expect(chapters[0]!.archivedMarkdown).toContain("Adopted rescue dog Milo");
    // 验证 chapterSummary 100-token 物理护栏生效且单行无换行。
    expect(estimateCanvasTokens(chapters[0]!.summary)).toBeLessThanOrEqual(DEFAULT_CHAPTER_SUMMARY_MAX_TOKENS);
    expect(chapters[0]!.summary).not.toContain("\n");

    // 第 3 轮无净变更：完整复合投影的 sha256 严格稳定，不递增版本。
    clockMs = Date.parse("2022-05-03T10:00:00.000Z");
    await sidecar.onTurnCommitted({
      sessionId: "s-voluntary-fork",
      userText: "Just checking in on the autumn half-marathon training plan.",
      actualBotSpokenText: "",
    });
    const afterNoopSnap = sidecar.canvasManager.getCurrentSnapshot("s-voluntary-fork")!;
    expect(afterNoopSnap.canvasVersion).toBe(2);
    expect(afterNoopSnap.sha256Hash).toBe(afterForkSnap.sha256Hash);
    expect(afterNoopSnap.contentMarkdown).toBe(afterForkSnap.contentMarkdown);

    const telemetry = sidecar.getCanvasTelemetry("s-voluntary-fork");
    expect(telemetry.chapterCount).toBe(1);
    expect(telemetry.voluntaryForkCount).toBe(1);
    expect(telemetry.safetyValveForkCount).toBe(0);
    expect(telemetry.hardLimitRollback).toBe(0);

    // 直接核验底层 SQLite：memory_nodes 零污染（仍只有最初预埋的 1 条），working_canvas_snapshots 记为 'FORK'。
    sidecar.dispose();
    const rawDb = new DatabaseSync(dbPath, { readOnly: true });
    const nodeCount = rawDb.prepare("SELECT COUNT(*) AS cnt FROM memory_nodes WHERE session_id = ?")
      .get("s-voluntary-fork") as { cnt: number };
    const chapterCount = rawDb.prepare("SELECT COUNT(*) AS cnt FROM working_canvas_chapters WHERE session_id = ?")
      .get("s-voluntary-fork") as { cnt: number };
    const forkRow = rawDb.prepare(
      "SELECT trigger_reason, content_markdown FROM working_canvas_snapshots WHERE session_id = ? AND canvas_version = 2",
    ).get("s-voluntary-fork") as { trigger_reason: string; content_markdown: string };
    rawDb.close();

    expect(Number(nodeCount.cnt)).toBe(1);
    expect(Number(chapterCount.cnt)).toBe(1);
    expect(forkRow.trigger_reason).toBe("FORK");
    expect(forkRow.content_markdown).not.toContain("## Archived Chapters");
  });

  it("Scenario 2: subsequent replace and rewrite strictly target the active working canvas and never mutate archived chapters", () => {
    const sidecar = track(new MemorySidecar());
    const sessionId = "s-target-isolation";

    const v1 = sidecar.canvasManager.applyEdits({
      sessionId,
      edits: [{ op: "append", newText: "- Ch1 Fact: Built a wooden desk in Feb 2022." }],
      triggerReason: "init",
      triggerSeq: 1,
    });
    expect(v1.ok).toBe(true);

    const v2 = sidecar.canvasManager.applyEdits({
      sessionId,
      edits: [{
        op: "seal_and_fork",
        chapterSummary: "Feb 2022: Built a wooden desk.",
        carryOverMarkdown: "- Active Page 2: Planning a summer road trip to Oregon.",
      }],
      triggerReason: "fork",
      triggerSeq: 2,
    });
    expect(v2.ok && v2.forked).toBe(true);

    // 尝试用 replace 靶向只读章节目录里的内容 -> 必须返回 old_text_not_found，绝不篡改已封存章节。
    const badReplace = sidecar.canvasManager.applyEdits({
      sessionId,
      edits: [{ op: "replace", oldText: "[Ch.1] Feb 2022: Built a wooden desk.", newText: "HACKED" }],
      triggerReason: "attempt_tamper",
      triggerSeq: 3,
    });
    expect(badReplace.ok).toBe(false);
    if (!badReplace.ok) {
      expect(badReplace.reason).toBe("old_text_not_found");
    }

    // 正常 replace 命中当前活跃页本体 -> 仅修改 Page 2，上方 Archived Chapters 原封不动。
    const v3 = sidecar.canvasManager.applyEdits({
      sessionId,
      edits: [{ op: "replace", oldText: "Oregon", newText: "Oregon and Washington" }],
      triggerReason: "turn_committed",
      triggerSeq: 4,
    });
    expect(v3.ok && v3.changed && !v3.forked).toBe(true);
    if (v3.ok) {
      expect(v3.snapshot.contentMarkdown).toContain("- [Ch.1] Feb 2022: Built a wooden desk.");
      expect(v3.snapshot.contentMarkdown).toContain("## Active Working Canvas (Page 2)\n- Active Page 2: Planning a summer road trip to Oregon and Washington.");
    }

    // 整页 rewrite 也仅重写当前活跃页本体，已封存章节目录完整无损。
    const v4 = sidecar.canvasManager.applyEdits({
      sessionId,
      edits: [{ op: "rewrite", content: "- Rewritten Page 2: Completed the Pacific Northwest road trip." }],
      triggerReason: "COMPACT",
      triggerSeq: 5,
    });
    expect(v4.ok && v4.changed && !v4.forked).toBe(true);
    if (v4.ok) {
      expect(v4.snapshot.contentMarkdown).toContain("## Archived Chapters (Cold Store Index)\n- [Ch.1] Feb 2022: Built a wooden desk.");
      expect(v4.snapshot.contentMarkdown).toContain("## Active Working Canvas (Page 2)\n- Rewritten Page 2: Completed the Pacific Northwest road trip.");
    }

    const chapters = sidecar.canvasManager.listChapters(sessionId);
    expect(chapters).toHaveLength(1);
    expect(chapters[0]!.summary).toBe("Feb 2022: Built a wooden desk.");
    expect(chapters[0]!.archivedMarkdown).toBe("- Ch1 Fact: Built a wooden desk in Feb 2022.");
  });

  it("Scenario 3: safety-valve fork takeover rescues over-limit edit after 1 failed in-place shrink retry with safetyValveForkCount=1 and hardLimitRollback=0", async () => {
    const callOrder: string[] = [];
    let forkPayload: Record<string, unknown> | undefined;

    const llm = new FakeLlmClient({
      onStructured: (req) => {
        callOrder.push(req.schemaName);
        if (req.schemaName === "chorus_canvas_compaction") {
          // 1 次原地收缩重试仍然超限（> 100 tokens）
          return {
            canvasEdits: [{ op: "rewrite", content: "Still way too long after in-place shrink attempt. ".repeat(15) }],
          };
        }
        if (req.schemaName === "chorus_canvas_fork") {
          forkPayload = JSON.parse(req.messages[0]!.content) as Record<string, unknown>;
          return {
            canvasEdits: [{
              op: "seal_and_fork",
              chapterSummary: "Page 1: Early project setup and milestone planning.",
              carryOverMarkdown: "- Core context: Team building Chorus Bot.\n- Latest update: Shipped the safety-valve fork feature.",
            }],
          };
        }
        // 常规编辑故意撞破 hardLimitTokens (100)
        return emptyPlan({
          canvasEdits: [{ op: "append", newText: "Massive new session update exceeding safety valve. ".repeat(15) }],
        });
      },
    });

    const sidecar = track(new MemorySidecar({
      llmClient: llm,
      canvasLimits: { targetTokens: 50, softLimitTokens: 75, hardLimitTokens: 100 },
      // 默认 maxInPlaceShrinkRetries = 1
    }));

    // 先写入非空 Page 1 活跃页
    sidecar.canvasManager.applyEdits({
      sessionId: "s-sv-fork",
      edits: [{ op: "append", newText: "- Page 1 seed: Team kicked off project architecture and early prototypes." }],
      triggerReason: "seed",
      triggerSeq: 1,
    });

    const commit = await sidecar.onTurnCommitted({
      sessionId: "s-sv-fork",
      userText: "Today we shipped the safety-valve fork feature after a huge design review.",
      actualBotSpokenText: "Awesome!",
    });

    // 严格验证调用链路：1 次常规 planner -> 1 次原地收缩重试 -> 1 次安全阀翻页接管
    expect(callOrder).toEqual([
      "chorus_autonomous_memory_plan",
      "chorus_canvas_compaction",
      "chorus_canvas_fork",
    ]);
    expect(forkPayload).toBeDefined();
    expect(forkPayload!["nextChapterIndex"]).toBe(1);
    expect(forkPayload!["pageToSealMarkdown"]).toContain("Page 1 seed");
    expect(forkPayload!["latestTurnText"]).toContain("safety-valve fork feature");

    const mem = commit["memory"] as {
      canvasOutcome: string;
      canvasUpdated: boolean;
      canvasForked: boolean;
      voluntaryForked: boolean;
      safetyValveForked: boolean;
      chapterCount: number;
      safetyValveRetries: number;
      safetyValveRescued: boolean;
    };
    expect(mem.canvasOutcome).toBe("applied");
    expect(mem.canvasUpdated).toBe(true);
    expect(mem.canvasForked).toBe(true);
    expect(mem.voluntaryForked).toBe(false);
    expect(mem.safetyValveForked).toBe(true);
    expect(mem.chapterCount).toBe(1);
    expect(mem.safetyValveRetries).toBe(1);
    expect(mem.safetyValveRescued).toBe(false);

    const telemetry = sidecar.getCanvasTelemetry("s-sv-fork");
    expect(telemetry.chapterCount).toBe(1);
    expect(telemetry.voluntaryForkCount).toBe(0);
    expect(telemetry.safetyValveForkCount).toBe(1);
    expect(telemetry.hardLimitRollback).toBe(0);
    expect(telemetry.inPlaceShrinkRetryTriggered).toBe(1);
    expect(telemetry.inPlaceShrinkRetryRescued).toBe(0);
    expect(telemetry.safetyValveForkTriggered).toBe(1);
    expect(telemetry.safetyValveForkRescued).toBe(1);
    expect(telemetry.safetyValveRetryCount).toBe(1);
    expect(telemetry.safetyValveRescuedCount).toBe(0);

    const snap = sidecar.canvasManager.getCurrentSnapshot("s-sv-fork")!;
    expect(snap.contentMarkdown).toContain("## Archived Chapters (Cold Store Index)\n- [Ch.1] Page 1: Early project setup and milestone planning.");
    expect(snap.contentMarkdown).toContain("Shipped the safety-valve fork feature.");
  });

  it("Scenario 4: when fork handoff carryOverMarkdown also exceeds hardLimitTokens, SQLite transaction rolls back with zero dirty chapters and increments hardLimitRollback", async () => {
    const dbPath = temporaryDatabasePath();
    const warnings: string[] = [];

    const llm = new FakeLlmClient({
      onStructured: (req) => {
        if (req.schemaName === "chorus_canvas_compaction") {
          return {
            canvasEdits: [{ op: "rewrite", content: "Still over limit during compaction. ".repeat(20) }],
          };
        }
        if (req.schemaName === "chorus_canvas_fork") {
          return {
            canvasEdits: [{
              op: "seal_and_fork",
              chapterSummary: "Should never be committed because carryOverMarkdown is over limit",
              carryOverMarkdown: "Carry-over page itself blows past hardLimitTokens. ".repeat(20),
            }],
          };
        }
        return emptyPlan({
          canvasEdits: [{ op: "append", newText: "Initial over-limit append payload. ".repeat(20) }],
        });
      },
    });

    const sidecar = track(new MemorySidecar({
      databasePath: dbPath,
      llmClient: llm,
      canvasLimits: { targetTokens: 40, softLimitTokens: 60, hardLimitTokens: 80 },
      onCanvasWarning: (msg) => warnings.push(msg),
    }));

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
      edits: [{
        op: "seal_and_fork",
        chapterSummary: "Must roll back atomically",
        carryOverMarkdown: "Too large carry over content for direct test. ".repeat(20),
      }],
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
    const chapterRows = rawDb.prepare(
      "SELECT COUNT(*) AS cnt FROM working_canvas_chapters WHERE session_id = ?",
    ).get("s-fork-rollback") as { cnt: number };
    const snapRows = rawDb.prepare(
      "SELECT COUNT(*) AS cnt FROM working_canvas_snapshots WHERE session_id = ?",
    ).get("s-fork-rollback") as { cnt: number };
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
            canvasEdits: [{ op: "rewrite", content: "In-place compaction failed to shrink below limit. ".repeat(20) }],
          };
        }
        if (req.schemaName === "chorus_canvas_fork") {
          const payload = JSON.parse(req.messages[0]!.content) as {
            nextChapterIndex: number;
            latestTurnText: string;
          };
          return {
            canvasEdits: [{
              op: "seal_and_fork",
              chapterSummary: `Chapter ${payload.nextChapterIndex}: High-density milestones up through session ${turnNum - 1}.`,
              carryOverMarkdown: `- Ongoing thread: Multi-month project tracking.\n- Latest (Session ${turnNum}): ${payload.latestTurnText.slice(0, 90)}`,
            }],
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
            canvasEdits: [{
              op: "seal_and_fork",
              chapterSummary: `Early phase (Sessions 1..${turnNum - 1}): Initial planning and team onboarding.`,
              carryOverMarkdown: `- Carry-over: Core project goals.\n- Session ${turnNum}: Entered phase 2 with milestone #${turnNum}.`,
            }],
          });
        }

        // 其余轮次持续向活跃页增量追加，自然积累并多次触达安全阀 -> 触发 safetyValveFork。
        return emptyPlan({
          canvasEdits: [{
            op: "append",
            newText: `- Session ${turnNum} (2022-${String(Math.min(12, Math.ceil(turnNum / 3))).padStart(2, "0")}): Recorded detailed milestone #${turnNum} and participant follow-up notes.`,
          }],
        });
      },
    });

    let clockMs = Date.parse("2022-01-05T12:00:00.000Z");
    const sidecar = track(new MemorySidecar({
      databasePath: dbPath,
      llmClient: llm,
      canvasLimits: { targetTokens, softLimitTokens, hardLimitTokens },
      now: () => new Date(clockMs),
    }));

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
    expect(telemetry.voluntaryForkCount + telemetry.safetyValveForkCount).toBe(telemetry.chapterCount);

    const finalSnap = sidecar.canvasManager.getCurrentSnapshot("s-30-stress")!;
    expect(finalSnap.archivedChapterCount).toBe(telemetry.chapterCount);
    expect(finalSnap.activePageTokens ?? 0).toBeLessThanOrEqual(hardLimitTokens);
    // 第 30 轮新事实完整写入最新活跃页，同时上方包含完整的已封存章节目录。
    expect(finalSnap.contentMarkdown).toContain("## Archived Chapters (Cold Store Index)");
    expect(finalSnap.contentMarkdown).toContain(`## Active Working Canvas (Page ${telemetry.chapterCount + 1})`);
    expect(finalSnap.contentMarkdown).toContain("milestone #30");

    // 审计底层 SQLite 全历史快照与章节表：活跃页硬上限越界严格为 0，且冷库 memory_nodes 零污染。
    sidecar.dispose();
    const rawDb = new DatabaseSync(dbPath, { readOnly: true });
    const snapshotRows = rawDb.prepare(`
      SELECT canvas_version, content_markdown, trigger_reason
      FROM working_canvas_snapshots
      WHERE session_id = ?
      ORDER BY canvas_version ASC
    `).all("s-30-stress") as unknown as readonly {
      readonly canvas_version: number;
      readonly content_markdown: string;
      readonly trigger_reason: string;
    }[];
    const chapterRows = rawDb.prepare(`
      SELECT chapter_index, summary, archived_markdown
      FROM working_canvas_chapters
      WHERE session_id = ?
      ORDER BY chapter_index ASC
    `).all("s-30-stress") as unknown as readonly {
      readonly chapter_index: number;
      readonly summary: string;
      readonly archived_markdown: string;
    }[];
    const coldCount = rawDb.prepare(
      "SELECT COUNT(*) AS cnt FROM memory_nodes WHERE session_id = ?",
    ).get("s-30-stress") as { cnt: number };
    rawDb.close();

    const breaches = snapshotRows.filter((r) => estimateCanvasTokens(r.content_markdown) > hardLimitTokens);
    expect(breaches).toHaveLength(0);
    expect(snapshotRows.filter((r) => r.trigger_reason === "FORK").length).toBe(chapterRows.length);
    expect(chapterRows.map((c) => c.chapter_index)).toEqual(
      Array.from({ length: chapterRows.length }, (_, idx) => idx + 1),
    );
    expect(Number(coldCount.cnt)).toBe(0);
  });

  it("Scenario 6 (V2.1.3a): enforces forkCarryOverMaxTokens (1000) with 1x light-start retry carrying exact over_by draft, succeeding when trimmed and rolling back cleanly when still over", async () => {
    // 子用例 A：主动 seal_and_fork 的 carryOverMarkdown 超出默认 1000 tokens -> 1 次带超限草稿与精确超额量的轻装重试成功
    const heavyCarryOver = "Copied old biography and open thread entry for carry-over stress. ".repeat(75); // ~1238 tokens > 1000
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
            canvasEdits: [{
              op: "seal_and_fork",
              chapterSummary: "Jan–Mar 2022: Early screenplay drafts and gaming tournaments.",
              carryOverMarkdown: "- Active Page 2: Focusing on next writing festival and upcoming tournament.",
            }],
          };
        }
        return emptyPlan({
          canvasEdits: [{
            op: "seal_and_fork",
            chapterSummary: "Jan–Mar 2022: Early screenplay drafts and gaming tournaments.",
            carryOverMarkdown: heavyCarryOver,
          }],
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
    expect(slimRetrySystemPrompt).toContain(`carry_over: ${heavyTokens} tokens, new_page_start_limit: 1000 tokens, over_by: ${heavyTokens - 1000} tokens`);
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
            canvasEdits: [{
              op: "seal_and_fork",
              chapterSummary: "Still too heavy carry-over after retry",
              carryOverMarkdown: heavyCarryOver,
            }],
          };
        }
        return emptyPlan({
          canvasEdits: [{
            op: "seal_and_fork",
            chapterSummary: "Initial too heavy carry-over",
            carryOverMarkdown: heavyCarryOver,
          }],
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
      userText: "Today we reviewed the spring conference schedule and booked flights for next month.",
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
    const chapterCnt = rawDb.prepare("SELECT COUNT(*) AS cnt FROM working_canvas_chapters WHERE session_id = ?")
      .get("s-fork-start-fail") as { cnt: number };
    rawDb.close();
    expect(Number(chapterCnt.cnt)).toBe(0);
  });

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
            canvasEdits: [{
              op: "seal_and_fork",
              chapterSummary: "Ch.8 incremental summary for latest phase.",
              carryOverMarkdown: "- Fresh Page 9 concise start.",
            }],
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
    expect(seenPayloads[0]!.archivedChapters?.map((c) => c.chapterIndex)).toEqual([2, 3, 4, 5, 6, 7]);
    expect(seenPayloads[0]!.meter).toContain(`active_page: ${activeBefore.activeTokens} / 900 target (valve: 2000, fork_start_limit: 1000)`);
    expect(seenPayloads[0]!.meter).toContain(`archived_index: ${activeBefore.archivedIndexTokens} tokens (7 chapters)`);
    expect(seenPayloads[0]!.meter).toContain(`total_projection: ${activeBefore.totalProjectionTokens} tokens`);

    // 第 2 次调用：总章节 8，archivedChapters 窗口推进为 Ch.3..Ch.8，last_edit 精确展示 forked Ch.8 (old -> new tokens, freed delta tokens)
    const activeAfter = sidecar.canvasManager.getActivePageState(sessionId)!;
    const expectedFreed = activeBefore.activeTokens - activeAfter.activeTokens;
    expect(seenPayloads[1]!.archivedChapterCount).toBe(8);
    expect(seenPayloads[1]!.archivedChapters?.map((c) => c.chapterIndex)).toEqual([3, 4, 5, 6, 7, 8]);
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
              canvasEdits: [{ op: "rewrite", content: "- Turn 1 rescued cleanly by in-place shrink." }],
            };
          }
          return {
            canvasEdits: [{ op: "rewrite", content: "In-place compaction still over limit. ".repeat(25) }],
          };
        }
        if (req.schemaName === "chorus_canvas_fork") {
          // Turn 2: 安全阀翻页接管救回成功（<= forkCarryOverMaxTokens = 60）
          if (turn === 2) {
            return {
              canvasEdits: [{
                op: "seal_and_fork",
                chapterSummary: "Ch.1: Turn 1 content sealed by safety-valve takeover.",
                carryOverMarkdown: "- Page 2 light start after Turn 2.",
              }],
            };
          }
          // Turn 3: 安全阀翻页接管与轻装重试均超限 -> 回滚
          return {
            canvasEdits: [{
              op: "seal_and_fork",
              chapterSummary: "Ch.2 will roll back.",
              carryOverMarkdown: "Way too heavy carry-over that fails fork limit. ".repeat(20),
            }],
          };
        }

        turn += 1;
        // 3 轮初始编辑全部超 hardLimitTokens (120)
        return emptyPlan({
          canvasEdits: [{ op: "append", newText: `Turn ${turn} massive over-limit draft. `.repeat(25) }],
        });
      },
    });

    const sidecar = track(new MemorySidecar({
      llmClient: llm,
      canvasLimits: { targetTokens: 50, softLimitTokens: 80, hardLimitTokens: 120, forkCarryOverMaxTokens: 60 },
      maxInPlaceShrinkRetries: 1,
    }));
    const sessionId = "s-split-telemetry";

    sidecar.canvasManager.applyEdits({
      sessionId,
      edits: [{ op: "append", newText: "- Seed active page content." }],
      triggerReason: "seed",
      triggerSeq: 1,
    });

    // Path 1: 原地收缩救回 -> inPlaceTriggered=1, inPlaceRescued=1, forkTriggered=0, forkRescued=0
    const r1 = await sidecar.onTurnCommitted({ sessionId, userText: "Turn 1 heavy content for shrink rescue.", actualBotSpokenText: "" });
    expect((r1["memory"] as { canvasOutcome: string }).canvasOutcome).toBe("applied");

    // Path 2: 原地收缩失败转安全阀翻页救回 -> inPlaceTriggered+=1, inPlaceRescued+=0, forkTriggered+=1, forkRescued+=1
    const r2 = await sidecar.onTurnCommitted({ sessionId, userText: "Turn 2 heavy content for fork takeover rescue.", actualBotSpokenText: "" });
    expect((r2["memory"] as { canvasOutcome: string }).canvasOutcome).toBe("applied");

    // Path 3: 原地收缩失败转翻页也失败回滚 -> inPlaceTriggered+=1, inPlaceRescued+=0, forkTriggered+=1, forkRescued+=0, rollback+=1
    const r3 = await sidecar.onTurnCommitted({ sessionId, userText: "Turn 3 heavy content that fails every rescue tier.", actualBotSpokenText: "" });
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
    expect(telemetry.inPlaceShrinkRetryRescued).toBeLessThanOrEqual(telemetry.inPlaceShrinkRetryTriggered);
    expect(telemetry.safetyValveForkRescued).toBeLessThanOrEqual(telemetry.safetyValveForkTriggered);
  });
});
