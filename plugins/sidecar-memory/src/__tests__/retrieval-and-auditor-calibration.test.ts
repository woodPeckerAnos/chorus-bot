import type { MemoryRecallPayload, RecalledMemoryNode } from "@chorus-bot/contracts";
import { FakeLlmClient } from "@chorus-bot/llm";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_RECALL_TOP_K,
  MemoryColdStore,
  MemoryDatabase,
  MemoryRecallExecutor,
  MemoryRecallProjector,
  MissRecallAuditor,
} from "../index.js";

const databases: MemoryDatabase[] = [];

function createTestDb(): MemoryDatabase {
  const db = new MemoryDatabase(":memory:");
  databases.push(db);
  return db;
}

/** 构造已 L2 归一化的三维向量，使点积等于余弦相似度。 */
function unitVec(x: number, y: number, z = 0): number[] {
  const norm = Math.hypot(x, y, z);
  return norm === 0 ? [0, 0, 0] : [x / norm, y / norm, z / norm];
}

/** 构造与 [1, 0, 0] 点积精确等于 targetCosine（范围 [-1, 1]）的单位向量。 */
function vecWithCosine(targetCosine: number): number[] {
  const clamped = Math.max(-1, Math.min(1, targetCosine));
  return [clamped, Math.sqrt(Math.max(0, 1 - clamped * clamped)), 0];
}

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

