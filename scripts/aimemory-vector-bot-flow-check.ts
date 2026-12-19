/**
 * 把 lsby-lab/ai-memory 的 agent-memory-vector.integration.ts 场景，通过 chorus-bot 真正的
 * bot 实例会话流程重跑：
 *
 *   1. 12 条记忆原文写入持久化的 chorus.db 冷库（memory_nodes，走 MemoryColdStore.archiveNode，含在线向量）
 *   2. 用 apps/bot-cli 的 createCliBot 组合根启动 bot 实例（DefaultSilentKernel + Step0 + 慢核规划
 *      + MemoryRecallExecutor + SpeechGate/Talker，与 `pnpm dev` 完全同一套接线）
 *   3. 把原用例的「内部思绪」当作一条用户消息，走 kernel.handleUserInput
 *   4. 等待 BOT_SPOKE，检查 bot 最终回复是否包含原断言要求的「红色招财猫」「底座」
 *
 * 注意：这里不再自己写“反思循环”，检索/路由/生成全部是 bot 自己的流程。
 */

import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DomainEvent } from "@chorus-bot/contracts";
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

/** 复制一份 config，按 .env 的 CHORUS_EMBED_MODEL 修正 memory_embed 档位。 */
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
    备注: `bot-cli 的 createModelRouter 不读 CHORUS_EMBED_MODEL；为让 memory_embed 指向 .env 指定的模型，在隔离的 config 副本里把 memory_embed.model 改成 ${embedModel} 并删掉 dimensions（原 text-embedding-3-small + 1536 维在该端点上 404）。其他档位/人设/能力清单未改。`,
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
    case "STANCE_ISSUED":
      return {
        type: event.type,
        timestamp: event.timestamp,
        turnId: event.turnId,
        posture: event.posture,
        interruptCurrentSpeech: event.interruptCurrentSpeech,
        spawnedActionIds: event.spawnedActionIds,
        cancelledActionIds: event.cancelledActionIds,
      };
    case "WORKER_UPDATE":
      return {
        type: event.type,
        timestamp: event.timestamp,
        actionId: event.actionId,
        capId: event.capId,
        status: event.status,
        summary: event.summary,
      };
    case "BOT_SPOKE":
      return {
        type: event.type,
        timestamp: event.timestamp,
        turnId: event.turnId,
        actualSpokenText: event.actualSpokenText,
        wasInterrupted: event.wasInterrupted,
        consumedSparkIds: event.consumedSparkIds,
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
    "# ai-memory 向量多跳场景 → chorus-bot bot 实例会话流程",
    "",
    "## 方法",
    "",
    "- 12 条 ai-memory 记忆原文写入持久化 chorus.db 的 memory_nodes（MemoryColdStore.archiveNode，带在线 embedding）。",
    "- 用 `apps/bot-cli` 的 `createCliBot` 组合根启动 bot 实例（与 `pnpm dev` 同一套 kernel/Step0/慢核/SpeechGate/Talker/MemorySidecar 接线）。",
    "- 把原用例的「内部思绪」作为一条普通用户消息交给 `kernel.handleUserInput`，等 `BOT_SPOKE`。",
    "- 原断言不变：bot 最终回复必须包含「红色招财猫」与「底座」。",
    "",
    "## 结果",
    "",
    行("结论", 断言["通过"] === true ? "PASS" : "FAIL"),
    行("最终回复含「红色招财猫」", 断言["含红色招财猫"]),
    行("最终回复含「底座」", 断言["含底座"]),
    行("Step0 姿态", (报告["stance"] as Record<string, unknown>)["posture"]),
    行(
      "Step0 是否派发 memory_recall",
      (断言["派发memory_recall"] as unknown) === true ? true : false,
    ),
    行("BOT_SPOKE 条数", 报告["botSpeaks"]),
    行("verifiedFacts 条数", (报告["verifiedFacts"] as unknown[]).length),
    "",
    "## 时间线（毫秒）",
    "",
    "```json",
    JSON.stringify(报告["timeline"], null, 2),
    "```",
    "",
    "## Bot 最终回复",
    "",
    "```text",
    回复,
    "```",
    "",
    "## 诊断要点",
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

  // === 1. 写入固定冷库（持久化的 chorus.db，而不是 :memory:） ===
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
  console.log(`[1/4] 冷库落盘完成：${String(冷库条数)} 条 → ${dbPath}`);
  console.log("      embedding:", JSON.stringify(向量概况));
  console.log("      config:", 配置备注.备注);

  // === 2. 启动真正的 bot 实例（与 bot-cli 的 pnpm dev 同一组合根） ===
  let 流式文本 = "";
  const errors: unknown[] = [];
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
  });

  // === 3. 走 bot 会话流程：一条用户消息 → kernel.handleUserInput ===
  const turnId = randomUUID();
  const 请求发起时间 = performance.now();
  const stance = await bot.kernel.handleUserInput({
    sessionId,
    turnId,
    userText: 用户消息,
    modality: "text",
  });
  console.log("\n[2/4] stance:", JSON.stringify(stance));
  const 等回复开始 = Date.now();

  const 出现BotSpoke = async (): Promise<boolean> => {
    const events = await bot.eventLog.replay(sessionId);
    return events.some((event) => event.type === "BOT_SPOKE" && event.turnId === turnId);
  };
  const 等到回复 = await 等直到(出现BotSpoke, 120_000, 250);
  if (!等到回复) throw new Error("120s 内没有等到 BOT_SPOKE");
  console.log(`\n[3/4] 第一声 BOT_SPOKE 等了 ${String(Date.now() - 等回复开始)} ms`);

  // 等后台记忆整理（onTurnCommitted）跑完，顺便观察 HOLD 到期后是否还会补发第二条回复。
  let 上一条事件数 = (await bot.eventLog.replay(sessionId)).length;
  const 已稳定 = await 等直到(
    async () => {
      const events = await bot.eventLog.replay(sessionId);
      const state = await bot.mindStates.get(sessionId);
      const 有新事件 = events.length !== 上一条事件数;
      if (有新事件) console.log(`    事件数 ${String(上一条事件数)} → ${String(events.length)}`);
      上一条事件数 = events.length;
      return !有新事件 && state.workingCanvas !== undefined;
    },
    30_000,
    1_000,
  );
  // 画布可能先落盘、onTurnCommitted 还在做后续整理；再给后台一点收尾时间，
  // 避免 dispose 关库时打断异步记忆写入（会报 database is not open）。
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 12_000));
  const 耗时 = Math.round(performance.now() - 请求发起时间);
  console.log(
    `    后台整理 ${已稳定 ? "已完成" : "30s 内未观察到收尾"}，总耗时 ${String(耗时)} ms`,
  );

  // === 4. 汇总与断言 ===
  const events = await bot.eventLog.replay(sessionId);
  const state = await bot.mindStates.get(sessionId);
  const botSpokeEvents = events.filter((event) => event.type === "BOT_SPOKE");
  const 最终回复 = botSpokeEvents.map((event) => event.actualSpokenText).join("\n");
  const 断言 = {
    含红色招财猫: 最终回复.includes("红色招财猫"),
    含底座: 最终回复.includes("底座"),
    派发memory_recall: stance.inflightActions.some((action) => action.capId === "memory_recall"),
    通过: 最终回复.includes("红色招财猫") && 最终回复.includes("底座"),
  };

  const 时间 = (type: string): number | undefined => {
    const event = events.find((item) => item.type === type);
    return event === undefined ? undefined : Date.parse(event.timestamp);
  };
  const 用户时间 = 时间("USER_SPOKE");
  const stance时间 = 时间("STANCE_ISSUED");
  const 首个Worker时间 = events.find((event) => event.type === "WORKER_UPDATE")?.timestamp;
  const 首个BotSpoke时间 = botSpokeEvents[0]?.timestamp;
  const timeline: Record<string, unknown> = {
    用户发言到stance毫秒:
      用户时间 !== undefined && stance时间 !== undefined ? stance时间 - 用户时间 : null,
    stance到首个worker更新毫秒:
      stance时间 !== undefined && 首个Worker时间 !== undefined
        ? Date.parse(首个Worker时间) - stance时间
        : null,
    stance到首个BOT_SPOKE毫秒:
      stance时间 !== undefined && 首个BotSpoke时间 !== undefined
        ? Date.parse(首个BotSpoke时间) - stance时间
        : null,
    holdTimeoutMs: stance.holdTimeoutMs,
  };

  const 诊断: string[] = [];
  const 首个Worker状态 = events.find((event) => event.type === "WORKER_UPDATE");
  if (
    stance.posture === "HOLD" &&
    timeline["stance到首个worker更新毫秒"] !== null &&
    (timeline["stance到首个worker更新毫秒"] as number) > stance.holdTimeoutMs
  ) {
    诊断.push(
      `HOLD 超时先于首个 worker 更新触发：holdTimeoutMs=${String(stance.holdTimeoutMs)}ms，而 stance 后 ${String(timeline["stance到首个worker更新毫秒"])}ms 才有第一条 WORKER_UPDATE；超时后 SpeechGate 用超时前的 MindState 走了 BRIDGE，后续 DONE 没有补发第二条 BOT_SPOKE。`,
    );
  }
  if (state.verifiedFacts.length > 0) {
    诊断.push(
      `MindState.verifiedFacts 最终只有 ${String(state.verifiedFacts.length)} 条（${state.verifiedFacts.map((fact) => fact.match(/node=([^ ]+)/)?.[1] ?? "?").join(", ")}），不含正确位置节点 aimem-04。`,
    );
  }
  if (首个Worker状态?.type === "WORKER_UPDATE") {
    诊断.push(`首个 memory_recall worker 返回：${首个Worker状态.summary.slice(0, 160)}`);
  }

  const 报告 = {
    scenario: "lsby-lab/ai-memory agent-memory-vector.integration.ts → chorus-bot bot 实例会话流程",
    sessionId,
    turnId,
    用户消息,
    config说明: 配置备注.备注,
    冷库: { path: dbPath, count: 冷库条数, embedding: 向量概况 },
    stance,
    timeline,
    耗时ms: 耗时,
    events: events.map(摘要事件),
    bot最终回复: 最终回复,
    botSpeaks: botSpokeEvents.length,
    verifiedFacts: state.verifiedFacts,
    workingCanvasAfterTurn: state.workingCanvas?.contentMarkdown ?? null,
    stateVersion: state.stateVersion,
    errors: errors.map((error) => (error instanceof Error ? error.message : String(error))),
    断言,
    诊断,
  };
  写报告(报告);
  console.log(`\n[4/4] 断言：${JSON.stringify(断言)}`);
  console.log(`      报告：${resolve(reportDir, "report.md")}`);

  await bot.dispose();
  if (!断言.通过) {
    console.error("FAILED: bot 最终回复未同时包含「红色招财猫」与「底座」");
    process.exitCode = 1;
  }
}

await main();
