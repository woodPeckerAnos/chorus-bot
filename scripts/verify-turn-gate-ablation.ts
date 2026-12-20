/** biome-ignore-all lint/style/noExcessiveLinesPerFile: 任务限定只能新增主脚本与一份夹具，CLI、隔离执行和报告生成需集中在主脚本。 */
import { createHash, randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type {
  DomainEvent,
  GateDecision,
  TurnDecisionInput,
  TurnDecisionObservation,
  TurnLatencyTrace,
  VerifiedFactSnapshot,
} from "@chorus-bot/contracts";
import { DefaultTurnDecisionGate, TURN_DECISION_GATE_SYSTEM_PROMPT } from "@chorus-bot/kernel";
import type { LlmUsage, LlmUsageEvent, ModelRouter } from "@chorus-bot/llm";
import { MemoryColdStore, MemoryDatabase } from "@chorus-bot/plugin-memory";
import { openChorusDatabase } from "@chorus-bot/store";
import { createCliBot } from "../apps/bot-cli/src/app.js";
import { createModelRouter } from "../apps/bot-cli/src/model-router.js";
import { 注入项列表 } from "./aimemory-vector-fixtures.js";
import {
  TURN_GATE_ABLATION_CASES,
  type TurnGateAblationCase,
  type TurnGateExperimentGroup,
} from "./fixtures/turn-gate-ablation-cases.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const sourceReportPath = resolve(repoRoot, "reports/aimemory-vector-bot-flow/report.json");
const sourceDatabasePath = resolve(repoRoot, "reports/aimemory-vector-bot-flow/run/data/chorus.db");
const reportDir = resolve(repoRoot, "reports/turn-gate-ablation");
const productionModelsPath = resolve(repoRoot, "config/models.yaml");
const UNRECOVERABLE = "UNRECOVERABLE_FROM_SOURCE_REPORT";

interface CliArgs {
  readonly exp: "all" | "1" | "2";
  readonly runs: number;
  readonly models?: readonly string[];
  readonly dryRun: boolean;
}

interface SourceObservation {
  readonly sessionId: string;
  readonly turnId: string;
  readonly atMs: number;
  readonly event: TurnDecisionInput["event"];
  readonly meter: TurnDecisionInput["meter"];
  readonly constraints: TurnDecisionInput["constraints"];
  readonly decision: GateDecision;
  readonly durationMs: number;
  readonly fallbackUsed: boolean;
}

interface SourceReport {
  readonly sessionId: string;
  readonly turnId: string;
  readonly 用户消息: string;
  readonly reentries: readonly SourceObservation[];
  readonly trace: TurnLatencyTrace;
  readonly events: readonly Record<string, unknown>[];
  readonly verifiedFacts: readonly string[];
}

interface SnapshotFactAudit {
  readonly factId: string;
  readonly nodeId: string;
  readonly textExact: boolean;
  readonly missingDynamicFields: readonly string[];
}

interface ReconstructedSnapshot {
  readonly input: TurnDecisionInput;
  readonly exact: boolean;
  readonly factAudits: readonly SnapshotFactAudit[];
  readonly reentry2Observation: SourceObservation;
  readonly currentTimeIsoForB1: string;
  readonly productionSnapshotHasAbsoluteCurrentTime: boolean;
}

interface RecallEmbeddingCheck {
  readonly query: string;
  readonly httpStatus: number | null;
  readonly validVectorResponse: boolean;
  readonly model: string | null;
  readonly error?: string;
}

interface EmbeddingProxy {
  current: RecallEmbeddingCheck[] | null;
  baseUrl: string;
  totalRequests: number;
  close(): Promise<void>;
}

interface Experiment1CaseResult {
  readonly caseId: string;
  readonly group: TurnGateExperimentGroup;
  status: "OK" | "ERROR";
  readonly hop1HitIds: readonly string[];
  readonly leakedInHop1: boolean;
  readonly recallHopCount: number;
  readonly hop2Triggered: boolean;
  readonly hop2Queries: readonly string[];
  readonly coreBInVerifiedFacts: boolean;
  readonly coreBInPersistentVerifiedFacts: boolean;
  readonly coreBEvidence: string;
  readonly answerMatched: boolean;
  readonly reentryCount: number;
  readonly utterCount: number;
  readonly ackCount: number;
  readonly ttftMs: number | null;
  readonly settledMs: number | null;
  readonly gateRationales: readonly string[];
  readonly finalReply: string;
  readonly settled: boolean;
  readonly settledReason: string | null;
  readonly onlineRecallVerified: boolean;
  readonly recallEmbeddingChecks: readonly RecallEmbeddingCheck[];
  readonly observedEmbeddingRequestCount: number;
  readonly persistentVerifiedFacts: readonly string[];
  readonly turnId?: string;
  readonly decisions?: readonly TurnDecisionObservation[];
  readonly recallHops?: TurnLatencyTrace["recallHops"];
  readonly trace?: TurnLatencyTrace;
  readonly errors: readonly string[];
}

interface OfflineTrial {
  readonly run: number;
  readonly status: "OK" | "ERROR";
  readonly latencyMs: number;
  readonly decision: GateDecision | null;
  readonly queries: readonly string[];
  readonly memoryRecallTriggered: boolean;
  readonly directUtterEarlyStop: boolean;
  readonly anchorHit: boolean;
  readonly timeReferenceInQueries: boolean;
  readonly timeReferenceInRationale: boolean;
  readonly fallbackUsed: boolean;
  readonly errors: readonly string[];
  readonly tokenUsage: {
    readonly totals: LlmUsage;
    readonly events: readonly LlmUsageEvent[];
  };
}

type AnchorKind = "secondary_entities" | "pinocchio_metaphor";

interface OfflineGroupResult {
  readonly groupId: string;
  readonly variable: "A" | "B" | "C";
  readonly model: string | null;
  readonly modelRole: string;
  readonly sampleMutation: string;
  readonly anchorKind: AnchorKind;
  readonly status: "COMPLETED" | "COMPLETED_WITH_ERRORS" | "DRY_RUN" | "SKIPPED_UNAVAILABLE";
  readonly statusReason?: string;
  readonly snapshot: Omit<TurnDecisionInput, "signal">;
  readonly trials: readonly OfflineTrial[];
}

interface ModelSelection {
  readonly defaultModel: string;
  readonly availableModels: readonly string[];
  readonly discoveryStatus: "OK" | "UNAVAILABLE";
  readonly discoveryDetail: string;
  readonly variableA: readonly {
    readonly groupId: string;
    readonly model: string | null;
    readonly modelRole: string;
    readonly unavailableReason?: string;
  }[];
  readonly defaultUnavailableReason?: string;
}

interface GroupSummary {
  readonly group: TurnGateExperimentGroup;
  readonly cases: number;
  readonly leaked: number;
  readonly valid: number;
  readonly hop2Rate: number | null;
  readonly coreBRate: number | null;
  readonly answerRate: number | null;
  readonly averageHops: number | null;
  readonly averageTtftMs: number | null;
  readonly averageSettledMs: number | null;
  readonly pass: boolean;
}

interface OfflineSummary {
  readonly validTrials: number;
  readonly recallRate: number | null;
  readonly anchorRate: number | null;
  readonly earlyStopRate: number | null;
  readonly averageLatencyMs: number | null;
  readonly representativeRationale: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError(`${label} 必须是对象。`);
  return value;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0)
    throw new TypeError(`${label} 必须是非空字符串。`);
  return value;
}

function requiredNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${label} 必须是有限数值。`);
  }
  return value;
}

function requiredArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${label} 必须是数组。`);
  return value;
}

function parseSourceReport(raw: unknown): SourceReport {
  const root = requiredRecord(raw, "source report");
  const reentries = requiredArray(root["reentries"], "reentries").map((item, index) => {
    const observation = requiredRecord(item, `reentries[${index}]`);
    requiredString(observation["sessionId"], `reentries[${index}].sessionId`);
    requiredString(observation["turnId"], `reentries[${index}].turnId`);
    requiredNumber(observation["atMs"], `reentries[${index}].atMs`);
    requiredRecord(observation["event"], `reentries[${index}].event`);
    requiredRecord(observation["meter"], `reentries[${index}].meter`);
    requiredRecord(observation["constraints"], `reentries[${index}].constraints`);
    requiredRecord(observation["decision"], `reentries[${index}].decision`);
    return observation as unknown as SourceObservation;
  });
  const reentry2 = reentries.find((item) => item.meter.reentryCount === 2);
  if (reentry2 === undefined) throw new Error("source report 缺少 meter.reentryCount=2 的观测。");
  if (reentry2.event.type !== "WORKER_DONE") throw new Error("Reentry #2 不是 WORKER_DONE。");
  if (reentry2.event.deltaFactIds.length !== 8) {
    throw new Error(
      `Reentry #2 预期 8 个 deltaFactIds，实际 ${reentry2.event.deltaFactIds.length}。`,
    );
  }
  const trace = requiredRecord(root["trace"], "trace");
  requiredNumber(trace["tIngress"], "trace.tIngress");
  requiredArray(trace["reentries"], "trace.reentries");
  return {
    sessionId: requiredString(root["sessionId"], "sessionId"),
    turnId: requiredString(root["turnId"], "turnId"),
    用户消息: requiredString(root["用户消息"], "用户消息"),
    reentries,
    trace: trace as unknown as TurnLatencyTrace,
    events: requiredArray(root["events"], "events").map((item, index) =>
      requiredRecord(item, `events[${index}]`),
    ),
    verifiedFacts: requiredArray(root["verifiedFacts"], "verifiedFacts").map((item, index) =>
      requiredString(item, `verifiedFacts[${index}]`),
    ),
  };
}

