/**
 * ai-memory 多跳场景的真实 createCliBot 验证：
 * - 12 条原文经 MemoryColdStore.archiveNode 写入持久化 chorus.db；
 * - 控制面完全由 TurnDecisionGate 驱动，不写入任何场景专用检索规则；
 * - 等待同 turnId 的 TURN_SETTLED，再汇总 UTTER 并保留原关键词断言。
 */
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DomainEvent, TurnDecisionObservation } from "@chorus-bot/contracts";
import { MemoryColdStore, MemoryDatabase } from "@chorus-bot/plugin-memory";
import { openChorusDatabase } from "@chorus-bot/store";
import { createCliBot } from "../apps/bot-cli/src/app.js";
import { createModelRouter } from "../apps/bot-cli/src/model-router.js";
import { 命令, 注入项列表 } from "./aimemory-vector-fixtures.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const reportDir = resolve(repoRoot, "reports/aimemory-vector-bot-flow");
const runDir = resolve(reportDir, "run");
const configDir = resolve(runDir, "config");
const dataDir = resolve(runDir, "data");
const dbPath = resolve(dataDir, "chorus.db");
const sessionId = "aimemory-vector-bot-flow";
const 用户消息 = 命令;

process.loadEnvFile(resolve(repoRoot, ".env"));

function 准备配置目录(): { readonly 备注: string } {
  cpSync(resolve(repoRoot, "config"), configDir, { recursive: true });
  const embedModel = process.env["CHORUS_EMBED_MODEL"]?.trim();
  if (embedModel === undefined || embedModel.length === 0) {
    return { 备注: "未设置 CHORUS_EMBED_MODEL，沿用 config/models.yaml 的 memory_embed 档位。" };
  }
  const modelsPath = resolve(configDir, "models.yaml");
  const 原始 = readFileSync(modelsPath, "utf8");
  const 修改后 = 原始.replace(/( {2}memory_embed:\n(?: {4}.*\n?)+)/, (block) =>
    block
      .replace(/ {4}model: .*\n/, `    model: ${embedModel}\n`)
      .replace(/ {4}dimensions: .*\n/, ""),
  );
  writeFileSync(modelsPath, 修改后, "utf8");
  return {
    备注: `为保持既有端点兼容，隔离配置中的 memory_embed.model 使用 CHORUS_EMBED_MODEL=${embedModel}；其余模型、人设与能力配置不变。`,
  };
}

function 摘要事件(event: DomainEvent): Record<string, unknown> {
  switch (event.type) {
    case "USER_SPOKE":
      return {
        type: event.type,
        timestamp: event.timestamp,
        turnId: event.turnId,
        text: event.text,
      };
    case "WORKER_UPDATE":
      return {
        type: event.type,
        timestamp: event.timestamp,
        actionId: event.actionId,
        capId: event.capId,
        status: event.status,
        summary: event.summary,
        errorCode: event.errorCode,
      };
    case "BOT_SPOKE":
      return {
        type: event.type,
        timestamp: event.timestamp,
        turnId: event.turnId,
        actualSpokenText: event.actualSpokenText,
        wasInterrupted: event.wasInterrupted,
        speechKind: event.speechKind ?? "utter",
        mindVersion: event.mindVersion,
      };
    case "PRESENCE_UPDATED":
      return {
        type: event.type,
        timestamp: event.timestamp,
        turnId: event.turnId,
        state: event.state,
      };
    case "TURN_SETTLED":
      return {
        type: event.type,
        timestamp: event.timestamp,
        turnId: event.turnId,
        reason: event.reason,
        mindVersion: event.mindVersion,
        lastSpokenMindVersion: event.lastSpokenMindVersion,
        reentryCount: event.reentryCount,
        recallHopCount: event.recallHopCount,
        utterCount: event.utterCount,
      };
    default:
      return { type: event.type, timestamp: event.timestamp };
  }
}

async function 等直到(
  条件: () => Promise<boolean>,
  超时ms: number,
  轮询ms: number,
): Promise<boolean> {
  const 截止 = Date.now() + 超时ms;
  while (Date.now() < 截止) {
    if (await 条件()) return true;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 轮询ms));
  }
  return await 条件();
}

