import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { FakeLlmClient } from "@chorus-bot/llm";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AutonomousMemoryPlanSchema,
  estimateCanvasTokens,
  MemoryRecallExecutor,
  MemoryRecallProjector,
  MemorySidecar,
  type AutonomousMemoryPlan,
} from "../index.js";

const temporaryDirectories: string[] = [];
const sidecars: MemorySidecar[] = [];

function temporaryDatabasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "chorus-memory-v2-test-"));
  temporaryDirectories.push(directory);
  return join(directory, "memory-v2.sqlite");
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

describe("Priority layer isolation", () => {
  it("stores explicit USER_EXPLICIT/SYSTEM rules and cannot be mutated by AutonomousMemoryPlan", async () => {
    const llm = new FakeLlmClient({
      structured: [
        emptyPlan({
          canvasEdits: [{ op: "append", newText: "## 当前关注\n- 正在准备成都旅行" }],
          archiveNodes: [{
            content: "用户正在准备成都旅行",
            evidenceQuote: "准备成都旅行",
          }],
        }),
      ],
    });
    const sidecar = track(new MemorySidecar({ llmClient: llm }));
    const rule = sidecar.priorityRules.addRule({
      sessionId: "s-prio",
      ruleText: "绝对不能推荐任何含花生的菜品",
      source: "USER_EXPLICIT",
    });

    await sidecar.onTurnCommitted({
      sessionId: "s-prio",
      userText: "我下周准备成都旅行，想看美食攻略",
      actualBotSpokenText: "好的，我帮你记下成都旅行计划",
    });

    // AutonomousMemoryPlanSchema 不含任何 Priority 写字段；规则表保持完好无损。
    const projection = sidecar.getSessionProjection("s-prio");
    expect(projection.priorityDirectives).toHaveLength(1);
    expect(projection.priorityDirectives[0]?.ruleId).toBe(rule.ruleId);
    expect(projection.priorityDirectives[0]?.ruleText).toBe("绝对不能推荐任何含花生的菜品");
    expect(projection.workingCanvas?.contentMarkdown).toContain("成都旅行");
  });
});