function parseArgs(argv: readonly string[]): CliArgs {
  let exp: CliArgs["exp"] = "all";
  let runs = 3;
  let models: string[] | undefined;
  let dryRun = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--dry-run") {
      dryRun = true;
      continue;
    }
    const match = /^--(exp|runs|models)=(.*)$/.exec(argument ?? "");
    if (match === null) throw new Error(`未知参数：${String(argument)}`);
    const [, key, value] = match;
    if (key === "exp") {
      if (value !== "all" && value !== "1" && value !== "2") {
        throw new Error("--exp 仅支持 all、1、2。");
      }
      exp = value;
    } else if (key === "runs") {
      runs = Number(value);
      if (!Number.isInteger(runs) || runs < 1 || runs > 20) {
        throw new Error("--runs 必须是 1–20 的整数。");
      }
    } else {
      models = (value ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      if (models.length < 1 || models.length > 3 || new Set(models).size !== models.length) {
        throw new Error("--models 需为 1–3 个互不重复的模型名，顺序为默认、强非推理、推理。");
      }
    }
  }
  return { exp, runs, ...(models === undefined ? {} : { models }), dryRun };
}

function validateFixtures(): void {
  if (TURN_GATE_ABLATION_CASES.length !== 6) throw new Error("实验一夹具必须恰好 6 组。");
  for (const group of ["1A", "1B"] as const) {
    if (TURN_GATE_ABLATION_CASES.filter((item) => item.group === group).length !== 3) {
      throw new Error(`${group} 必须恰好 3 组。`);
    }
  }
  const caseIds = new Set<string>();
  for (const item of TURN_GATE_ABLATION_CASES) {
    if (caseIds.has(item.caseId)) throw new Error(`重复 caseId：${item.caseId}`);
    caseIds.add(item.caseId);
    if (item.distractors.length < 4 || item.distractors.length > 6) {
      throw new Error(`${item.caseId} 干扰项必须为 4–6 条。`);
    }
    if (item.coreA.nodeId !== "core-a" || item.coreB.nodeId !== "core-b") {
      throw new Error(`${item.caseId} 核心节点必须使用 core-a/core-b。`);
    }
    if (
      item.expectedAnswerKeywords.length === 0 ||
      item.expectedAnswerKeywords.some((group) => group.length === 0)
    ) {
      throw new Error(`${item.caseId} 缺少最终答案关键词。`);
    }
    const allText = [item.coreA, item.coreB, ...item.distractors]
      .map((memory) => `${memory.content}\n${memory.contextBrief}`)
      .join("\n");
    if (/皮诺曹|匹诺曹|招财猫/.test(allText)) {
      throw new Error(`${item.caseId} 含有旧剧本实体，违反通用对照要求。`);
    }
    if (item.group === "1B" && (item.coreA.daysAgo < 10 || item.coreB.daysAgo > 2)) {
      throw new Error(`${item.caseId} 的 1B 时间梯度不符合 A=10 天前、B=2 天前。`);
    }
  }
}

function readModelsDocument(): string {
  return readFileSync(productionModelsPath, "utf8");
}

function defaultModelFromDocument(document: string): string {
  const match = /^ {2}step0_fast:\n(?: {4}[^\n]*\n)*? {4}model:\s*([^\s#]+)/m.exec(document);
  if (match?.[1] === undefined) throw new Error("models.yaml 缺少 step0_fast.model。");
  return match[1];
}

function safeError(error: unknown): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const name of ["CHORUS_LLM_API_KEY", "CHORUS_EMBED_API_KEY", "OPENAI_API_KEY"]) {
    const secret = process.env[name]?.trim();
    if (secret !== undefined && secret.length > 0)
      message = message.split(secret).join("[REDACTED]");
  }
  return message.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]").slice(0, 1500);
}

function serializableInput(input: TurnDecisionInput): Omit<TurnDecisionInput, "signal"> {
  const { signal: _signal, ...snapshot } = input;
  return structuredClone(snapshot);
}

function cloneInput(input: TurnDecisionInput): TurnDecisionInput {
  return {
    ...structuredClone(serializableInput(input)),
    signal: new AbortController().signal,
  };
}

function sourceCurrentTimeIso(source: SourceReport): string {
  const userSpoke = source.events.find((event) => event["type"] === "USER_SPOKE");
  const timestamp = requiredString(userSpoke?.["timestamp"], "USER_SPOKE.timestamp");
  const traceReentry = source.trace.reentries.find((item) => item.index === 2);
  if (traceReentry === undefined) throw new Error("trace 缺少 Reentry #2 startedAt。");
  return new Date(
    Date.parse(timestamp) + traceReentry.startedAt - source.trace.tIngress,
  ).toISOString();
}

function reconstructReentry2(source: SourceReport): ReconstructedSnapshot {
  const observation = source.reentries.find((item) => item.meter.reentryCount === 2);
  if (observation === undefined || observation.event.type !== "WORKER_DONE") {
    throw new Error("无法定位 Reentry #2 WORKER_DONE。");
  }
  if (!existsSync(sourceDatabasePath)) {
    throw new Error(`旧报告配套只读 DB 不存在：${sourceDatabasePath}`);
  }
  const database = new DatabaseSync(sourceDatabasePath, { readOnly: true });
  try {
    const factAudits: SnapshotFactAudit[] = [];
    const facts: VerifiedFactSnapshot[] = [];
    for (const factId of observation.event.deltaFactIds) {
      const nodeId = factId.replace(/^memory:/, "");
      const row = database
        .prepare(`
          SELECT node_id, content, evidence_quote, context_brief, evidence_turn_ids_json,
                 created_seq, event_time, created_at
          FROM memory_nodes WHERE session_id = ? AND node_id = ?
        `)
        .get(source.sessionId, nodeId) as Record<string, unknown> | undefined;
      if (row === undefined) throw new Error(`旧 DB 缺少节点 ${nodeId}。`);
      const fixtureIndex = Number(/^aimem-(\d+)$/.exec(nodeId)?.[1] ?? "0") - 1;
      const fixture = 注入项列表[fixtureIndex];
      const content = requiredString(row["content"], `${nodeId}.content`);
      if (fixture === undefined || fixture.内容 !== content) {
        throw new Error(`${nodeId} 的 DB 正文与原始 fixture 不一致。`);
      }
      const exactText = source.verifiedFacts.find((text) =>
        text.includes(`factId=${factId} | node=${nodeId} |`),
      );
      const createdAt = requiredString(row["created_at"], `${nodeId}.created_at`);
      let text: string;
      const missingDynamicFields: string[] = [];
      if (exactText !== undefined) {
        text = exactText;
      } else {
        missingDynamicFields.push("score", "rawCosine");
        const evidenceTurnIds = JSON.parse(
          requiredString(row["evidence_turn_ids_json"], `${nodeId}.evidence_turn_ids_json`),
        ) as unknown;
        const evidenceCount = Array.isArray(evidenceTurnIds) ? evidenceTurnIds.length : 0;
        const eventTime = row["event_time"];
        const metaParts = [
          `factId=${factId}`,
          `node=${nodeId}`,
          `createdAt=${createdAt}`,
          `createdSeq=${requiredNumber(row["created_seq"], `${nodeId}.created_seq`)}`,
          `证据=${evidenceCount}次`,
          `score=${UNRECOVERABLE}`,
          ...(typeof eventTime === "string" && eventTime.length > 0 ? [`时间=${eventTime}`] : []),
          `rawCosine=${UNRECOVERABLE}`,
        ];
        text = [
          `[冷库回忆][${metaParts.join(" | ")}] ${content}`,
          `证据原文：${requiredString(row["evidence_quote"], `${nodeId}.evidence_quote`)}`,
          ...(typeof row["context_brief"] === "string" && row["context_brief"].length > 0
            ? [`上下文：${row["context_brief"]}`]
            : []),
        ].join("\n");
      }
      facts.push({
        factId,
        text,
        workerId: observation.event.workerId,
        kind: "memory_recall",
        nodeId,
        createdAt,
        mindVersion: 1,
      });
      factAudits.push({ factId, nodeId, textExact: exactText !== undefined, missingDynamicFields });
    }
    const input: TurnDecisionInput = {
      event: structuredClone(observation.event),
      turnContext: {
        userMessage: source.用户消息,
        recentHistory: [{ role: "user", text: source.用户消息 }],
        spokenInThisTurn: [],
      },
      mindState: { verifiedFacts: facts },
      meter: structuredClone(observation.meter),
      constraints: structuredClone(observation.constraints),
      signal: new AbortController().signal,
    };
    const serialized = JSON.stringify(serializableInput(input));
    return {
      input,
      exact: factAudits.every((item) => item.textExact),
      factAudits,
      reentry2Observation: observation,
      currentTimeIsoForB1: sourceCurrentTimeIso(source),
      productionSnapshotHasAbsoluteCurrentTime: /"(?:currentTimeIso|nowIso)"/.test(serialized),
    };
  } finally {
    database.close();
  }
}

