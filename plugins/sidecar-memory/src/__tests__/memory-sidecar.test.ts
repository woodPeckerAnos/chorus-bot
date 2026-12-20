/**
 * MemorySidecar 单元测试入口。
 *
 * 保留优先级层隔离与冷库 substrate 用例；WorkingCanvas 主流程/恢复与语用遥测用例位于
 * `./memory-sidecar/` 的 `canvas.test.ts`、`canvas-recovery.test.ts`、
 * `pragmatics.test.ts`，共享辅助位于 `./memory-sidecar/helpers.ts`。
 */
import { DatabaseSync } from "node:sqlite";

import { FakeLlmClient } from "@chorus-bot/llm";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MemoryRecallExecutor, MemoryRecallProjector, MemorySidecar } from "../index.js";
import {
  cleanupMemorySidecarTestResources,
  emptyPlan,
  temporaryDatabasePath,
  track,
} from "./memory-sidecar/helpers.js";

afterEach(cleanupMemorySidecarTestResources);

describe("Priority layer isolation", () => {
  it("stores explicit USER_EXPLICIT/SYSTEM rules and cannot be mutated by AutonomousMemoryPlan", async () => {
    const llm = new FakeLlmClient({
      structured: [
        emptyPlan({
          canvasEdits: [{ op: "append", newText: "## 当前关注\n- 正在准备成都旅行" }],
          archiveNodes: [
            {
              content: "用户正在准备成都旅行",
              evidenceQuote: "准备成都旅行",
            },
          ],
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
    const offline = track(
      new MemorySidecar({
        databasePath: dbPath,
        llmClient: failingLlm,
        onExtractionError: onErr,
      }),
    );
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
    const row = rawDb
      .prepare("SELECT evidence_turn_ids_json FROM memory_nodes WHERE node_id = ?")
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
    expect(recalled.nodes[0]?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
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
    expect(
      projected.facts[0]?.startsWith(
        `[冷库回忆][factId=memory:${archived.nodeId} | node=${archived.nodeId} |`,
      ),
    ).toBe(true);
    expect(projected.facts[0]).toContain(`createdAt=${recalled.nodes[0]?.createdAt}`);
    expect(projected.facts[0]).toContain(
      `createdAt=${recalled.nodes[0]?.annotations[0]?.createdAt}`,
    );
    expect(projected.facts[0]).toContain("时间=2026-12-01");
    expect(projected.facts[0]).toContain("证据=1次");
    expect(projected.facts[0]).toContain("演进备注");
    expect(projected.facts[0]).toContain("微辣可以接受");
  });
});