describe("MemoryColdStore semantic-first RRF, rawCosine & default topK=5", () => {
  it("ranks high-semantic target ahead of multiple high-literal decoys and exposes rawCosine in hybrid_online", async () => {
    const db = createTestDb();
    const embedClient = new FakeLlmClient({
      embedModel: "embed-calib-v1",
      onEmbed: (req) => {
        const text = typeof req.input === "string" ? req.input : (req.input[0] ?? "");
        // 查询向量固定指向 [1, 0, 0]
        if (text === "手工木偶存放位置") return [unitVec(1, 0, 0)];
        // 目标节点与查询语义高度一致（cos = 0.92），但字面几乎无重合
        if (text.includes("玄关矮柜")) return [vecWithCosine(0.92)];
        // 多个字面诱饵与查询有大量表面词重合，但语义分低于语义通道门槛（cos = 0.10）
        return [vecWithCosine(0.1)];
      },
    });
    const store = new MemoryColdStore(db, { embedClient });

    // 写入 5 条包含大量“手工木偶存放位置”字面词的强诱饵节点
    for (let i = 1; i <= 5; i += 1) {
      await store.archiveNode({
        sessionId: "s-rrf",
        nodeId: `decoy-${i}`,
        content: `手工木偶存放位置干扰记录编号${i}`,
        evidenceQuote: `手工木偶存放位置干扰记录编号${i}`,
        ownUtterance: `手工木偶存放位置干扰记录编号${i}`,
        turnId: `t-decoy-${i}`,
        createdSeq: i,
      });
    }

    // 写入高语义目标节点（无“手工木偶存放位置”字面重合）
    await store.archiveNode({
      sessionId: "s-rrf",
      nodeId: "target-semantic",
      content: "雕花提线玩偶原摆在客厅玄关矮柜上",
      evidenceQuote: "摆在客厅玄关矮柜上",
      ownUtterance: "雕花提线玩偶原摆在客厅玄关矮柜上",
      turnId: "t-target",
      createdSeq: 10,
    });

    const recalled = await store.recall({
      sessionId: "s-rrf",
      query: "手工木偶存放位置",
      topK: 3,
    });

    expect(recalled.mode).toBe("hybrid_online");
    expect(recalled.nodes[0]?.nodeId).toBe("target-semantic");
    // 目标仅命中语义通道 rank=1 -> score = 1.0 / 61 ≈ 0.01639；诱饵仅命中字面通道 rank=1 -> 0.35 / 61 ≈ 0.00574
    expect(recalled.nodes[0]?.score).toBeCloseTo(1.0 / 61, 4);
    expect(recalled.nodes[0]?.rawCosine).toBeCloseTo(0.92, 5);
    expect(recalled.nodes[1]?.nodeId).toMatch(/^decoy-/);
    expect(recalled.nodes[1]?.score).toBeCloseTo(0.35 / 61, 4);
    expect(recalled.nodes[1]?.rawCosine).toBeCloseTo(0.1, 5);
  });

  it("omits rawCosine (undefined) and sorts cleanly in literal_fallback mode", async () => {
    const db = createTestDb();
    const store = new MemoryColdStore(db); // 未配置 embedClient -> literal_fallback

    await store.archiveNode({
      sessionId: "s-lit",
      nodeId: "n-weak",
      content: "周末去公园散步顺便买了杯拿铁",
      evidenceQuote: "买了杯拿铁",
      ownUtterance: "周末去公园散步顺便买了杯拿铁",
      turnId: "t1",
      createdSeq: 1,
    });
    await store.archiveNode({
      sessionId: "s-lit",
      nodeId: "n-strong",
      content: "冰美式不加糖少冰是我的日常咖啡偏好",
      evidenceQuote: "冰美式不加糖少冰",
      ownUtterance: "冰美式不加糖少冰是我的日常咖啡偏好",
      turnId: "t2",
      createdSeq: 2,
    });

    const recalled = await store.recall({
      sessionId: "s-lit",
      query: "冰美式不加糖咖啡",
    });

    expect(recalled.mode).toBe("literal_fallback");
    expect(recalled.nodes.length).toBeGreaterThanOrEqual(1);
    expect(recalled.nodes[0]?.nodeId).toBe("n-strong");
    for (const node of recalled.nodes) {
      expect(node.rawCosine).toBeUndefined();
    }
  });

  it("returns 5 nodes by default and projects every full node without the legacy total budget", async () => {
    const db = createTestDb();
    const createdAt = "2026-12-20T00:00:00.000Z";
    const store = new MemoryColdStore(db, { now: () => new Date(createdAt) });
    const fullContentSuffix = `\n  ${"岚山步行细节".repeat(65)}\n末行  保留   空白`;
    const fullAnnotation = `最新行程更新：改乘早班电车避开人流\n${"早班电车细节".repeat(45)}\n  备注第二行  保留空白`;

    for (let i = 1; i <= 7; i += 1) {
      const content = `京都秋季红叶路线备忘第${i}站：岚山渡月桥周边步行安排${i === 7 ? fullContentSuffix : ""}`;
      await store.archiveNode({
        sessionId: "s-topk",
        nodeId: `node-${i}`,
        content,
        evidenceQuote: `京都秋季红叶路线备忘第${i}站`,
        ownUtterance: content,
        turnId: `t-${i}`,
        createdSeq: i,
      });
    }

    // 为排序靠前的节点追加演进备注，验证投影器优先保留高位节点及其完整备注。
    store.addAnnotation({
      sessionId: "s-topk",
      targetNodeId: "node-7",
      note: fullAnnotation,
      sourceTurnId: "t-ann",
      createdSeq: 20,
    });

    const defaultRecall = await store.recall({
      sessionId: "s-topk",
      query: "京都秋季红叶路线备忘",
    });
    expect(DEFAULT_RECALL_TOP_K).toBe(5);
    expect(defaultRecall.nodes).toHaveLength(5);
    expect(defaultRecall.nodes[0]?.createdAt).toBe(createdAt);

    const executor = new MemoryRecallExecutor({
      coldStore: store,
      resolveSessionId: () => "s-topk",
    });
    const stepUpdate = await executor.runLocalHandler({
      actionId: "act-topk",
      toolName: "recall_memories",
      args: { query: "京都秋季红叶路线备忘" },
      signal: new AbortController().signal,
    });
    expect(stepUpdate.status).toBe("DONE");
    const rawPayload = stepUpdate.rawPayload?.memoryRecall as MemoryRecallPayload;
    expect(rawPayload.nodes).toHaveLength(5);
    expect(rawPayload.nodes[0]?.content).toBe(defaultRecall.nodes[0]?.content);

    const defaultProjector = new MemoryRecallProjector();
    const projectedDefault = defaultProjector.projectToFacts(stepUpdate);
    expect(projectedDefault.facts).toHaveLength(5);
    expect(
      projectedDefault.facts[0]?.startsWith(
        `[冷库回忆][factId=memory:node-7 | node=node-7 | createdAt=${createdAt} |`,
      ),
    ).toBe(true);
    expect(projectedDefault.facts[0]).toContain(fullContentSuffix);
    expect(projectedDefault.facts[0]).toContain(fullAnnotation);
    expect(projectedDefault.facts[0]).toContain(`sourceTurnId=t-ann`);
    expect(projectedDefault.facts[0]).toContain(`createdAt=${createdAt}`);
    expect(projectedDefault.facts[0]?.length).toBeGreaterThan(480);

    // 旧构造选项不再裁掉节点，也不再启用总 token 预算。
    const legacyOptionsProjector = new MemoryRecallProjector({
      maxNodes: 1,
      maxSummaryTokens: 1,
    });
    expect(legacyOptionsProjector.projectToFacts(stepUpdate).facts).toEqual(projectedDefault.facts);

    expect(() =>
      defaultProjector.projectToFacts({
        ...stepUpdate,
        summary: "这段摘要绝不能退化成认知事实",
        rawPayload: { memoryRecall: { query: "非法载荷" } },
      }),
    ).toThrow(TypeError);

    const emptyUpdate = await executor.runLocalHandler({
      actionId: "act-empty",
      toolName: "recall_memories",
      args: { query: "没有匹配内容" },
      signal: new AbortController().signal,
    });
    expect(defaultProjector.projectToFacts(emptyUpdate).facts).toEqual([]);
  });

  it("runs a multi-query wave concurrently, emits one DONE, deduplicates nodes and reports hits", async () => {
    const createdAt = "2026-12-20T00:00:00.000Z";
    const makeNode = (nodeId: string, content = nodeId): RecalledMemoryNode => ({
      nodeId,
      content,
      evidenceQuote: content,
      evidenceCount: 1,
      createdSeq: 1,
      createdAt,
      score: 1,
      annotations: [],
    });
    const pending = new Map<string, (payload: MemoryRecallPayload) => void>();
    const recall = vi.fn(
      ({ query }: { query: string }) =>
        new Promise<MemoryRecallPayload>((resolve) => {
          pending.set(query, resolve);
        }),
    );
    const onRecalled = vi.fn();
    const executor = new MemoryRecallExecutor({
      coldStore: { recall } as unknown as MemoryColdStore,
      resolveSessionId: () => "s-wave",
      onRecalled,
    });

    const updatePromise = executor.runLocalHandler({
      actionId: "act-wave",
      toolName: "recall_memories",
      args: { queries: ["alpha", "beta", "gamma"] },
      signal: new AbortController().signal,
    });
    expect(recall.mock.calls.map(([input]) => input.query)).toEqual(["alpha", "beta", "gamma"]);

    // 逆序完成不会改变 wave 的查询顺序或首次命中去重顺序。
    pending.get("gamma")?.({ query: "gamma", mode: "literal_fallback", nodes: [] });
    pending.get("beta")?.({
      query: "beta",
      mode: "literal_fallback",
      nodes: [makeNode("node-beta"), makeNode("node-shared", "later duplicate")],
    });
    pending.get("alpha")?.({
      query: "alpha",
      mode: "hybrid_online",
      nodes: [makeNode("node-shared", "first full content")],
    });

    const update = await updatePromise;
    expect(update.status).toBe("DONE");
    const payload = update.rawPayload?.memoryRecall as MemoryRecallPayload;
    expect(payload.queries).toEqual(["alpha", "beta", "gamma"]);
    expect(payload.hits).toEqual([
      { query: "alpha", mode: "hybrid_online", nodeIds: ["node-shared"] },
      { query: "beta", mode: "literal_fallback", nodeIds: ["node-beta", "node-shared"] },
      { query: "gamma", mode: "literal_fallback", nodeIds: [] },
    ]);
    expect(payload.nodes.map((node) => node.nodeId)).toEqual(["node-shared", "node-beta"]);
    expect(payload.nodes[0]?.content).toBe("first full content");
    expect(onRecalled).toHaveBeenCalledTimes(3);
    expect(onRecalled).toHaveBeenNthCalledWith(
      1,
      "s-wave",
      expect.objectContaining({ query: "alpha" }),
    );
    expect(onRecalled).toHaveBeenNthCalledWith(
      2,
      "s-wave",
      expect.objectContaining({ query: "beta" }),
    );
    expect(onRecalled).toHaveBeenNthCalledWith(
      3,
      "s-wave",
      expect.objectContaining({ query: "gamma" }),
    );
  });
});