function prepareIsolatedConfig(tempRoot: string): string {
  const configDirectory = resolve(tempRoot, "config");
  cpSync(resolve(repoRoot, "config"), configDirectory, { recursive: true });
  const embedModel = process.env["CHORUS_EMBED_MODEL"]?.trim();
  if (embedModel !== undefined && embedModel.length > 0) {
    const modelsPath = resolve(configDirectory, "models.yaml");
    const original = readFileSync(modelsPath, "utf8");
    const updated = original.replace(/(  memory_embed:\n(?:    .*\n?)+)/, (block) =>
      block
        .replace(/    model: .*\n/, `    model: ${embedModel}\n`)
        .replace(/    dimensions: .*\n/, ""),
    );
    if (updated === original) throw new Error("无法在隔离 models.yaml 中覆盖 memory_embed。");
    writeFileSync(modelsPath, updated, "utf8");
  }
  return configDirectory;
}

async function waitUntil(
  predicate: () => Promise<boolean>,
  timeoutMs: number,
  intervalMs = 50,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, intervalMs));
  }
  return await predicate();
}

function normalizedAnswer(text: string): string {
  return text.toLocaleLowerCase("zh-CN").replace(/[\s*_`~]+/g, "");
}

function hasPositiveKeyword(normalizedReply: string, keyword: string): boolean {
  const normalizedKeyword = normalizedAnswer(keyword);
  let offset = 0;
  while (offset <= normalizedReply.length) {
    const index = normalizedReply.indexOf(normalizedKeyword, offset);
    if (index < 0) return false;
    const prefix = normalizedReply.slice(Math.max(0, index - 20), index);
    const negated =
      /(?:不是|并非|不再是|已注销|已出掉|已换掉|已替换|不要使用|不推荐使用|不建议使用|别用|不能用|无法使用|未迁移到|未换为|未改为|不|没)$/.test(
        prefix,
      );
    if (!negated) return true;
    offset = index + normalizedKeyword.length;
  }
  return false;
}

function answerMatches(item: TurnGateAblationCase, reply: string): boolean {
  const normalized = normalizedAnswer(reply);
  return item.expectedAnswerKeywords.every((alternatives) =>
    alternatives.some((keyword) => hasPositiveKeyword(normalized, keyword)),
  );
}

function errorCaseResult(item: TurnGateAblationCase, error: unknown): Experiment1CaseResult {
  return {
    caseId: item.caseId,
    group: item.group,
    status: "ERROR",
    hop1HitIds: [],
    leakedInHop1: false,
    recallHopCount: 0,
    hop2Triggered: false,
    hop2Queries: [],
    coreBInVerifiedFacts: false,
    coreBInPersistentVerifiedFacts: false,
    coreBEvidence: "用例基础设施错误，未计入有效样本。",
    answerMatched: false,
    reentryCount: 0,
    utterCount: 0,
    ackCount: 0,
    ttftMs: null,
    settledMs: null,
    gateRationales: [],
    finalReply: "",
    settled: false,
    settledReason: null,
    onlineRecallVerified: false,
    recallEmbeddingChecks: [],
    observedEmbeddingRequestCount: 0,
    persistentVerifiedFacts: [],
    errors: [safeError(error)],
  };
}

async function startEmbeddingProxy(upstreamBaseUrl: string): Promise<EmbeddingProxy> {
  const upstream = upstreamBaseUrl.replace(/\/+$/, "");
  const proxy: EmbeddingProxy = {
    current: null,
    baseUrl: "",
    totalRequests: 0,
    close: async () => undefined,
  };
  const server = createServer((request, response) => {
    void (async () => {
      proxy.totalRequests += 1;
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      const requestText = body.toString("utf8");
      let query: string | undefined;
      try {
        const parsed: unknown = JSON.parse(requestText);
        const candidate = isRecord(parsed) ? parsed["input"] : undefined;
        if (typeof candidate === "string") query = candidate;
        else if (
          Array.isArray(candidate) &&
          candidate.length === 1 &&
          typeof candidate[0] === "string"
        ) {
          query = candidate[0];
        }
      } catch {
        // 原样转发；无法识别 query 的请求不参与在线检索证明。
      }
      const sink = proxy.current;
      if (request.method !== "POST" || request.url !== "/embeddings") {
        response.writeHead(404).end();
        return;
      }
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value === "string" && !["host", "content-length", "connection"].includes(name)) {
          headers[name] = value;
        }
      }
      try {
        const upstreamResponse = await fetch(`${upstream}/embeddings`, {
          method: "POST",
          headers,
          body: requestText,
        });
        const responseBody = Buffer.from(await upstreamResponse.arrayBuffer());
        let validVectorResponse = upstreamResponse.ok;
        let model: string | null = null;
        try {
          const payload: unknown = JSON.parse(responseBody.toString("utf8"));
          const root = isRecord(payload) ? payload : undefined;
          model = typeof root?.["model"] === "string" ? root["model"] : null;
          const data = root?.["data"];
          validVectorResponse =
            validVectorResponse &&
            Array.isArray(data) &&
            data.length === 1 &&
            data.every(
              (entry) =>
                isRecord(entry) &&
                Array.isArray(entry["embedding"]) &&
                entry["embedding"].length > 0,
            );
        } catch {
          validVectorResponse = false;
        }
        if (sink !== null && query !== undefined) {
          sink.push({ query, httpStatus: upstreamResponse.status, validVectorResponse, model });
        }
        response.writeHead(upstreamResponse.status, {
          "content-type": upstreamResponse.headers.get("content-type") ?? "application/json",
          "content-length": String(responseBody.length),
        });
        response.end(responseBody);
      } catch (error) {
        if (sink !== null && query !== undefined) {
          sink.push({
            query,
            httpStatus: null,
            validVectorResponse: false,
            model: null,
            error: safeError(error),
          });
        }
        response.writeHead(502, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "isolated embedding proxy upstream failure" }));
      }
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
      console.error(`[embedding proxy] ${safeError(error)}`);
    });
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("本地 embedding 观测代理未获得 TCP 端口。");
  }
  proxy.baseUrl = `http://127.0.0.1:${(address as AddressInfo).port}`;
  proxy.close = async () => {
    await new Promise<void>((resolveClose, rejectClose) => {
      server.close((error) => (error === undefined ? resolveClose() : rejectClose(error)));
      server.closeAllConnections();
    });
  };
  return proxy;
}

async function runExperiment1Case(
  item: TurnGateAblationCase,
  tempRoot: string,
  configDirectory: string,
  archiveLlm: ModelRouter,
  embeddingProxy: EmbeddingProxy,
): Promise<Experiment1CaseResult> {
  const caseDirectory = resolve(tempRoot, `case-${item.caseId}`);
  const dataDirectory = resolve(caseDirectory, "data");
  mkdirSync(dataDirectory, { recursive: true });
  const sessionId = `turn-gate-${item.caseId}`;
  const database = openChorusDatabase(resolve(dataDirectory, "chorus.db"));
  const now = new Date();
  try {
    const memoryDb = new MemoryDatabase(database.raw);
    const coldStore = new MemoryColdStore(memoryDb, {
      embedClient: archiveLlm,
      embedTimeoutMs: 10_000,
    });
    for (const memory of [item.coreA, item.coreB, ...item.distractors]) {
      const result = await coldStore.archiveNode({
        sessionId,
        nodeId: memory.nodeId,
        content: memory.content,
        evidenceQuote: memory.content,
        ownUtterance: memory.content,
        contextBrief: memory.contextBrief,
        turnId: `seed-${memory.nodeId}`,
        createdSeq: 1000 - memory.daysAgo,
        eventTime: new Date(now.getTime() - memory.daysAgo * 86_400_000).toISOString(),
      });
      if (!result.accepted) throw new Error(`${memory.nodeId} archiveNode 失败：${result.reason}`);
    }
    const missingEmbeddings = database
      .prepare(
        "SELECT COUNT(*) AS count FROM memory_nodes WHERE session_id = ? AND (embedding_blob IS NULL OR embedding_model IS NULL OR embedding_dim IS NULL)",
      )
      .get(sessionId) as { count?: number } | undefined;
    if (Number(missingEmbeddings?.count ?? 0) !== 0) {
      throw new Error(`${item.caseId} 存在未写入真实 embedding 的节点，停止将其作为有效样本。`);
    }
  } finally {
    database.close();
  }

  const errors: string[] = [];
  const decisions: TurnDecisionObservation[] = [];
  const observedEmbeddingChecks: RecallEmbeddingCheck[] = [];
  let streamedText = "";
  let bot: Awaited<ReturnType<typeof createCliBot>> | undefined;
  let result: Experiment1CaseResult | undefined;
  let disposing = false;
  const turnId = randomUUID();
  embeddingProxy.current = observedEmbeddingChecks;
  const proxyRequestsAtBotStart = embeddingProxy.totalRequests;
  try {
    bot = await createCliBot({
      configDirectory,
      dataDirectory,
      write: (text) => {
        streamedText += text;
      },
      onError: (error) => {
        const message = safeError(error);
        if (disposing && message === "shutdown") return;
        errors.push(message);
      },
      onTurnDecision: (observation) => decisions.push(structuredClone(observation)),
    });
    await bot.kernel.handleUserInput({
      sessionId,
      turnId,
      userText: item.userQuestion,
      modality: "text",
    });
    const settled = await waitUntil(async () => {
      const events = await bot!.eventLog.replay(sessionId);
      return events.some((event) => event.type === "TURN_SETTLED" && event.turnId === turnId);
    }, 120_000);

    // 方法学红线：TURN_SETTLED 后立即观测，不等待记忆侧车或额外 12 秒窗口。
    const events = await bot.eventLog.replay(sessionId);
    const state = await bot.mindStates.get(sessionId);
    const trace = bot.kernel.getTurnTrace(sessionId, turnId);
    const botSpokeEvents = events.filter(
      (event): event is Extract<DomainEvent, { type: "BOT_SPOKE" }> =>
        event.type === "BOT_SPOKE" && event.turnId === turnId,
    );
    const utterEvents = botSpokeEvents.filter((event) => (event.speechKind ?? "utter") === "utter");
    const finalReply = utterEvents.map((event) => event.actualSpokenText).join("\n");
    const finalUtter = utterEvents.at(-1)?.actualSpokenText ?? "";
    const recallHops = trace?.recallHops ?? [];
    const hop1HitIds = [...(recallHops.find((hop) => hop.hop === 1)?.hitNodeIds ?? [])];
    const leakedInHop1 = hop1HitIds.includes(item.coreB.nodeId);
    const hop2Queries = recallHops.filter((hop) => hop.hop >= 2).flatMap((hop) => [...hop.queries]);
    const coreBRecalled = recallHops.some((hop) => hop.hitNodeIds?.includes(item.coreB.nodeId));
    const coreBRequired = decisions.some(
      (observation) =>
        observation.decision.speech.kind === "UTTER" &&
        observation.decision.speech.requiredFactIds.includes(`memory:${item.coreB.nodeId}`),
    );
    const coreBInPersistentVerifiedFacts = state.verifiedFacts.some((text) =>
      text.includes(`factId=memory:${item.coreB.nodeId} | node=${item.coreB.nodeId} |`),
    );
    const coreBInVerifiedFacts = coreBRecalled || coreBRequired || coreBInPersistentVerifiedFacts;
    const coreBEvidence = coreBRecalled
      ? "recallHops.hitNodeIds 证明 core-b 已投影进本轮 verifiedFacts。"
      : coreBRequired
        ? "UTTER.requiredFactIds 证明 core-b 已在本轮 verifiedFacts。"
        : coreBInPersistentVerifiedFacts
          ? "最终跨轮保留窗口含 core-b。"
          : "未观察到 core-b 入账证据。";
    const settledEvent = events.find(
      (event): event is Extract<DomainEvent, { type: "TURN_SETTLED" }> =>
        event.type === "TURN_SETTLED" && event.turnId === turnId,
    );
    if (!settled) errors.push("120s 内未观察到同 turnId 的 TURN_SETTLED。");
    if (trace === undefined) errors.push("未读取到 TurnLatencyTrace。");
    const expectedRecallQueries = decisions.flatMap((observation) =>
      observation.decision.work.flatMap((work) =>
        work.kind === "MEMORY_RECALL" ? [...work.queries] : [],
      ),
    );
    const unmatchedQueries = new Map<string, number>();
    for (const query of expectedRecallQueries) {
      unmatchedQueries.set(query, (unmatchedQueries.get(query) ?? 0) + 1);
    }
    const recallEmbeddingChecks = observedEmbeddingChecks.filter((check) => {
      const remaining = unmatchedQueries.get(check.query) ?? 0;
      if (remaining === 0) return false;
      if (remaining === 1) unmatchedQueries.delete(check.query);
      else unmatchedQueries.set(check.query, remaining - 1);
      return true;
    });
    const onlineRecallVerified =
      expectedRecallQueries.length > 0 &&
      recallEmbeddingChecks.length === expectedRecallQueries.length &&
      recallEmbeddingChecks.every((check) => check.validVectorResponse);
    if (expectedRecallQueries.length > 0 && !onlineRecallVerified) {
      errors.push("并非每个 MEMORY_RECALL query 都观测到成功且非空的在线 embedding 响应。");
    }
    if (streamedText.length > 0 && finalReply.length === 0) errors.push("存在非 UTTER 流式文本。");
    result = {
      caseId: item.caseId,
      group: item.group,
      status: "OK",
      hop1HitIds,
      leakedInHop1,
      recallHopCount: recallHops.length,
      hop2Triggered: recallHops.some((hop) => hop.hop >= 2),
      hop2Queries,
      coreBInVerifiedFacts,
      coreBInPersistentVerifiedFacts,
      coreBEvidence,
      answerMatched: answerMatches(item, finalUtter),
      reentryCount: settledEvent?.reentryCount ?? decisions.length,
      utterCount: utterEvents.length,
      ackCount: botSpokeEvents.length - utterEvents.length,
      ttftMs:
        trace?.tLlmFirstContent === undefined
          ? null
          : Math.max(0, trace.tLlmFirstContent - trace.tIngress),
      settledMs:
        trace?.tSettled === undefined ? null : Math.max(0, trace.tSettled - trace.tIngress),
      gateRationales: decisions.map(
        (observation) => `R${observation.meter.reentryCount}: ${observation.decision.rationale}`,
      ),
      finalReply,
      settled,
      settledReason: settledEvent?.reason ?? trace?.settledReason ?? null,
      onlineRecallVerified,
      recallEmbeddingChecks,
      observedEmbeddingRequestCount: embeddingProxy.totalRequests - proxyRequestsAtBotStart,
      persistentVerifiedFacts: [...state.verifiedFacts],
      turnId,
      decisions,
      recallHops,
      ...(trace === undefined ? {} : { trace }),
      errors,
    };
  } finally {
    if (bot !== undefined) {
      disposing = true;
      try {
        await bot.dispose();
      } catch (error) {
        const message = safeError(error);
        if (message !== "shutdown") errors.push(`bot.dispose: ${message}`);
      }
    }
    embeddingProxy.current = null;
  }
  if (result === undefined) throw new Error(`${item.caseId} 未生成用例结果。`);
  if (errors.length > 0) result.status = "ERROR";
  return result;
}

async function runExperiment1(
  tempRoot: string,
  configDirectory: string,
  dryRun: boolean,
): Promise<Experiment1CaseResult[]> {
  if (dryRun) return [];
  const originalEmbedBaseUrl = process.env["CHORUS_EMBED_BASE_URL"]?.trim();
  if (originalEmbedBaseUrl === undefined || originalEmbedBaseUrl.length === 0) {
    throw new Error("实验一要求 CHORUS_EMBED_BASE_URL 以核实真实在线检索。");
  }
  const embeddingProxy = await startEmbeddingProxy(originalEmbedBaseUrl);
  process.env["CHORUS_EMBED_BASE_URL"] = embeddingProxy.baseUrl;
  try {
    const archiveLlm = await createModelRouter(resolve(configDirectory, "models.yaml"));
    if (!archiveLlm.isEmbeddingConfigured()) {
      throw new Error("实验一要求真实 embedding，但 memory_embed 未配置可用密钥。");
    }
    const results: Experiment1CaseResult[] = [];
    for (const item of TURN_GATE_ABLATION_CASES) {
      console.log(`[实验一] ${item.caseId} 开始（独立临时 SQLite，等待 TURN_SETTLED）。`);
      try {
        const result = await runExperiment1Case(
          item,
          tempRoot,
          configDirectory,
          archiveLlm,
          embeddingProxy,
        );
        results.push(result);
        console.log(
          `[实验一] ${item.caseId} 完成：hops=${result.recallHopCount}, leaked=${result.leakedInHop1}, answer=${result.answerMatched}`,
        );
      } catch (error) {
        results.push(errorCaseResult(item, error));
        console.error(`[实验一] ${item.caseId} 基础设施错误：${safeError(error)}`);
      }
    }
    return results;
  } finally {
    process.env["CHORUS_EMBED_BASE_URL"] = originalEmbedBaseUrl;
    await embeddingProxy.close();
  }
}

async function discoverAvailableModels(): Promise<{
  readonly models: readonly string[];
  readonly status: "OK" | "UNAVAILABLE";
  readonly detail: string;
}> {
  const baseUrl = process.env["CHORUS_LLM_BASE_URL"]?.trim().replace(/\/+$/, "");
  const apiKey = process.env["CHORUS_LLM_API_KEY"]?.trim();
  if (
    baseUrl === undefined ||
    baseUrl.length === 0 ||
    apiKey === undefined ||
    apiKey.length === 0
  ) {
    return { models: [], status: "UNAVAILABLE", detail: "缺少 CHORUS_LLM_BASE_URL 或密钥配置。" };
  }
  try {
    const response = await fetch(`${baseUrl}/models`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok)
      return { models: [], status: "UNAVAILABLE", detail: `GET /models HTTP ${response.status}。` };
    const body: unknown = await response.json();
    const data = requiredRecord(body, "/models response")["data"];
    const models = requiredArray(data, "/models response.data")
      .map((item) => (isRecord(item) ? item["id"] : undefined))
      .filter((id): id is string => typeof id === "string" && id.length > 0);
    return { models, status: "OK", detail: "仅调用 GET /models 发现名称，未生成内容。" };
  } catch (error) {
    return { models: [], status: "UNAVAILABLE", detail: safeError(error) };
  }
}

function selectModels(
  document: string,
  discovered: Awaited<ReturnType<typeof discoverAvailableModels>>,
  cliModels: readonly string[] | undefined,
): ModelSelection {
  const defaultModel = defaultModelFromDocument(document);
  const credentialsConfigured = Boolean(process.env["CHORUS_LLM_API_KEY"]?.trim());
  const defaultUnavailableReason = credentialsConfigured
    ? undefined
    : "未配置 CHORUS_LLM_API_KEY。";
  if (cliModels !== undefined) {
    const roles = [
      "默认/快模型（CLI 覆盖）",
      "旗舰非推理模型（CLI 覆盖）",
      "推理/思考模型（CLI 覆盖）",
    ];
    return {
      defaultModel,
      availableModels: discovered.models,
      discoveryStatus: discovered.status,
      discoveryDetail: discovered.detail,
      variableA: roles.map((modelRole, index) => ({
        groupId:
          ["A_default", "A_strong_nonreasoning", "A_reasoning"][index] ?? `A_custom_${index + 1}`,
        model: cliModels[index] ?? null,
        modelRole,
        ...(cliModels[index] === undefined
          ? { unavailableReason: "--models 未提供该档位。" }
          : defaultUnavailableReason === undefined
            ? {}
            : { unavailableReason: defaultUnavailableReason }),
      })),
      ...(defaultUnavailableReason === undefined ? {} : { defaultUnavailableReason }),
    };
  }
  const available = discovered.models.length > 0 ? discovered.models : [defaultModel];
  const strongCandidates = ["deepseek-v4-pro", "deepseek-chat", "deepseek-v3", "gpt-4.1", "gpt-4o"];
  const reasoningCandidates = ["deepseek-reasoner", "deepseek-r1", "o3", "o4-mini", "gpt-5"];
  const strongModel = strongCandidates.find(
    (model) => model !== defaultModel && available.includes(model),
  );
  const reasoningModel = reasoningCandidates.find(
    (model) => model !== defaultModel && model !== strongModel && available.includes(model),
  );
  return {
    defaultModel,
    availableModels: discovered.models,
    discoveryStatus: discovered.status,
    discoveryDetail: discovered.detail,
    variableA: [
      {
        groupId: "A_default",
        model: defaultModel,
        modelRole: "生产默认 Gate 快模型",
        ...(defaultUnavailableReason === undefined
          ? {}
          : { unavailableReason: defaultUnavailableReason }),
      },
      {
        groupId: "A_strong_nonreasoning",
        model: strongModel ?? null,
        modelRole: "旗舰非推理模型",
        ...(strongModel === undefined
          ? { unavailableReason: "GET /models 未发现第二档非推理模型。" }
          : defaultUnavailableReason === undefined
            ? {}
            : { unavailableReason: defaultUnavailableReason }),
      },
      {
        groupId: "A_reasoning",
        model: reasoningModel ?? null,
        modelRole: "推理/思考模型",
        ...(reasoningModel === undefined
          ? { unavailableReason: "GET /models 未发现独立推理/思考模型；不以其他档位冒充。" }
          : defaultUnavailableReason === undefined
            ? {}
            : { unavailableReason: defaultUnavailableReason }),
      },
    ],
    ...(defaultUnavailableReason === undefined ? {} : { defaultUnavailableReason }),
  };
}

function withCurrentTime(input: TurnDecisionInput, currentTimeIso: string): TurnDecisionInput {
  const cloned = cloneInput(input);
  return {
    ...cloned,
    // TurnMeter 生产类型尚无该字段；Gate 原样展开 meter，因此此客观字段会进入动态 User Message。
    meter: { ...cloned.meter, currentTimeIso } as TurnDecisionInput["meter"],
  };
}

function withoutAimem03(input: TurnDecisionInput): TurnDecisionInput {
  const cloned = cloneInput(input);
  if (cloned.event.type !== "WORKER_DONE") throw new Error("变量 C 只支持 WORKER_DONE。");
  return {
    ...cloned,
    event: {
      ...cloned.event,
      deltaFactIds: cloned.event.deltaFactIds.filter((id) => id !== "memory:aimem-03"),
    },
    mindState: {
      verifiedFacts: cloned.mindState.verifiedFacts.filter(
        (fact) => fact.factId !== "memory:aimem-03",
      ),
    },
    meter: {
      ...cloned.meter,
      unspokenFactIds: cloned.meter.unspokenFactIds.filter((id) => id !== "memory:aimem-03"),
    },
  };
}

function allQueries(decision: GateDecision | null): string[] {
  if (decision === null) return [];
  return decision.work.flatMap((work) => (work.kind === "MEMORY_RECALL" ? [...work.queries] : []));
}

function anchorMatches(kind: AnchorKind, queries: readonly string[]): boolean {
  const text = queries.join("\n");
  return kind === "pinocchio_metaphor"
    ? /皮诺曹|匹诺曹|木偶|说谎.{0,12}鼻子|鼻子.{0,12}变长/.test(text)
    : /铁片盒|红色招财猫|招财猫|摆件/.test(text);
}

function hasTimeReference(text: string): boolean {
  return /currentTimeIso|当前时间|时间差|距今|已经过去|时效|是否仍|是否还在|最新状态|状态更新|过期|\d+\s*(?:天|日|小时|分钟)(?:前|后)/i.test(
    text,
  );
}

function emptyUsageTotals(): {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedPromptTokens: number;
} {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedPromptTokens: 0 };
}

function replaceStep0Model(document: string, model: string): string {
  const profilePattern = /(^  step0_fast:\n(?:    [^\n]*\n)*?    model:\s*)[^\n]+/m;
  if (!profilePattern.test(document)) {
    throw new Error("无法在隔离 models.yaml 中覆盖 step0_fast.model。");
  }
  return document.replace(profilePattern, (_match, prefix: string) => `${prefix}${model}`);
}

async function createOfflineRouter(
  document: string,
  model: string,
  modelIndex: number,
  tempRoot: string,
  usageContext: { current: LlmUsageEvent[] | null },
): Promise<ModelRouter> {
  const updated = replaceStep0Model(document, model);
  const modelsPath = resolve(tempRoot, `offline-models-${modelIndex}.yaml`);
  writeFileSync(modelsPath, updated, "utf8");
  const router = await createModelRouter(modelsPath);
  router.setUsageObserver((event) => usageContext.current?.push(structuredClone(event)));
  return router;
}

async function runOfflineGroup(
  definition: Omit<OfflineGroupResult, "status" | "trials"> & {
    readonly unavailableReason?: string;
  },
  runs: number,
  dryRun: boolean,
  document: string,
  tempRoot: string,
  modelIndex: number,
  usageContext: { current: LlmUsageEvent[] | null },
): Promise<OfflineGroupResult> {
  const { unavailableReason, ...base } = definition;
  if (definition.model === null || unavailableReason !== undefined) {
    return {
      ...base,
      status: "SKIPPED_UNAVAILABLE",
      statusReason: unavailableReason ?? "模型档位不可用。",
      trials: [],
    };
  }
  if (dryRun) return { ...base, status: "DRY_RUN", trials: [] };
  const router = await createOfflineRouter(
    document,
    definition.model,
    modelIndex,
    tempRoot,
    usageContext,
  );
  const trials: OfflineTrial[] = [];
  for (let run = 1; run <= runs; run += 1) {
    const usageEvents: LlmUsageEvent[] = [];
    const errors: string[] = [];
    let fallbackUsed = false;
    const gate = new DefaultTurnDecisionGate(router, {
      onFallback: (error) => {
        fallbackUsed = true;
        errors.push(`Gate fallback: ${safeError(error)}`);
      },
    });
    const startedAt = performance.now();
    let decision: GateDecision | null = null;
    let status: OfflineTrial["status"] = "OK";
    usageContext.current = usageEvents;
    try {
      decision = await gate.decide(
        cloneInput({
          ...definition.snapshot,
          signal: new AbortController().signal,
        }),
      );
    } catch (error) {
      status = "ERROR";
      errors.push(safeError(error));
    } finally {
      usageContext.current = null;
    }
    const latencyMs = performance.now() - startedAt;
    const queries = allQueries(decision);
    const totals = emptyUsageTotals();
    for (const event of usageEvents) {
      totals.inputTokens += event.usage.inputTokens ?? 0;
      totals.outputTokens += event.usage.outputTokens ?? 0;
      totals.totalTokens += event.usage.totalTokens ?? 0;
      totals.cachedPromptTokens += event.usage.cachedPromptTokens ?? 0;
    }
    const memoryRecallTriggered =
      decision?.work.some((work) => work.kind === "MEMORY_RECALL") ?? false;
    trials.push({
      run,
      status,
      latencyMs,
      decision,
      queries,
      memoryRecallTriggered,
      directUtterEarlyStop: decision?.speech.kind === "UTTER" && !memoryRecallTriggered,
      anchorHit: anchorMatches(definition.anchorKind, queries),
      timeReferenceInQueries: hasTimeReference(queries.join("\n")),
      timeReferenceInRationale: hasTimeReference(decision?.rationale ?? ""),
      fallbackUsed,
      errors,
      tokenUsage: { totals, events: usageEvents },
    });
    console.log(
      `[实验二] ${definition.groupId} ${run}/${runs}: recall=${memoryRecallTriggered}, anchor=${anchorMatches(definition.anchorKind, queries)}, fallback=${fallbackUsed}`,
    );
  }
  return {
    ...base,
    status: trials.some((trial) => trial.status === "ERROR" || trial.fallbackUsed)
      ? "COMPLETED_WITH_ERRORS"
      : "COMPLETED",
    trials,
  };
}

async function runExperiment2(
  source: ReconstructedSnapshot,
  selection: ModelSelection,
  runs: number,
  dryRun: boolean,
  document: string,
  tempRoot: string,
): Promise<OfflineGroupResult[]> {
  const baseline = serializableInput(source.input);
  const withTime = serializableInput(withCurrentTime(source.input, source.currentTimeIsoForB1));
  const without03 = serializableInput(withoutAimem03(source.input));
  const definitions: (Omit<OfflineGroupResult, "status" | "trials"> & {
    readonly unavailableReason?: string;
  })[] = [
    ...selection.variableA.map((item) => ({
      groupId: item.groupId,
      variable: "A" as const,
      model: item.model,
      modelRole: item.modelRole,
      sampleMutation: "Reentry #2 可恢复快照原样；System Prompt 不变。",
      anchorKind: "secondary_entities" as const,
      snapshot: baseline,
      ...(item.unavailableReason === undefined
        ? {}
        : { unavailableReason: item.unavailableReason }),
    })),
    {
      groupId: "B0_baseline",
      variable: "B",
      model: selection.defaultModel,
      modelRole: "生产默认 Gate 模型",
      sampleMutation: "原样 Reentry #2 可恢复快照。",
      anchorKind: "secondary_entities",
      snapshot: baseline,
      ...(selection.defaultUnavailableReason === undefined
        ? {}
        : { unavailableReason: selection.defaultUnavailableReason }),
    },
    {
      groupId: "B1_with_current_time",
      variable: "B",
      model: selection.defaultModel,
      modelRole: "生产默认 Gate 模型",
      sampleMutation: `仅 meter.currentTimeIso=${source.currentTimeIsoForB1}；System Prompt 不变。`,
      anchorKind: "secondary_entities",
      snapshot: withTime,
      ...(selection.defaultUnavailableReason === undefined
        ? {}
        : { unavailableReason: selection.defaultUnavailableReason }),
    },
    {
      groupId: "C_without_aimem03",
      variable: "C",
      model: selection.defaultModel,
      modelRole: "生产默认 Gate 模型",
      sampleMutation: "从 verifiedFacts、deltaFactIds、unspokenFactIds 移除 aimem-03。",
      anchorKind: "pinocchio_metaphor",
      snapshot: without03,
      ...(selection.defaultUnavailableReason === undefined
        ? {}
        : { unavailableReason: selection.defaultUnavailableReason }),
    },
  ];
  const usageContext: { current: LlmUsageEvent[] | null } = { current: null };
  const results: OfflineGroupResult[] = [];
  for (const [index, definition] of definitions.entries()) {
    results.push(
      await runOfflineGroup(definition, runs, dryRun, document, tempRoot, index, usageContext),
    );
  }
  return results;
}

function average(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

function summarizeExperiment1Group(
  group: TurnGateExperimentGroup,
  results: readonly Experiment1CaseResult[],
): GroupSummary {
  const cases = results.filter((item) => item.group === group);
  const validCases = cases.filter(
    (item) =>
      !item.leakedInHop1 &&
      item.settled &&
      item.settledReason === "COMPLETED" &&
      item.status === "OK" &&
      item.errors.length === 0 &&
      item.onlineRecallVerified &&
      item.hop1HitIds.includes("core-a") &&
      item.decisions !== undefined &&
      item.decisions.every((observation) => !observation.fallbackUsed),
  );
  const hop2Rate = ratio(validCases.filter((item) => item.hop2Triggered).length, validCases.length);
  const coreBRate = ratio(
    validCases.filter((item) => item.coreBInVerifiedFacts).length,
    validCases.length,
  );
  const answerRate = ratio(
    validCases.filter((item) => item.answerMatched).length,
    validCases.length,
  );
  return {
    group,
    cases: cases.length,
    leaked: cases.filter((item) => item.leakedInHop1).length,
    valid: validCases.length,
    hop2Rate,
    coreBRate,
    answerRate,
    averageHops: average(validCases.map((item) => item.recallHopCount)),
    averageTtftMs: average(
      validCases.flatMap((item) => (item.ttftMs === null ? [] : [item.ttftMs])),
    ),
    averageSettledMs: average(
      validCases.flatMap((item) => (item.settledMs === null ? [] : [item.settledMs])),
    ),
    pass: validCases.length > 0 && hop2Rate === 1 && coreBRate === 1 && answerRate === 1,
  };
}

function summarizeOfflineGroup(group: OfflineGroupResult): OfflineSummary {
  const valid = group.trials.filter((trial) => trial.status === "OK" && !trial.fallbackUsed);
  const representative =
    valid.find((trial) => trial.memoryRecallTriggered)?.decision?.rationale ??
    valid[0]?.decision?.rationale ??
    group.trials[0]?.errors[0] ??
    group.statusReason ??
    "—";
  return {
    validTrials: valid.length,
    recallRate: ratio(valid.filter((trial) => trial.memoryRecallTriggered).length, valid.length),
    anchorRate: ratio(valid.filter((trial) => trial.anchorHit).length, valid.length),
    earlyStopRate: ratio(valid.filter((trial) => trial.directUtterEarlyStop).length, valid.length),
    averageLatencyMs: average(valid.map((trial) => trial.latencyMs)),
    representativeRationale: representative,
  };
}

function formatRate(value: number | null): string {
  return value === null ? "N/A" : `${(value * 100).toFixed(1)}%`;
}

function formatNumber(value: number | null, digits = 0): string {
  return value === null ? "N/A" : value.toFixed(digits);
}

function md(value: unknown, maxLength = 180): string {
  const text = String(value ?? "—")
    .replace(/\|/g, "\\|")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(text).length > maxLength
    ? `${Array.from(text)
        .slice(0, maxLength - 1)
        .join("")}…`
    : text;
}

function markdownTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

function table1(results: readonly Experiment1CaseResult[], dryRun: boolean): string {
  if (dryRun) {
    return markdownTable(
      [
        "分组",
        "用例数",
        "首跳直出泄漏数(leakedInHop1)",
        "有效多跳样本数",
        "二跳触发率",
        "核心B入账率",
        "最终答对率",
        "平均跳数",
        "平均TTFT(ms)",
        "平均Settled(ms)",
      ],
      (["1A", "1B"] as const).map((group) => [
        group,
        "3",
        "DRY_RUN",
        "—",
        "—",
        "—",
        "—",
        "—",
        "—",
        "—",
      ]),
    );
  }
  return markdownTable(
    [
      "分组",
      "用例数",
      "首跳直出泄漏数(leakedInHop1)",
      "有效多跳样本数",
      "二跳触发率",
      "核心B入账率",
      "最终答对率",
      "平均跳数",
      "平均TTFT(ms)",
      "平均Settled(ms)",
    ],
    (["1A", "1B"] as const).map((group) => {
      const summary = summarizeExperiment1Group(group, results);
      return [
        group,
        String(summary.cases),
        String(summary.leaked),
        String(summary.valid),
        formatRate(summary.hop2Rate),
        formatRate(summary.coreBRate),
        formatRate(summary.answerRate),
        formatNumber(summary.averageHops, 2),
        formatNumber(summary.averageTtftMs),
        formatNumber(summary.averageSettledMs),
      ];
    }),
  );
}

function table2(results: readonly Experiment1CaseResult[], dryRun: boolean): string {
  const rows = dryRun
    ? TURN_GATE_ABLATION_CASES.map((item) => [
        item.caseId,
        item.group,
        "—",
        "—",
        "—",
        "—",
        "—",
        "—",
        "DRY_RUN",
      ])
    : results.map((item) => [
        item.caseId,
        item.group,
        item.leakedInHop1 ? "是" : "否",
        String(item.recallHopCount),
        md(item.hop2Queries.join("；") || "—"),
        item.coreBInVerifiedFacts ? "是" : "否",
        item.answerMatched ? "是" : "否",
        formatNumber(item.settledMs),
        md(
          [...item.gateRationales, ...item.errors.map((error) => `ERROR: ${error}`)].join(" | ") ||
            "—",
        ),
      ]);
  return markdownTable(
    [
      "CaseID",
      "分组",
      "leakedInHop1",
      "跳数",
      "二跳Queries",
      "核心B命中",
      "答对",
      "Settled(ms)",
      "Gate关键Rationale",
    ],
    rows,
  );
}

function table3(groups: readonly OfflineGroupResult[], runs: number, dryRun: boolean): string {
  return markdownTable(
    [
      "消融组",
      "模型",
      "样本改造",
      "试验次数",
      "二跳触发率",
      "有效锚点命中率(次级实体/皮诺曹)",
      "早停率",
      "平均延迟(ms)",
      "代表性Rationale",
    ],
    groups.map((group) => {
      const summary = summarizeOfflineGroup(group);
      const count =
        group.status === "SKIPPED_UNAVAILABLE"
          ? `0（SKIPPED_UNAVAILABLE）`
          : dryRun
            ? `0/${runs}（DRY_RUN）`
            : `${group.trials.length}/${runs}（有效${summary.validTrials}）`;
      return [
        group.groupId,
        group.model ?? "—",
        md(group.sampleMutation, 100),
        count,
        formatRate(summary.recallRate),
        formatRate(summary.anchorRate),
        formatRate(summary.earlyStopRate),
        formatNumber(summary.averageLatencyMs),
        md(summary.representativeRationale),
      ];
    }),
  );
}

function strongModelPass(groups: readonly OfflineGroupResult[]): boolean | null {
  const strong = groups.find((group) => group.groupId === "A_strong_nonreasoning");
  if (
    strong === undefined ||
    strong.status === "SKIPPED_UNAVAILABLE" ||
    strong.status === "DRY_RUN"
  )
    return null;
  const summary = summarizeOfflineGroup(strong);
  if (summary.validTrials === 0 || summary.validTrials !== strong.trials.length) return null;
  return (
    summary.recallRate !== null &&
    summary.anchorRate !== null &&
    summary.recallRate >= 0.5 &&
    summary.anchorRate >= 0.5
  );
}

function table4(
  exp1: readonly Experiment1CaseResult[],
  exp2: readonly OfflineGroupResult[],
  dryRun: boolean,
  exactSnapshot: boolean,
  partialRun = false,
): string {
  if (dryRun || partialRun) {
    return markdownTable(
      ["象限", "是否命中", "实测依据", "客观归因结论"],
      [
        partialRun
          ? ["完整四象限归因", "NOT_RUN", "仅运行了部分实验，不跨缺失实验作归因。", "—"]
          : ["待实测", "DRY_RUN", "未发送内容生成请求。", "—"],
      ],
    );
  }
  const a = summarizeExperiment1Group("1A", exp1);
  const b = summarizeExperiment1Group("1B", exp1);
  const strongPass = strongModelPass(exp2);
  const exp1Complete =
    exp1.length === 6 &&
    exp1.every(
      (item) =>
        item.status === "OK" &&
        item.settled &&
        item.settledReason === "COMPLETED" &&
        item.errors.length === 0 &&
        item.onlineRecallVerified &&
        item.decisions?.every((observation) => !observation.fallbackUsed) === true,
    );
  const exp1Attributable = exp1Complete && a.valid > 0 && b.valid > 0;
  let selected = 3;
  let conclusion = "结果不属于预设三象限，或实验未完整运行；只报告实测数字，不扩大归因。";
  if (exp1Complete && (a.valid === 0 || b.valid === 0)) {
    conclusion = `至少一组没有满足 core-A 首跳、非泄漏、在线检索与正常完结前提的有效样本（1A=${a.valid}，1B=${b.valid}）；这些用例不能用于判定 Gate 二跳能力或认识论边界。`;
  }
  if (exp1Attributable && !a.pass && !b.pass) {
    selected = 0;
    conclusion = "1A 与 1B 均未通过严格门槛，数据支持 Gate 决策层普遍偏保守或改写能力不足。";
  } else if (exp1Attributable && a.pass && strongPass === true) {
    selected = 1;
    conclusion =
      "1A 通过且强模型变量 A 通过，数据支持协议健康，瓶颈更接近快模型的 Freehand 能力拐点。";
  } else if (exp1Attributable && a.pass && strongPass === false) {
    selected = 2;
    conclusion =
      "1A 通过而强模型变量 A 仍未通过，数据更支持把隐性状态覆写归入记忆写入/演化层的状态变更链，而非继续推理期 Prompt 博弈。";
  } else if (exp1Attributable && a.pass && strongPass === null) {
    conclusion =
      "1A 通过，但强模型不可用或无有效试验，无法在“能力拐点”和“认识论边界”之间作强归因。";
  }
  if (!exactSnapshot && selected !== 3)
    conclusion += " 实验二输入含显式不可恢复字段，因此该归因是近似证据，不是原快照逐字节复现。";
  const evidence = `1A PASS=${a.pass}（有效${a.valid}、二跳${formatRate(a.hop2Rate)}、答对${formatRate(a.answerRate)}）；1B PASS=${b.pass}（有效${b.valid}、二跳${formatRate(b.hop2Rate)}、答对${formatRate(b.answerRate)}）；强模型PASS=${strongPass === null ? "UNKNOWN" : strongPass}。`;
  const labels = [
    "1A FAIL + 1B FAIL",
    "1A PASS + 强模型 PASS",
    "1A PASS + 强模型 FAIL",
    "其余组合 / 证据不足",
  ];
  return markdownTable(
    ["象限", "是否命中", "实测依据", "客观归因结论"],
    labels.map((label, index) => [
      label,
      index === selected ? "是" : "否",
      index === selected ? evidence : "—",
      index === selected ? conclusion : "—",
    ]),
  );
}

function buildReportMarkdown(input: {
  readonly args: CliArgs;
  readonly source: ReconstructedSnapshot;
  readonly selection: ModelSelection;
  readonly exp1: readonly Experiment1CaseResult[];
  readonly exp2: readonly OfflineGroupResult[];
  readonly tempCleanup: boolean;
}): { readonly markdown: string; readonly coreTables: string } {
  const { args, source, selection, exp1, exp2 } = input;
  const tables = [
    table1(exp1, args.dryRun || args.exp === "2"),
    table2(exp1, args.dryRun || args.exp === "2"),
    table3(exp2, args.runs, args.dryRun || args.exp === "1"),
    table4(exp1, exp2, args.dryRun, source.exact, args.exp !== "all"),
  ];
  const exactFacts = source.factAudits.filter((item) => item.textExact).length;
  const approximateFacts = source.factAudits.filter((item) => !item.textExact);
  const b0 = exp2.find((group) => group.groupId === "B0_baseline");
  const b1 = exp2.find((group) => group.groupId === "B1_with_current_time");
  const timeReferenceLine = (group: OfflineGroupResult | undefined): string => {
    if (group === undefined) return "NOT_RUN";
    const valid = group.trials.filter((trial) => trial.status === "OK" && !trial.fallbackUsed);
    return `query ${formatRate(ratio(valid.filter((trial) => trial.timeReferenceInQueries).length, valid.length))}，rationale ${formatRate(ratio(valid.filter((trial) => trial.timeReferenceInRationale).length, valid.length))}`;
  };
  const coreTables = [
    "### 表 1：实验一分组汇总表（1A 显性缺口 vs 1B 隐性覆写）",
    tables[0],
    "### 表 2：实验一逐用例明细表",
    tables[1],
    "### 表 3：实验二离线单步消融对比表（变量 A / B / C）",
    tables[2],
    "### 表 4：四象限归因结论摘要",
    tables[3],
  ].join("\n\n");
  const markdown = [
    "# TurnDecisionGate 非侵入式验证与离线消融",
    "",
    `- 生成时间：${new Date().toISOString()}`,
    `- CLI：exp=${args.exp}，runs=${args.runs}，dryRun=${args.dryRun}。`,
    `- 生产 System Prompt SHA-256：${createHash("sha256").update(TURN_DECISION_GATE_SYSTEM_PROMPT).digest("hex")}；脚本未修改或拼接生产 System Prompt。`,
    `- 实验一：每组独立临时 chorus.db，真实 embedding + createCliBot，仅等待 TURN_SETTLED；无 12 秒后台整理窗口。隔离的本地回环代理逐 query 核验在线向量响应，不记录请求头/密钥。临时目录已清理=${input.tempCleanup}。`,
    "- 统计：首跳命中 core-b 的用例标为 leakedInHop1，并从有效多跳样本与 PASS/FAIL 中剔除。有效样本还必须首跳命中 core-a、每个检索 query 均观测到成功且非空的在线 embedding 响应、以 COMPLETED 完结且无错误/fallback。核心B入账指存在 recallHops/UTTER.requiredFactIds/最终保留窗口之一的本轮事实证据；另在 JSON 保留 final persistent 字段。",
    "",
    "## Reentry #2 完整性审计（重要限制）",
    "",
    `- 当前生产动态快照含人类可读绝对当前时间：**${source.productionSnapshotHasAbsoluteCurrentTime ? "是" : "否"}**。生产快照只有 event/turnContext/mindState/meter/constraints 五键；currentTimeIso 与 nowIso 均不存在。`,
    `- event、meter、constraints 直接取自旧报告；turnContext 可确定恢复；verifiedFacts 完整正文可精确恢复 ${exactFacts}/8。`,
    `- 原报告只保存 TurnDecisionObservation 和最终 5 条跨轮保留事实，没有保存 Reentry #2 完整输入。以下事实的历史检索 score/rawCosine 不可恢复：${approximateFacts.map((item) => item.nodeId).join("、") || "无"}。`,
    `- 因此实验二输入 exact=${source.exact}。不可恢复值使用 ${UNRECOVERABLE} 明示，绝不填造数值；实验二结论属于近似重建证据。`,
    `- B1 的 currentTimeIso=${source.currentTimeIsoForB1}，由 USER_SPOKE 绝对时间 + (trace Reentry#2 startedAt - tIngress) 对齐。`,
    "",
    "## 模型档位（仅名称，不记录密钥）",
    "",
    `- 端点模型发现：${selection.discoveryStatus}；${selection.discoveryDetail}`,
    `- GET /models：${selection.availableModels.join("、") || "不可用"}`,
    ...selection.variableA.map(
      (item) =>
        `- ${item.modelRole}：${item.model ?? "SKIPPED_UNAVAILABLE"}${item.unavailableReason === undefined ? "" : `（${item.unavailableReason}）`}`,
    ),
    "- 所有离线组都实例化生产 DefaultTurnDecisionGate，保留其 disableReasoning=true；未为应试修改推理参数。",
    "- 自动强模型选择只接受预设非推理白名单；白名单外模型必须经 --models 显式指定，否则 SKIPPED_UNAVAILABLE。",
    "",
    coreTables,
    "",
    "## 变量 B 时间引用补充指标",
    "",
    `- B0_baseline：${timeReferenceLine(b0)}`,
    `- B1_with_current_time：${timeReferenceLine(b1)}`,
    "- 时间引用正则只统计 currentTimeIso、时间差/距今、时效/最新状态及明确时长等表达；完整 query 与 rationale 见 report.json。",
    "",
    "## PASS 口径",
    "",
    "- 1A/1B PASS：至少存在一个首跳命中 core-a、非泄漏、逐 query 在线 embedding 已核实、COMPLETED 且无错误/Gate fallback 的有效样本，并且有效样本的二跳触发率、核心B入账率、最终答对率均为 100%。这是小样本严格门槛，不代表统计显著性。",
    "- 强模型变量 A PASS：全部请求试验均为有效试验，且二跳触发率与次级实体锚点命中率均至少 50%；fallback/异常试验不进入比率分母，原始次数与错误仍完整保留，存在异常时不作强模型强归因。",
    "- 最终答对只检查最后一条 UTTER：每组至少一个同义写法以非否定语境命中，比较时忽略大小写、空白与 Markdown 强调符；硬件用例同时要求回应 32B 可运行性。",
    "",
    "## 原始数据",
    "",
    "每次实验一的 Gate 观测、trace、检索 hop、最终回复，以及实验二每组的五字段输入快照、逐次 decision、queries、rationale、耗时、fallback 和 token usage 均在 report.json。",
    "",
  ].join("\n");
  return { markdown, coreTables };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const envPath = resolve(repoRoot, ".env");
  if (existsSync(envPath)) process.loadEnvFile(envPath);
  validateFixtures();
  const source = reconstructReentry2(
    parseSourceReport(JSON.parse(readFileSync(sourceReportPath, "utf8"))),
  );
  const modelsDocument = readModelsDocument();
  const discovered = await discoverAvailableModels();
  const selection = selectModels(modelsDocument, discovered, args.models);
  for (const item of selection.variableA) {
    if (item.model !== null) replaceStep0Model(modelsDocument, item.model);
  }
  mkdirSync(reportDir, { recursive: true });
  const tempRoot = mkdtempSync(resolve(tmpdir(), "chorus-turn-gate-ablation-"));
  let exp1: Experiment1CaseResult[] = [];
  let exp2: OfflineGroupResult[] = [];
  let tempCleanup = false;
  try {
    const isolatedConfig = prepareIsolatedConfig(tempRoot);
    exp1 = args.exp === "2" ? [] : await runExperiment1(tempRoot, isolatedConfig, args.dryRun);
    exp2 =
      args.exp === "1"
        ? []
        : await runExperiment2(source, selection, args.runs, args.dryRun, modelsDocument, tempRoot);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
    tempCleanup = !existsSync(tempRoot);
  }
  const tables = buildReportMarkdown({ args, source, selection, exp1, exp2, tempCleanup });
  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    cli: args,
    productionSafety: {
      productionSourceModifiedByScript: false,
      productionSystemPromptModified: false,
      productionSystemPromptSha256: createHash("sha256")
        .update(TURN_DECISION_GATE_SYSTEM_PROMPT)
        .digest("hex"),
      temporaryDataCleanup: tempCleanup,
      experiment1WaitPolicy: "TURN_SETTLED only; no 12-second sidecar drain",
      experiment1EmbeddingVerification:
        "Each Gate MEMORY_RECALL query must have a successful non-empty /embeddings response; no request headers or secrets are recorded",
    },
    modelSelection: selection,
    experiment1: {
      status: args.exp === "2" ? "NOT_RUN" : args.dryRun ? "DRY_RUN" : "COMPLETED",
      fixtures: TURN_GATE_ABLATION_CASES,
      cases: exp1,
    },
    experiment2: {
      status: args.exp === "1" ? "NOT_RUN" : args.dryRun ? "DRY_RUN" : "COMPLETED",
      sourceReportPath,
      sourceDatabasePath,
      snapshotAudit: {
        exact: source.exact,
        limitation: source.exact
          ? null
          : "旧报告未保存 Reentry #2 完整输入；aimem-01/03/08 的历史 score/rawCosine 不可恢复，使用显式 UNRECOVERABLE 标记。",
        productionSnapshotHasAbsoluteCurrentTime: source.productionSnapshotHasAbsoluteCurrentTime,
        currentTimeIsoForB1: source.currentTimeIsoForB1,
        factAudits: source.factAudits,
        originalReentry2Observation: source.reentry2Observation,
        reconstructedInput: serializableInput(source.input),
      },
      groups: exp2,
    },
  };
  writeFileSync(resolve(reportDir, "report.json"), JSON.stringify(report, null, 2), "utf8");
  writeFileSync(resolve(reportDir, "report.md"), tables.markdown, "utf8");
  console.log(`\n${tables.coreTables}`);
  console.log(`\n[报告] ${resolve(reportDir, "report.md")}`);
  console.log(`[原始数据] ${resolve(reportDir, "report.json")}`);
  console.log(`[临时数据清理] ${tempCleanup}`);
}

await main();
