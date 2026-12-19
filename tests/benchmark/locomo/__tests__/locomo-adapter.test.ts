/**
 * LoCoMo adapter 测试入口（数据加载与基础摄入链路）。
 *
 * 其余场景按职责位于 `./locomo-adapter/`：evaluator、pipeline、cost-accounting、recall、
 * v2-fork-telemetry 与 epoch-fork 测试，共享合成数据构造器位于
 * `./locomo-adapter/test-helpers.ts`。
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeLlmClient } from "@chorus-bot/llm";
import { CostLedger, CostTrackingLlmClient } from "../cost-ledger.js";
import {
  extractDiaIdsFromContextBrief,
  formatFullConversationTranscript,
  ingestLocomoConversation,
} from "../ingestion-adapter.js";
import {
  loadLocomoDataset,
  LocomoDatasetNotFoundError,
  parseLocomoDateTimeToIso,
  selectConversations,
} from "../loader.js";
import {
  buildSyntheticLocomoMiniJson,
  cleanupTempDirs,
  createTempDir,
  deterministicEmbedVector,
  PRE_EVENT_SENTINEL,
  PRE_OBS_SENTINEL,
  PRE_SUMMARY_SENTINEL,
} from "./locomo-adapter/test-helpers.js";

afterEach(cleanupTempDirs);

describe("LoCoMo benchmark adapter (deterministic offline suite)", () => {
  it("loads locomo-mini.json, sorts sessions ascending, parses ISO dates, strips pre-generated summaries, and guides when missing", () => {
    const dir = createTempDir();
    const missingPath = path.join(dir, "nonexistent-locomo10.json");
    expect(() => loadLocomoDataset(missingPath)).toThrowError(LocomoDatasetNotFoundError);
    try {
      loadLocomoDataset(missingPath);
    } catch (error) {
      expect((error as Error).message).toContain("snap-research/locomo");
      expect((error as Error).message).toContain("data/locomo10.json");
    }

    const miniPath = path.join(dir, "locomo-mini.json");
    writeFileSync(miniPath, JSON.stringify(buildSyntheticLocomoMiniJson()), "utf8");

    const loaded = loadLocomoDataset(miniPath);
    expect(loaded.samples).toHaveLength(1);
    const sample = loaded.samples[0]!;
    expect(sample.sampleId).toBe("conv-mini-1");
    expect(sample.speakerA).toBe("Caroline");
    expect(sample.speakerB).toBe("Melanie");

    // 按 session 编号升序排列
    expect(sample.sessions.map((s) => s.sessionId)).toEqual(["session_1", "session_2"]);
    expect(sample.sessions[0]!.isoDateTime).toBe("2023-05-08T13:56:00.000Z");
    expect(sample.sessions[1]!.isoDateTime).toBe("2023-05-14T15:15:00.000Z");
    expect(parseLocomoDateTimeToIso("10:30 am on May 8, 2023").isoDateTime).toBe(
      "2023-05-08T10:30:00.000Z",
    );

    // 5 类 QA 编码与 Category 5 特别处理
    expect(sample.qa.map((q) => q.category)).toEqual([
      "multi_hop",
      "temporal",
      "open_domain",
      "single_hop",
      "adversarial",
    ]);
    const cat5 = sample.qa[4]!;
    expect(cat5.answer).toBeUndefined();
    expect(cat5.adversarialAnswer).toBe("Green");

    // 反作弊断言：预生成摘要 0 泄漏
    const serialized = JSON.stringify(sample);
    expect(serialized).not.toContain(PRE_SUMMARY_SENTINEL);
    expect(serialized).not.toContain(PRE_EVENT_SENTINEL);
    expect(serialized).not.toContain(PRE_OBS_SENTINEL);

    // 双人发言与 blip_caption 100% 完整保留，且不使用 [引用]
    const transcript = formatFullConversationTranscript(sample);
    expect(transcript).toContain(
      "[D1:2 | Melanie] That is wonderful! I painted a sunrise by the lake last Sunday. (shared a photo: a colorful oil painting of a sunrise over a calm lake)",
    );
    expect(transcript).toContain(
      "[D2:2 | Caroline] It was amazing! I made a blue ceramic mug at the Cedar Studio. (shared a photo: a handmade blue ceramic mug on a wooden table)",
    );
    expect(transcript).not.toContain("[引用]");
    expect(transcript).not.toContain(PRE_SUMMARY_SENTINEL);

    // 对话选择器校验
    expect(selectConversations(loaded.samples, "1")).toHaveLength(1);
    expect(selectConversations(loaded.samples, "conv-mini-1")[0]!.sampleId).toBe("conv-mini-1");
  });

  it("ingests cold store & working canvas with exact historical event_time, zero summary leakage, and idempotent --resume", async () => {
    const dir = createTempDir();
    const miniPath = path.join(dir, "locomo-mini.json");
    writeFileSync(miniPath, JSON.stringify(buildSyntheticLocomoMiniJson()), "utf8");
    const sample = loadLocomoDataset(miniPath).samples[0]!;
    const dbPath = path.join(dir, "conv-mini-1.db");

    const seenTexts: string[] = [];
    const fake = new FakeLlmClient({
      embedModel: "doubao-embedding-vision-251215",
      onEmbed: (req) => {
        const inputs = typeof req.input === "string" ? [req.input] : [...req.input];
        seenTexts.push(...inputs);
        return inputs.map((text) => deterministicEmbedVector(text));
      },
      onStructured: (req) => {
        const content = req.messages.map((m) => m.content).join("\n");
        seenTexts.push(content);
        if (req.schemaName === "chorus_autonomous_memory_plan") {
          if (content.includes("session_1")) {
            return {
              canvasEdits: [
                {
                  op: "append",
                  newText:
                    "- 2023-05-08: Caroline adopted rescue dog Milo; Melanie enjoys sunrise oil painting.",
                },
              ],
              referencedNodeIdsToAdd: [],
              // 故意返回 archiveNodes，验证适配器会拦截双写，绝不往共享冷库写入无 dia_id 摘要副本。
              archiveNodes: [
                {
                  content: "Duplicate summary node that must not pollute memory_nodes",
                  evidenceQuote: "adopted a rescue dog named Milo",
                },
              ],
              annotateNodes: [],
            };
          }
          return {
            canvasEdits: [
              {
                op: "append",
                newText:
                  "- 2023-05-14: Caroline made a blue ceramic mug at Cedar Studio yesterday (2023-05-13).",
              },
            ],
            referencedNodeIdsToAdd: [],
            archiveNodes: [],
            annotateNodes: [],
          };
        }
        throw new Error(`Unexpected schema: ${req.schemaName}`);
      },
    });

    const ledger = new CostLedger();
    const tracked = new CostTrackingLlmClient(fake, ledger);

    // 首次建库
    const first = await ingestLocomoConversation({
      sample,
      dbPath,
      llmClient: tracked,
      ledger,
      llmModelName: "deepseek-flash",
      fallbackEmbedModelName: "doubao-embedding-vision-251215",
      buildWorkingCanvas: true,
      consolidateMode: "session",
      resume: false,
    });

    expect(first.summary.coldIngestedFromCache).toBe(false);
    expect(first.summary.canvasIngestedFromCache).toBe(false);
    expect(first.summary.embedModel).toBe("doubao-embedding-vision-251215");
    expect(first.summary.coldWindowCount).toBe(2);
    expect(first.summary.v2CanvasStats?.hardLimitBreaches).toBe(0);
    expect(first.summary.v2CanvasStats?.finalCanvasVersion).toBe(2);

    // 断言历史 event_time 精确落盘，且 context_brief 完整记录 dia_ids
    const nodeRows = first.db
      .prepare(`
      SELECT node_id, content, context_brief, event_time, embedding_model, embedding_dim
      FROM memory_nodes
      WHERE session_id = ?
      ORDER BY created_seq ASC
    `)
      .all(first.summary.sessionId) as unknown as readonly {
      readonly node_id: string;
      readonly content: string;
      readonly context_brief: string;
      readonly event_time: string;
      readonly embedding_model: string;
      readonly embedding_dim: number;
    }[];

    expect(nodeRows).toHaveLength(2);
    expect(nodeRows[0]!.event_time).toBe("2023-05-08T13:56:00.000Z");
    expect(nodeRows[1]!.event_time).toBe("2023-05-14T15:15:00.000Z");
    expect(nodeRows[0]!.embedding_model).toBe("doubao-embedding-vision-251215");
    expect(nodeRows[0]!.embedding_dim).toBe(6);
    expect(extractDiaIdsFromContextBrief(nodeRows[0]!.context_brief)).toEqual([
      "D1:1",
      "D1:2",
      "D1:3",
    ]);
    expect(extractDiaIdsFromContextBrief(nodeRows[1]!.context_brief)).toEqual(["D2:1", "D2:2"]);
    expect(nodeRows[0]!.content).toContain(
      "shared a photo: a colorful oil painting of a sunrise over a calm lake",
    );
    expect(nodeRows[1]!.content).toContain(
      "shared a photo: a handmade blue ceramic mug on a wooden table",
    );

    // 断言画布快照时间戳与历史 Session 时间一致
    const canvasRows = first.db
      .prepare(`
      SELECT canvas_version, created_at FROM working_canvas_snapshots WHERE session_id = ? ORDER BY canvas_version ASC
    `)
      .all(first.summary.sessionId) as unknown as readonly {
      canvas_version: number;
      created_at: string;
    }[];
    expect(canvasRows).toEqual([
      { canvas_version: 1, created_at: "2023-05-08T13:56:00.000Z" },
      { canvas_version: 2, created_at: "2023-05-14T15:15:00.000Z" },
    ]);

    // 断言所有发往 LLM/Embed 的载荷均不含预生成摘要
    const allSeen = seenTexts.join("\n");
    expect(allSeen).not.toContain(PRE_SUMMARY_SENTINEL);
    expect(allSeen).not.toContain(PRE_EVENT_SENTINEL);
    expect(allSeen).not.toContain(PRE_OBS_SENTINEL);
    expect(allSeen).toContain("Session Timestamp: 2023-05-08");
    expect(allSeen).toContain("Session Timestamp: 2023-05-14");
    expect(first.summary.v2CanvasStats?.archivedBySidecarCount).toBe(0);

    const embedCallsAfterFirst = fake.embedRequests.length;
    const structuredCallsAfterFirst = fake.structuredRequests.length;
    first.db.close();

    // 二次 --resume：绝不重复写入冷库，也绝不重复调用 Embed/Sidecar
    const second = await ingestLocomoConversation({
      sample,
      dbPath,
      llmClient: tracked,
      ledger,
      llmModelName: "deepseek-flash",
      fallbackEmbedModelName: "doubao-embedding-vision-251215",
      buildWorkingCanvas: true,
      consolidateMode: "session",
      resume: true,
    });
    expect(second.summary.coldIngestedFromCache).toBe(true);
    expect(second.summary.canvasIngestedFromCache).toBe(true);
    expect(fake.embedRequests.length).toBe(embedCallsAfterFirst);
    expect(fake.structuredRequests.length).toBe(structuredCallsAfterFirst);

    const nodeCountRow = second.db
      .prepare("SELECT COUNT(*) AS cnt FROM memory_nodes WHERE session_id = ?")
      .get(second.summary.sessionId) as { cnt: number };
    expect(Number(nodeCountRow.cnt)).toBe(2);
    second.db.close();
  });
});