describe("MissRecallAuditor rawCosine floor + Top-1 margin & literal_fallback ratio filter", () => {
  function createCosineControlledStore(
    db: MemoryDatabase,
    cosineByMarker: Readonly<Record<string, number>>,
  ): MemoryColdStore {
    const embedClient = new FakeLlmClient({
      embedModel: "embed-audit-v1",
      onEmbed: (req) => {
        const text = typeof req.input === "string" ? req.input : (req.input[0] ?? "");
        for (const [marker, cos] of Object.entries(cosineByMarker)) {
          if (text.includes(marker)) {
            return [vecWithCosine(cos)];
          }
        }
        return [unitVec(1, 0, 0)];
      },
    });
    return new MemoryColdStore(db, { embedClient });
  }

  it("blocks all candidates when Top-1 rawCosine is below minCosineFloor (0.42)", async () => {
    const db = createTestDb();
    const store = createCosineControlledStore(db, {
      标记A: 0.41,
      标记B: 0.38,
    });
    const auditor = new MissRecallAuditor(db, store);

    await store.archiveNode({
      sessionId: "s-floor",
      nodeId: "n-a",
      content: "标记A：上次顺路买的笔记本",
      evidenceQuote: "标记A",
      ownUtterance: "标记A：上次顺路买的笔记本",
      turnId: "t1",
      createdSeq: 1,
    });
    await store.archiveNode({
      sessionId: "s-floor",
      nodeId: "n-b",
      content: "标记B：书桌左侧的台灯",
      evidenceQuote: "标记B",
      ownUtterance: "标记B：书桌左侧的台灯",
      turnId: "t2",
      createdSeq: 2,
    });

    const missed = await auditor.auditTurn({
      sessionId: "s-floor",
      turnId: "t3",
      detectedSeq: 3,
      ownUtterance: "不对，我都说过别推荐这类东西了",
      currentCanvasReferencedNodeIds: [],
      recalledNodeIdsInTurn: [],
    });

    expect(missed).toHaveLength(0);
    expect(auditor.listAudits("s-floor")).toHaveLength(0);
  });

  it("audits only Top-1 when 2nd and 3rd candidates exceed cosineMargin (0.05)", async () => {
    const db = createTestDb();
    const store = createCosineControlledStore(db, {
      标记主目标: 0.62,
      标记弱相关1: 0.54, // 差 0.08 > 0.05
      标记弱相关2: 0.48, // 差 0.14 > 0.05
    });
    const auditor = new MissRecallAuditor(db, store);

    for (const [id, marker, seq] of [
      ["n-top1", "标记主目标", 1],
      ["n-gap1", "标记弱相关1", 2],
      ["n-gap2", "标记弱相关2", 3],
    ] as const) {
      await store.archiveNode({
        sessionId: "s-margin-1",
        nodeId: id,
        content: `${marker}：具体约束内容`,
        evidenceQuote: marker,
        ownUtterance: `${marker}：具体约束内容`,
        turnId: `t-${seq}`,
        createdSeq: seq,
      });
    }

    const missed = await auditor.auditTurn({
      sessionId: "s-margin-1",
      turnId: "t-10",
      detectedSeq: 10,
      ownUtterance: "不行，我都说过我不能吃这个了",
      currentCanvasReferencedNodeIds: [],
      recalledNodeIdsInTurn: [],
    });

    expect(missed.map((n) => n.nodeId)).toEqual(["n-top1"]);
    const persisted = auditor.listAudits("s-margin-1");
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.missedNodeId).toBe("n-top1");
    expect(persisted[0]?.retrievalScore).toBeCloseTo(0.62, 4);
  });

  it("retains up to maxAuditsPerTurn (2) candidates when multiple nodes fall within cosineMargin (0.05)", async () => {
    const db = createTestDb();
    const store = createCosineControlledStore(db, {
      标记一: 0.6,
      标记二: 0.56, // 差 0.04 <= 0.05
      标记三: 0.55, // 差 0.05 <= 0.05，但受 maxAuditsPerTurn=2 截断
    });
    const auditor = new MissRecallAuditor(db, store);

    for (const [id, marker, seq] of [
      ["n-1", "标记一", 1],
      ["n-2", "标记二", 2],
      ["n-3", "标记三", 3],
    ] as const) {
      await store.archiveNode({
        sessionId: "s-margin-2",
        nodeId: id,
        content: `${marker}：用户约束详情`,
        evidenceQuote: marker,
        ownUtterance: `${marker}：用户约束详情`,
        turnId: `t-${seq}`,
        createdSeq: seq,
      });
    }

    const missed = await auditor.auditTurn({
      sessionId: "s-margin-2",
      turnId: "t-10",
      detectedSeq: 10,
      ownUtterance: "不是这个，我早就说过禁忌事项了",
      currentCanvasReferencedNodeIds: [],
      recalledNodeIdsInTurn: [],
    });

    expect(missed.map((n) => n.nodeId)).toEqual(["n-1", "n-2"]);
    expect(auditor.listAudits("s-margin-2")).toHaveLength(2);
  });

  it("excludes canvas-referenced and turn-recalled nodes before computing Top-1 margin", async () => {
    const db = createTestDb();
    const store = createCosineControlledStore(db, {
      已在画布: 0.85,
      真正漏检: 0.52,
    });
    const auditor = new MissRecallAuditor(db, store);

    await store.archiveNode({
      sessionId: "s-excl",
      nodeId: "n-in-canvas",
      content: "已在画布：已知约束",
      evidenceQuote: "已在画布",
      ownUtterance: "已在画布：已知约束",
      turnId: "t1",
      createdSeq: 1,
    });
    await store.archiveNode({
      sessionId: "s-excl",
      nodeId: "n-missed",
      content: "真正漏检：遗漏约束",
      evidenceQuote: "真正漏检",
      ownUtterance: "真正漏检：遗漏约束",
      turnId: "t2",
      createdSeq: 2,
    });

    const missed = await auditor.auditTurn({
      sessionId: "s-excl",
      turnId: "t5",
      detectedSeq: 5,
      ownUtterance: "不对，我都说过还有一条忌口",
      currentCanvasReferencedNodeIds: ["n-in-canvas"],
      recalledNodeIdsInTurn: [],
    });

    // n-in-canvas 先被排除后，n-missed (0.52 >= 0.42) 成为合格候选中 Top-1 并被记账。
    expect(missed.map((n) => n.nodeId)).toEqual(["n-missed"]);
  });

  it("applies literal floor + relative Top-1 ratio filter and supports constructor option overrides in literal_fallback", async () => {
    const db = createTestDb();
    const store = new MemoryColdStore(db); // literal_fallback
    const auditor = new MissRecallAuditor(db, store, {
      literalScoreFloor: 0.25,
      literalTop1Ratio: 0.8,
      maxAuditsPerTurn: 2,
    });

    await store.archiveNode({
      sessionId: "s-lit-audit",
      nodeId: "n-exact",
      content: "用户对花生和腰果严重过敏，绝不能推荐坚果类甜品",
      evidenceQuote: "对花生和腰果严重过敏",
      ownUtterance: "我对花生和腰果严重过敏，绝不能推荐坚果类甜品",
      turnId: "t1",
      createdSeq: 1,
    });
    await store.archiveNode({
      sessionId: "s-lit-audit",
      nodeId: "n-weak-overlap",
      content: "平时偶尔喝坚果燕麦奶当早餐",
      evidenceQuote: "坚果燕麦奶",
      ownUtterance: "平时偶尔喝坚果燕麦奶当早餐",
      turnId: "t2",
      createdSeq: 2,
    });

    const missed = await auditor.auditTurn({
      sessionId: "s-lit-audit",
      turnId: "t5",
      detectedSeq: 5,
      ownUtterance: "不对，我都说过我对花生和腰果严重过敏，别推荐坚果甜品",
      currentCanvasReferencedNodeIds: [],
      recalledNodeIdsInTurn: [],
    });

    // n-exact 字面分远高于 n-weak-overlap（低于 top1 * 0.8），仅记账 n-exact。
    expect(missed.map((n) => n.nodeId)).toEqual(["n-exact"]);
  });
});