function 写报告(报告: Record<string, unknown>): void {
  writeFileSync(resolve(reportDir, "report.json"), JSON.stringify(报告, null, 2), "utf8");
  const 断言 = 报告["断言"] as Record<string, unknown>;
  const 回复 = String(报告["bot最终回复"] ?? "");
  const 行 = (label: string, value: unknown): string => `- ${label}：${String(value)}`;
  const lines: string[] = [
    "# ai-memory 向量多跳场景 → 非对称 Freehand 实测",
    "",
    "## 方法与断言",
    "",
    "- 使用持久化 memory_nodes + 真实 createCliBot 组合根；不修改冷库结构或检索算法。",
    "- 等待同 turnId 的 TURN_SETTLED；仅汇总 speechKind=utter 的实际送达文本。",
    "- 原断言不变：最终回复必须同时包含「红色招财猫」与「底座」。",
    "",
    "## 结果",
    "",
    行("结论", 断言["通过"] === true ? "PASS" : "FAIL"),
    行("TURN_SETTLED", 断言["回合已完结"]),
    行("最终回复含「红色招财猫」", 断言["含红色招财猫"]),
    行("最终回复含「底座」", 断言["含底座"]),
    行(
      "决策重入次数",
      (报告["trace"] as { reentries?: unknown[] } | undefined)?.reentries?.length ?? 0,
    ),
    行(
      "MEMORY_RECALL 跳数",
      (报告["trace"] as { recallHops?: unknown[] } | undefined)?.recallHops?.length ?? 0,
    ),
    行("UTTER 条数", 报告["utterCount"]),
    行("ACK 条数", 报告["ackCount"]),
    行("verifiedFacts（跨轮保留窗口）条数", (报告["verifiedFacts"] as unknown[]).length),
    行("总耗时 ms", 报告["耗时ms"]),
    "",
    "## 每次重入",
    "",
    "```json",
    JSON.stringify(报告["reentries"], null, 2),
    "```",
    "",
    "## 每跳检索",
    "",
    "```json",
    JSON.stringify(报告["recallHops"], null, 2),
    "```",
    "",
    "## 最终 verifiedFacts",
    "",
    "```json",
    JSON.stringify(报告["verifiedFacts"], null, 2),
    "```",
    "",
    "## Bot 最终汇总回复（仅 UTTER）",
    "",
    "```text",
    回复,
    "```",
    "",
    "## 诊断",
    "",
    ...(报告["诊断"] as string[]).map((line) => `- ${line}`),
    "",
  ];
  writeFileSync(resolve(reportDir, "report.md"), lines.join("\n"), "utf8");
}

