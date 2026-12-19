import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelRouter } from "../apps/bot-cli/src/model-router.js";
import { MemoryColdStore } from "../plugins/sidecar-memory/src/memory-cold-store.js";
import { MemoryDatabase } from "../plugins/sidecar-memory/src/memory-db.js";
import { AutonomousMemoryPlanSchema } from "../plugins/sidecar-memory/src/memory-sidecar.js";
import {
  CanvasEditOpSchema,
  WorkingCanvasManager,
} from "../plugins/sidecar-memory/src/working-canvas-manager.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const envPath = resolve(repoRoot, ".env");
if (existsSync(envPath)) {
  // CLI 不会自动加载 .env；本冒烟脚本显式加载，已导出的环境变量优先级更高。
  process.loadEnvFile(envPath);
}

// 根包未直接依赖 zod；复用仓库导出的 Schema，只保留 canvasEdits 外层结构与 replace 分支。
const CanvasReplaceCheckSchema = AutonomousMemoryPlanSchema.pick({ canvasEdits: true }).extend({
  canvasEdits: CanvasEditOpSchema.options[0].array(),
});

async function withRetry<T>(label: string, operation: () => Promise<T>, attempts = 2): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[warn] ${label} 第 ${attempt} 次调用失败，重试: ${message}`);
      }
    }
  }
  throw lastError;
}

async function main() {
  const configDirectory = resolve(process.env["CHORUS_CONFIG_DIR"] ?? resolve(repoRoot, "config"));
  const router = await createModelRouter(resolve(configDirectory, "models.yaml"));

  // models.yaml 不会读取 CHORUS_EMBED_MODEL；若本地 .env 显式指定了 Embedding 模型，
  // 用同一端点覆盖 memory_embed 档位，并省略该端点不支持的 dimensions 参数。
  const embedModel = process.env["CHORUS_EMBED_MODEL"]?.trim();
  if (embedModel !== undefined && embedModel.length > 0) {
    const embedApiKey = process.env["CHORUS_EMBED_API_KEY"]?.trim();
    const embedBaseUrl = process.env["CHORUS_EMBED_BASE_URL"]?.trim();
    router.registerProfile("memory_embed", {
      provider: "openai",
      model: embedModel,
      ...(embedApiKey !== undefined && embedApiKey.length > 0 ? { apiKey: embedApiKey } : {}),
      ...(embedBaseUrl !== undefined && embedBaseUrl.length > 0 ? { baseUrl: embedBaseUrl } : {}),
    });
    console.log(`[info] 使用 CHORUS_EMBED_MODEL=${embedModel} 覆盖 memory_embed 档位。`);
  }

  const llm = router;

  console.log("=== [1/3] @chorus-bot/llm embed() 实测 ===");
  if (!llm.isEmbeddingConfigured()) {
    throw new Error("isEmbeddingConfigured() 为 false，请检查 CHORUS_EMBED_API_KEY / models.yaml");
  }
  const t0 = performance.now();
  const emb = await withRetry("embed()", () =>
    llm.embed({
      profile: "memory_embed",
      input: ["最近迷上了浅烘耶加雪菲手冲", "明天去买点咖啡豆"],
    }),
  );
  const first = emb.embeddings[0];
  const second = emb.embeddings[1];
  if (first === undefined || second === undefined) {
    throw new Error("embed() 返回的向量数量不足 2 条");
  }
  const norm0 = Math.hypot(...first);
  let cos = 0;
  for (let i = 0; i < first.length; i += 1) {
    cos += (first[i] ?? 0) * (second[i] ?? 0);
  }
  console.log({
    model: emb.model,
    dimensions: emb.dimensions,
    l2Norm: Number(norm0.toFixed(6)), // 预期约等于 1.000000
    semanticCosine: Number(cos.toFixed(4)),
    elapsedMs: Math.round(performance.now() - t0),
  });

  console.log("\n=== [2/3] MemoryColdStore hybrid_online 语义召回实测 ===");
  // MemoryDatabase 会自动创建插件所需的 memory_* / working_canvas_snapshots 表。
  const db = new MemoryDatabase(":memory:");
  const coldStore = new MemoryColdStore(db, { embedClient: llm, embedTimeoutMs: 10_000 });
  const sessionId = "smoke_session_v2";

  const archived = [
    await coldStore.archiveNode({
      sessionId,
      content: "用户偏爱浅烘耶加雪菲，不喝加糖拿铁",
      evidenceQuote: "我平时只喝浅烘耶加雪菲，拿铁太甜了",
      ownUtterance: "我平时只喝浅烘耶加雪菲，拿铁太甜了",
      contextBrief: "聊日常饮品偏好",
      turnId: "turn_1",
      createdSeq: 1,
      eventTime: new Date().toISOString(),
    }),
    await coldStore.archiveNode({
      sessionId,
      content: "周末准备去修自行车刹车线",
      evidenceQuote: "这周末得把车子刹车线换了",
      ownUtterance: "这周末得把车子刹车线换了",
      contextBrief: "周末计划",
      turnId: "turn_2",
      createdSeq: 2,
      eventTime: new Date().toISOString(),
    }),
  ];
  for (const result of archived) {
    if (!result.accepted) {
      throw new Error(`archiveNode 被拒绝: ${result.reason}`);
    }
  }

  // 刻意构造与原句“零字面重合”的语义查询，逼出真实向量召回能力
  const recallStartedAt = performance.now();
  const recalled = await coldStore.recall({
    sessionId,
    query: "想挑一款合口味的豆子冲热饮",
    topK: 2,
  });
  const recallElapsedMs = Math.round(performance.now() - recallStartedAt);
  const top1 = recalled.nodes[0];
  console.log({
    mode: recalled.mode, // 必须为 "hybrid_online"，若为 "literal_fallback" 说明在线向量静默降级了
    elapsedMs: recallElapsedMs,
    top1: top1?.content,
    top1Score: top1?.score,
  });
  if (recalled.mode !== "hybrid_online") {
    throw new Error(`预期 hybrid_online，实际降级为 ${recalled.mode}`);
  }

  console.log("\n=== [3/3] 真模型 WorkingCanvasManager replace() 命中率实测 (3 轮) ===");
  const canvasMgr = new WorkingCanvasManager(db);
  const seedMarkdown = [
    "## 当前关注",
    "- 项目：chorus-bot V2 记忆系统正在调试在线 Embedding。",
    "- 饮品偏好：平时偏好浅烘耶加雪菲，不喝加糖拿铁。",
    "- 待办：周六下午给自行车换刹车线。",
  ].join("\n");

  const initialized = canvasMgr.applyEdits({
    sessionId,
    triggerSeq: 3,
    triggerReason: "INIT",
    edits: [{ op: "append", newText: seedMarkdown }],
  });
  if (!initialized.ok) {
    throw new Error(`初始化画布失败: ${initialized.reason}`);
  }

  const tasks = [
    "用户刚说：刹车线今天提前换好了，周六改去逛书店。请仅更新待办那一行。",
    "用户刚说：其实最近偶尔也会喝燕麦拿铁（无糖）。请精确微调饮品偏好那一行。",
    "用户刚说：V2 在线 Embedding 已经调通，准备进 V2.1 基准测试。请更新项目那一行。",
  ];

  let hits = 0;
  for (const [index, task] of tasks.entries()) {
    const current = canvasMgr.getCurrentSnapshot(sessionId);
    const plan = await withRetry(`generateStructured() Round ${index + 1}`, () =>
      llm.generateStructured({
        profile: "sidecar_extract",
        schema: CanvasReplaceCheckSchema,
        schemaName: "canvas_replace_check",
        systemPrompt:
          '你是画布编辑器。仅输出严格 JSON，使用 replace 操作局部修改画布：canvasEdits 中每项必须为 {"op":"replace","oldText":"...","newText":"..."}；oldText 必须与当前画布中的原文逐字一致（含标点与缩进），只改与变更需求直接相关的片段。',
        messages: [
          {
            role: "user",
            content: `【当前画布】\n${current?.contentMarkdown ?? ""}\n\n【本轮变更需求】\n${task}`,
          },
        ],
        temperature: 0,
        maxOutputTokens: 900,
        disableReasoning: true,
      }),
    );

    try {
      const res = canvasMgr.applyEdits({
        sessionId,
        triggerSeq: 10 + index,
        triggerReason: "UPDATE",
        edits: plan.canvasEdits,
      });
      if (!res.ok) {
        const detail =
          res.reason === "old_text_not_found"
            ? `missingOldText=${JSON.stringify(res.missingOldText)}`
            : res.reason === "hard_limit_exceeded"
              ? `tokens=${res.currentTokens}/${res.hardLimitTokens} (chars=${res.currentChars})`
              : res.reason === "fork_carry_over_limit_exceeded"
                ? `carryOverTokens=${res.proposedTokens}/${res.limitTokens} (overBy=${res.overByTokens})`
                : `duplicateBy=${res.duplicateBy}, existingCh=${res.existingChapterIndex}`;
        console.warn(
          `Round ${index + 1}: MISS -> ${res.reason} (${detail})\n模型给出的 canvasEdits:`,
          JSON.stringify(plan.canvasEdits),
        );
        continue;
      }
      if (res.changed) hits++;
      console.log(
        `Round ${index + 1}: PASS (changed=${res.changed}, version=${res.snapshot.canvasVersion})`,
      );
    } catch (err) {
      console.warn(
        `Round ${index + 1}: MISS ->`,
        (err as Error).message,
        "\n模型给出的 canvasEdits:",
        JSON.stringify(plan.canvasEdits),
      );
    }
  }

  console.log(`\n最终 replace 命中率: ${hits}/${tasks.length}`);
  db.close();
}

main().catch((err) => {
  console.error("SMOKE FAILED:", err);
  process.exit(1);
});