describe("Substrate cold store: hybrid RRF, isolation, fallback, anti-echo, annotations", () => {
  it("performs online hybrid RRF recall, isolates mismatched model/dim, and falls back to literal when offline", async () => {
    const onlineLlm = new FakeLlmClient({
      embedModel: "embed-model-A",
      onEmbed: (req) => {
        const text = typeof req.input === "string" ? req.input : (req.input[0] ?? "");
        if (text.includes("宠物") || text.includes("橘猫")) return [[1, 0, 0]];
        if (text.includes("登山") || text.includes("徒步")) return [[0, 1, 0]];
        return [[0, 0, 1]];
      },
    });
    const sidecar = track(new MemorySidecar({ llmClient: onlineLlm }));

    const cat = await sidecar.coldStore.archiveNode({
      sessionId: "s-hybrid",
      content: "家里养了一只叫土豆的橘猫",
      evidenceQuote: "养了一只叫土豆的橘猫",
      ownUtterance: "我家里养了一只叫土豆的橘猫",
      turnId: "t1",
      createdSeq: 1,
    });
    const hike = await sidecar.coldStore.archiveNode({
      sessionId: "s-hybrid",
      content: "周末计划去四姑娘山徒步",
      evidenceQuote: "四姑娘山徒步",
      ownUtterance: "我周末计划去四姑娘山徒步",
      turnId: "t2",
      createdSeq: 2,
    });
    expect(cat.accepted && hike.accepted).toBe(true);

    // 语义查询“家里的小宠物”与“橘猫”无字面重合，全靠在线 Embedding 召回。
    const semanticRecall = await sidecar.coldStore.recall({
      sessionId: "s-hybrid",
      query: "家里的小宠物",
      topK: 2,
    });
    expect(semanticRecall.mode).toBe("hybrid_online");
    expect(semanticRecall.nodes[0]?.content).toContain("橘猫");

    // 换用不同模型名（embed-model-B）或不同维度时，不得将旧向量混比；仅走字面分。
    const dbPath = temporaryDatabasePath();
    const first = track(new MemorySidecar({ databasePath: dbPath, llmClient: onlineLlm }));
    await first.coldStore.archiveNode({
      sessionId: "s-iso",
      content: "家里养了一只橘猫",
      evidenceQuote: "橘猫",
      ownUtterance: "家里养了一只橘猫",
      turnId: "t1",
      createdSeq: 1,
    });
    first.dispose();

    const otherModelLlm = new FakeLlmClient({
      embedModel: "embed-model-B",
      onEmbed: () => [[1, 0, 0]],
    });
    const second = track(new MemorySidecar({ databasePath: dbPath, llmClient: otherModelLlm }));
    const isolated = await second.coldStore.recall({
      sessionId: "s-iso",
      query: "毛茸茸的小宠物",
    });
    // 模型不匹配，语义分被隔离；且无字面重合 -> 0 命中。
    expect(isolated.mode).toBe("hybrid_online");
    expect(isolated.nodes).toHaveLength(0);

    // 断网 / Embedding 抛错时自动平滑降级 literal_fallback，绝不抛未捕获异常。
    const failingLlm = new FakeLlmClient({
      onEmbed: () => {
        throw new Error("network unreachable");
      },
    });
    const onErr = vi.fn();
    const offline = track(new MemorySidecar({
      databasePath: dbPath,
      llmClient: failingLlm,
      onExtractionError: onErr,
    }));
    const fallback = await offline.coldStore.recall({
      sessionId: "s-iso",
      query: "橘猫",
    });
    expect(fallback.mode).toBe("literal_fallback");
    expect(fallback.nodes).toHaveLength(1);
    expect(fallback.nodes[0]?.content).toContain("橘猫");
    expect(onErr).toHaveBeenCalled();
  });

  it("anti-echo chamber: 10 consecutive recall() calls never mutate evidence_turn_ids_json", async () => {
    const dbPath = temporaryDatabasePath();
    const sidecar = track(new MemorySidecar({ databasePath: dbPath }));
    const archived = await sidecar.coldStore.archiveNode({
      sessionId: "s-echo",
      content: "用户对芒果过敏",
      evidenceQuote: "对芒果过敏",
      ownUtterance: "我对芒果过敏，甜品别放芒果",
      turnId: "turn-1",
      createdSeq: 1,
    });
    expect(archived.accepted).toBe(true);
    if (!archived.accepted) return;

    for (let i = 0; i < 10; i += 1) {
      const res = await sidecar.coldStore.recall({
        sessionId: "s-echo",
        query: "芒果过敏",
      });
      expect(res.nodes[0]?.evidenceCount).toBe(1);
    }

    sidecar.dispose();
    const rawDb = new DatabaseSync(dbPath, { readOnly: true });
    const row = rawDb.prepare("SELECT evidence_turn_ids_json FROM memory_nodes WHERE node_id = ?")
      .get(archived.nodeId) as { evidence_turn_ids_json: string };
    rawDb.close();
    expect(JSON.parse(row.evidence_turn_ids_json)).toEqual(["turn-1"]);
  });

  it("preserves immutable node content and returns ordered free annotations on recall", async () => {
    const sidecar = track(new MemorySidecar());
    const archived = await sidecar.coldStore.archiveNode({
      sessionId: "s-ann",
      content: "用户平时不吃辣",
      evidenceQuote: "不太吃辣",
      ownUtterance: "我平时不太吃辣，微辣都够呛",
      turnId: "turn-1",
      createdSeq: 1,
      eventTime: "2026-12-01",
    });
    expect(archived.accepted).toBe(true);
    if (!archived.accepted) return;

    sidecar.coldStore.addAnnotation({
      sessionId: "s-ann",
      targetNodeId: archived.nodeId,
      note: "2026-12-05 澄清：川菜微辣可以接受，只是不吃特辣",
      sourceTurnId: "turn-5",
      createdSeq: 5,
    });
    sidecar.coldStore.addAnnotation({
      sessionId: "s-ann",
      targetNodeId: archived.nodeId,
      note: "2026-12-10 更新：最近开始尝试吃一点小米辣",
      sourceTurnId: "turn-10",
      createdSeq: 10,
    });

    const recalled = await sidecar.coldStore.recall({
      sessionId: "s-ann",
      query: "吃辣",
    });
    expect(recalled.nodes).toHaveLength(1);
    expect(recalled.nodes[0]?.content).toBe("用户平时不吃辣");
    expect(recalled.nodes[0]?.annotations.map((a) => a.createdSeq)).toEqual([5, 10]);
    expect(recalled.nodes[0]?.annotations[0]?.note).toContain("微辣可以接受");

    // 验证 MemoryRecallExecutor + MemoryRecallProjector 正确格式化 Top 3 及演进备注。
    const executor = new MemoryRecallExecutor({
      coldStore: sidecar.coldStore,
      resolveSessionId: () => "s-ann",
    });
    const update = await executor.runLocalHandler({
      actionId: "act-1",
      toolName: "recall_memories",
      args: { query: "吃辣" },
      signal: new AbortController().signal,
    });
    const projector = new MemoryRecallProjector();
    const projected = projector.projectToFacts(update);
    expect(projected.facts[0]).toContain("时间=2026-12-01");
    expect(projected.facts[0]).toContain("证据=1次");
    expect(projected.facts[0]).toContain("演进备注");
    expect(projected.facts[0]).toContain("微辣可以接受");
  });
});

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
          canvasEdits: [{
            op: "seal_and_fork",
            chapterSummary: "饮食过敏记录",
            carryOverMarkdown: "翻页交接也超限".repeat(25),
          }],
        },
        // 触发 1 次翻页轻装精简重试，依然超限 -> 整体回滚零脏写
        {
          canvasEdits: [{
            op: "seal_and_fork",
            chapterSummary: "饮食过敏记录",
            carryOverMarkdown: "轻装重试依然超限".repeat(25),
          }],
        },
      ],
    });
    const sidecar = track(new MemorySidecar({
      llmClient: llm,
      canvasLimits: { targetChars: 30, softLimitChars: 45, hardLimitChars: 60 },
      onCanvasWarning: (msg) => warnings.push(msg),
    }));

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
              { op: "append", newText: `- Turn 10 overflow payload ${"x".repeat(hardLimitTokens * 5)}` },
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
    const sidecar = track(new MemorySidecar({
      databasePath: dbPath,
      llmClient: llm,
      canvasLimits: { targetTokens, softLimitTokens, hardLimitTokens },
      now: () => new Date(clockMs),
    }));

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
    const rows = rawDb.prepare(`
      SELECT canvas_version, content_markdown, char_count, hard_limit_chars, trigger_reason
      FROM working_canvas_snapshots
      WHERE session_id = ?
      ORDER BY canvas_version ASC
    `).all("s-20turns") as unknown as readonly {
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

    const sidecar = track(new MemorySidecar({
      llmClient: llm,
      canvasLimits: { targetTokens: 50, softLimitTokens: 80, hardLimitTokens: 150 },
    }));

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
    expect(sidecar.canvasManager.getCurrentSnapshot("s-elastic")?.estimatedTokens).toBe(elasticTokens);

    // 下一轮应收到包含弹性水位百分比、cold_store: 2 nodes 与上轮 applied 回执的单行客观 [meter]
    await sidecar.onTurnCommitted({
      sessionId: "s-elastic",
      userText: "Just checking in on our next milestone for the project.",
      actualBotSpokenText: "Sure.",
    });

    expect(seenMeters).toHaveLength(2);
    expect(seenMeters[0]).toBe("[meter] active_page: 0 / 50 target (valve: 150, fork_start_limit: 75) | archived_index: 0 tokens (0 chapters) | total_projection: 0 tokens | cold_store: 2 nodes | last_edit: none");
    expect(seenMeters[1]).toBe(
      `[meter] active_page: ${elasticTokens} / 50 target (valve: 150, fork_start_limit: 75) | archived_index: 0 tokens (0 chapters) | total_projection: ${elasticTokens} tokens | cold_store: 2 nodes | last_edit: applied (0 -> ${elasticTokens} tokens)`,
    );
  });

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
            canvasEdits: [{
              op: "rewrite",
              content: "## Trimmed In-Place\n- Kept essential updates within the 120-token safety valve.",
            }],
          };
        }
        return emptyPlan({
          canvasEdits: [{ op: "rewrite", content: overLimitDraft }],
        });
      },
    });

    const sidecar = track(new MemorySidecar({
      llmClient: llm,
      canvasLimits: { targetTokens: 60, softLimitTokens: 90, hardLimitTokens: 120 },
      maxSafetyRetries: 2,
    }));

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
    expect(retrySystemPrompt).toContain(`safety_valve: 120 tokens, over_by: ${overLimitTokens - 120} tokens`);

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
            canvasEdits: [{
              op: "seal_and_fork",
              chapterSummary: "Initial chapter summary",
              carryOverMarkdown: "翻页交接依然超过安全阀".repeat(30),
            }],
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

    const sidecar = track(new MemorySidecar({
      llmClient: llm,
      canvasLimits: { targetTokens: 30, softLimitTokens: 45, hardLimitTokens: 60 },
      maxSafetyRetries: 2,
    }));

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