async function main(): Promise<void> {
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });
  const 配置备注 = 准备配置目录();
  const llm = await createModelRouter(resolve(configDir, "models.yaml"));

  const database = openChorusDatabase(dbPath);
  const memoryDb = new MemoryDatabase(database.raw);
  const coldStore = new MemoryColdStore(memoryDb, { embedClient: llm, embedTimeoutMs: 10_000 });
  const 现在 = new Date();
  for (const [index, 项] of 注入项列表.entries()) {
    const 结果 = await coldStore.archiveNode({
      sessionId,
      nodeId: `aimem-${String(index + 1).padStart(2, "0")}`,
      content: 项.内容,
      evidenceQuote: 项.内容,
      ownUtterance: 项.内容,
      contextBrief: 项.线索.join("、"),
      turnId: `seed-${String(index + 1)}`,
      createdSeq: 100 - 项.天数前,
      eventTime: new Date(现在.getTime() - 项.天数前 * 86_400_000).toISOString(),
    });
    if (!结果.accepted) throw new Error(`节点 ${String(index + 1)} 注入失败: ${结果.reason}`);
  }
  const 向量概况 = database
    .prepare("SELECT DISTINCT embedding_model AS model, embedding_dim AS dim FROM memory_nodes")
    .all() as { readonly model: string | null; readonly dim: number | null }[];
  const 冷库条数 = Number(
    (
      database
        .prepare("SELECT COUNT(*) AS cnt FROM memory_nodes WHERE session_id = ?")
        .get(sessionId) as { cnt?: number } | undefined
    )?.cnt ?? 0,
  );
  database.close();

  let 流式文本 = "";
  const errors: unknown[] = [];
  const decisions: TurnDecisionObservation[] = [];
  const bot = await createCliBot({
    configDirectory: configDir,
    dataDirectory: dataDir,
    write: (text) => {
      流式文本 += text;
      process.stdout.write(text);
    },
    onError: (error) => {
      errors.push(error);
      console.error("\n[bot error]", error instanceof Error ? error.message : error);
    },
    onTurnDecision: (observation) => decisions.push(structuredClone(observation)),
  });

  const turnId = randomUUID();
  const 请求发起时间 = performance.now();
  await bot.kernel.handleUserInput({ sessionId, turnId, userText: 用户消息, modality: "text" });
  const 等到完结 = await 等直到(
    async () => {
      const events = await bot.eventLog.replay(sessionId);
      return events.some((event) => event.type === "TURN_SETTLED" && event.turnId === turnId);
    },
    120_000,
    100,
  );

  // TURN_SETTLED 只表示前台控制面收敛；记忆侧车是独立后台职责，仍需 drain 观测。
  let 上一条事件数 = (await bot.eventLog.replay(sessionId)).length;
  const 已稳定 = await 等直到(
    async () => {
      const events = await bot.eventLog.replay(sessionId);
      const state = await bot.mindStates.get(sessionId);
      const 有新事件 = events.length !== 上一条事件数;
      上一条事件数 = events.length;
      return !有新事件 && state.workingCanvas !== undefined;
    },
    30_000,
    1_000,
  );
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 12_000));

  const events = await bot.eventLog.replay(sessionId);
  const state = await bot.mindStates.get(sessionId);
  const botSpokeEvents = events.filter(
    (event): event is Extract<DomainEvent, { type: "BOT_SPOKE" }> =>
      event.type === "BOT_SPOKE" && event.turnId === turnId,
  );
  const utterEvents = botSpokeEvents.filter((event) => (event.speechKind ?? "utter") === "utter");
  const 最终回复 = utterEvents.map((event) => event.actualSpokenText).join("\n");
  const trace = bot.kernel.getTurnTrace(sessionId, turnId);
  const 断言 = {
    含红色招财猫: 最终回复.includes("红色招财猫"),
    含底座: 最终回复.includes("底座"),
    回合已完结: 等到完结,
    派发memory_recall: decisions.some((observation) =>
      observation.decision.work.some((work) => work.kind === "MEMORY_RECALL"),
    ),
    // 原关键词断言不弱化；新增完结条件防止提前抽样造成假阳性。
    通过: 等到完结 && 最终回复.includes("红色招财猫") && 最终回复.includes("底座"),
  };
  const 耗时 = Math.round(performance.now() - 请求发起时间);
  const 诊断 = [
    `前台已完结=${等到完结}；后台画布稳定=${已稳定}；错误数=${errors.length}。`,
    `实际决策重入=${decisions.length}；recall wave=${trace?.recallHops.length ?? 0}；UTTER=${utterEvents.length}；ACK=${botSpokeEvents.length - utterEvents.length}。`,
    `流式输出总字符（含 ACK）=${Array.from(流式文本).length}；汇总 UTTER 字符=${Array.from(最终回复).length}。`,
  ];
  if (!等到完结) 诊断.push("120s 内未观察到同 turnId 的 TURN_SETTLED。");
  if (trace === undefined) 诊断.push("未读到完成回合的 TurnLatencyTrace。");

  const 报告 = {
    scenario: "lsby-lab/ai-memory agent-memory-vector.integration.ts → chorus-bot Freehand",
    sessionId,
    turnId,
    用户消息,
    config说明: 配置备注.备注,
    冷库: { path: dbPath, count: 冷库条数, embedding: 向量概况 },
    耗时ms: 耗时,
    reentries: decisions,
    recallHops: trace?.recallHops ?? [],
    trace,
    events: events.map(摘要事件),
    bot最终回复: 最终回复,
    botSpeaks: botSpokeEvents.length,
    utterCount: utterEvents.length,
    ackCount: botSpokeEvents.length - utterEvents.length,
    verifiedFacts: state.verifiedFacts,
    workingCanvasAfterTurn: state.workingCanvas?.contentMarkdown ?? null,
    stateVersion: state.stateVersion,
    errors: errors.map((error) => (error instanceof Error ? error.message : String(error))),
    断言,
    诊断,
  };
  写报告(报告);
  console.log(`\n[断言] ${JSON.stringify(断言)}`);
  console.log(`[报告] ${resolve(reportDir, "report.md")}`);
  await bot.dispose();
  if (!断言.通过) {
    console.error("FAILED: 回合未完结，或最终 UTTER 未同时满足原关键词断言");
    process.exitCode = 1;
  }
}

await main();