describe("PragmaticTelemetryTracker & MissRecallAuditor", () => {
  it("tracks 3h/7d mentions and user/bot initiator counts with zero LLM", () => {
    let nowMs = Date.parse("2026-12-16T08:00:00.000Z");
    const sidecar = track(new MemorySidecar({ now: () => new Date(nowMs) }));
    const canvas = "## 马拉松训练\n- **配速计划**：周日长距离\n- 饮食忌口：少糖";

    // T0: 用户提及马拉松训练，Bot 也回了一句
    const t1 = sidecar.pragmatics.recordTurn({
      sessionId: "s-prag",
      canvasMarkdown: canvas,
      ownUtterance: "今天聊下马拉松训练的安排",
      actualBotSpokenText: "好的，马拉松训练这周可以循序渐进",
      seq: 1,
      now: new Date(nowMs),
    });
    expect(t1.find((i) => i.cueKey === "马拉松训练")).toMatchObject({
      mentionsInLast3h: 2,
      botMentionsInLast3h: 1,
      mentionsInLast7d: 2,
      lastInitiatedBy: "user",
    });

    // T0 + 1h: 仅 Bot 主动提起“马拉松训练”
    nowMs += 60 * 60 * 1_000;
    const t2 = sidecar.pragmatics.recordTurn({
      sessionId: "s-prag",
      canvasMarkdown: canvas,
      ownUtterance: "今天天气真好啊",
      actualBotSpokenText: "很适合去跑马拉松训练呢！",
      seq: 2,
      now: new Date(nowMs),
    });
    expect(t2.find((i) => i.cueKey === "马拉松训练")).toMatchObject({
      mentionsInLast3h: 3,
      botMentionsInLast3h: 2,
      mentionsInLast7d: 3,
      lastInitiatedBy: "bot",
    });

    // T0 + 4h: 超过 3h 窗口，3h 计数降为 0，但 7d 仍为 3
    nowMs += 3.5 * 60 * 60 * 1_000;
    const t3 = sidecar.pragmatics.getTelemetry("s-prag", canvas, new Date(nowMs));
    expect(t3.find((i) => i.cueKey === "马拉松训练")).toMatchObject({
      mentionsInLast3h: 0,
      botMentionsInLast3h: 0,
      mentionsInLast7d: 3,
    });
  });

  it("audits missed recall on user correction and surfaces candidate node to planner", async () => {
    const llm = new FakeLlmClient({
      structured: [
        emptyPlan({
          canvasEdits: [{ op: "append", newText: "## 忌口\n- 海鲜过敏" }],
          referencedNodeIdsToAdd: ["node-seafood"],
        }),
      ],
    });
    const sidecar = track(new MemorySidecar({ llmClient: llm }));

    // 预埋冷库旧节点（seq=1），初始画布不含它。
    await sidecar.coldStore.archiveNode({
      sessionId: "s-miss",
      nodeId: "node-seafood",
      content: "用户对海鲜过敏，不能吃虾蟹",
      evidenceQuote: "海鲜过敏",
      ownUtterance: "我对海鲜过敏，平时完全不吃虾蟹",
      turnId: "turn:1",
      createdSeq: 1,
    });

    // 先推进一次普通轮次让 turn seq > 1，然后用户纠正“我都说过我对海鲜过敏了”。
    await sidecar.onTurnCommitted({
      sessionId: "s-miss",
      userText: "哈哈",
      actualBotSpokenText: "晚上要不要吃海鲜大餐？",
    });
    const patch = await sidecar.onTurnCommitted({
      sessionId: "s-miss",
      userText: "不对，我都说过我对海鲜过敏了，别推荐虾蟹",
      actualBotSpokenText: "抱歉我记岔了",
    });

    const audits = sidecar.missAuditor.listAudits("s-miss");
    expect(audits).toHaveLength(1);
    expect(audits[0]?.missedNodeId).toBe("node-seafood");
    expect(audits[0]?.surfacedToCanvasAgent).toBe(true);
    expect((patch["memory"] as { missedAuditCount: number }).missedAuditCount).toBe(1);

    // 验证 planner 收到了客观漏检候选节点，并将其提权进画布。
    const plannerPrompt = JSON.parse(llm.structuredRequests[0]?.messages[0]?.content ?? "{}") as {
      missedRecallCandidates?: Array<{ nodeId: string }>;
    };
    expect(plannerPrompt.missedRecallCandidates?.[0]?.nodeId).toBe("node-seafood");
    expect(sidecar.canvasManager.getCurrentSnapshot("s-miss")?.referencedNodeIds).toContain("node-seafood");
  });
});
