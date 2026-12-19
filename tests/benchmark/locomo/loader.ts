import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  LOCOMO_CATEGORY_MAP,
  type LocomoCategoryId,
  type LocomoConversationSample,
  type LocomoQaItem,
  type LocomoSession,
  type LocomoTurn,
} from "./types.js";

/**
 * 反作弊字段黑名单：LoCoMo 原始 JSON 中包含的预生成摘要与观察字段，
 * 加载器在解析入口即显式拒绝/丢弃，确保永不进入冷库、画布或全文上下文。
 */
export const FORBIDDEN_PREGENERATED_FIELDS = Object.freeze([
  "session_summary",
  "event_summary",
  "observation",
]);

export const DEFAULT_LOCOMO_DATA_PATH = "data/locomo10.json";

export class LocomoDatasetNotFoundError extends Error {
  public readonly attemptedPath: string;

  public constructor(attemptedPath: string) {
    super(buildDatasetMissingGuide(attemptedPath));
    this.name = "LocomoDatasetNotFoundError";
    this.attemptedPath = attemptedPath;
  }
}

/** 构造清晰的上游数据集获取指引，供 CLI 安全退出时打印。 */
export function buildDatasetMissingGuide(attemptedPath: string): string {
  return [
    `未找到 LoCoMo 数据集文件：${attemptedPath}`,
    "",
    "请先获取标准上游数据集 locomo10.json（snap-research/locomo）：",
    "  1. 仓库地址：https://github.com/snap-research/locomo",
    "  2. 下载命令示例：",
    "     mkdir -p data && curl -L https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json -o data/locomo10.json",
    "  3. 或通过参数/环境变量指定已有文件路径：",
    "     pnpm bench:locomo -- --data /path/to/locomo10.json --conversations 2",
    "     LOCOMO_DATA_PATH=/path/to/locomo10.json pnpm bench:locomo -- --conversations 2",
  ].join("\n");
}

/** 解析数据集路径：优先级 CLI `--data` > 环境变量 `LOCOMO_DATA_PATH` > 默认 `data/locomo10.json`。 */
export function resolveLocomoDataPath(cliDataPath?: string): string {
  const raw =
    cliDataPath?.trim() || process.env["LOCOMO_DATA_PATH"]?.trim() || DEFAULT_LOCOMO_DATA_PATH;
  return path.resolve(raw);
}

const MONTH_INDEX: Readonly<Record<string, number>> = Object.freeze({
  january: 0,
  jan: 0,
  february: 1,
  feb: 1,
  march: 2,
  mar: 2,
  april: 3,
  apr: 3,
  may: 4,
  june: 5,
  jun: 5,
  july: 6,
  jul: 6,
  august: 7,
  aug: 7,
  september: 8,
  sep: 8,
  sept: 8,
  october: 9,
  oct: 9,
  november: 10,
  nov: 10,
  december: 11,
  dec: 11,
});

/**
 * 将 LoCoMo 常见 session 时间字符串稳定解析为 ISO-8601 UTC 字符串。
 *
 * 支持格式示例：
 * - "1:56 pm on 8 May, 2023"
 * - "10:30 am on May 8, 2023"
 * - "8 May, 2023" / "May 8, 2023"
 * - 标准 ISO-8601 "2023-05-08T13:56:00Z"
 */
export function parseLocomoDateTimeToIso(raw: string): {
  readonly isoDateTime: string;
  readonly isoDate: string;
} {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { isoDateTime: "1970-01-01T00:00:00.000Z", isoDate: "1970-01-01" };
  }

  // 1) 标准 ISO 字符串直接解析。
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      const isoDateTime = parsed.toISOString();
      return { isoDateTime, isoDate: isoDateTime.slice(0, 10) };
    }
  }

  // 2) LoCoMo 最常见格式："1:56 pm on 8 May, 2023" 或 "1:56 pm on May 8, 2023"。
  const timeMatch = /(\d{1,2}):(\d{2})\s*(am|pm)/i.exec(trimmed);
  let hours = 12;
  let minutes = 0;
  if (timeMatch !== null) {
    hours = Number(timeMatch[1]);
    minutes = Number(timeMatch[2]);
    const meridiem = (timeMatch[3] ?? "").toLowerCase();
    if (meridiem === "pm" && hours < 12) hours += 12;
    if (meridiem === "am" && hours === 12) hours = 0;
  }

  // 匹配 "8 May, 2023" 或 "8 May 2023"
  const dayFirst = /\b(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})\b/.exec(trimmed);
  if (dayFirst !== null) {
    const day = Number(dayFirst[1]);
    const month = MONTH_INDEX[(dayFirst[2] ?? "").toLowerCase()];
    const year = Number(dayFirst[3]);
    if (month !== undefined && year >= 1900 && day >= 1 && day <= 31) {
      const date = new Date(Date.UTC(year, month, day, hours, minutes, 0, 0));
      const isoDateTime = date.toISOString();
      return { isoDateTime, isoDate: isoDateTime.slice(0, 10) };
    }
  }

  // 匹配 "May 8, 2023" 或 "May 8 2023"
  const monthFirst = /\b([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})\b/.exec(trimmed);
  if (monthFirst !== null) {
    const month = MONTH_INDEX[(monthFirst[1] ?? "").toLowerCase()];
    const day = Number(monthFirst[2]);
    const year = Number(monthFirst[3]);
    if (month !== undefined && year >= 1900 && day >= 1 && day <= 31) {
      const date = new Date(Date.UTC(year, month, day, hours, minutes, 0, 0));
      const isoDateTime = date.toISOString();
      return { isoDateTime, isoDate: isoDateTime.slice(0, 10) };
    }
  }

  // 3) 兜底使用原生 Date.parse（对 "on " 进行清理后再尝试）。
  const cleaned = trimmed.replace(/\bon\b/gi, " ");
  const fallback = new Date(cleaned);
  if (!Number.isNaN(fallback.getTime())) {
    const isoDateTime = fallback.toISOString();
    return { isoDateTime, isoDate: isoDateTime.slice(0, 10) };
  }

  throw new Error(`无法解析 LoCoMo Session 时间字符串: "${raw}"`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 解析并规范化 LoCoMo `evidence` 字段：
 * 原始数据中可能是 `["D1:3", "D2:4; D2:5"]` 或单个字符串，统一拆分为去重后的标准 dia_id 数组。
 */
export function normalizeEvidenceDiaIds(rawEvidence: unknown): readonly string[] {
  const rawList: string[] = [];
  if (typeof rawEvidence === "string") {
    rawList.push(rawEvidence);
  } else if (Array.isArray(rawEvidence)) {
    for (const item of rawEvidence) {
      if (typeof item === "string") {
        rawList.push(item);
      }
    }
  }

  const normalized = new Set<string>();
  for (const entry of rawList) {
    const parts = entry.split(/[;,]+/u);
    for (const part of parts) {
      const cleaned = part.trim();
      if (cleaned.length > 0) {
        normalized.add(cleaned);
      }
    }
  }
  return Object.freeze([...normalized]);
}

function normalizeOptionalAnswer(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  return text.length > 0 ? text : undefined;
}

function parseCategoryId(raw: unknown): LocomoCategoryId {
  const num = Number(raw);
  if (num === 1 || num === 2 || num === 3 || num === 4 || num === 5) {
    return num;
  }
  throw new Error(`未知的 LoCoMo QA category 编码: ${String(raw)}`);
}

/**
 * 从原始 JSON 对象解析单段 LoCoMo 对话。
 *
 * 反作弊主链路说明：
 * 仅白名单读取 `sample_id`、`conversation`（仅 `speaker_a`、`speaker_b`、`session_k`、`session_k_date_time`）与 `qa`；
 * 任何顶层或嵌套的 `session_summary`、`event_summary`、`observation` 字段均会被完全忽略，绝不流入下游。
 */
export function parseLocomoSample(
  rawSample: unknown,
  fallbackIndex: number,
): LocomoConversationSample {
  if (!isRecord(rawSample)) {
    throw new Error(`LoCoMo 样本 #${fallbackIndex} 不是合法 JSON 对象。`);
  }

  const sampleId =
    typeof rawSample["sample_id"] === "string" && rawSample["sample_id"].trim().length > 0
      ? rawSample["sample_id"].trim()
      : `conv-${fallbackIndex}`;

  const rawConv = rawSample["conversation"];
  if (!isRecord(rawConv)) {
    throw new Error(`LoCoMo 样本 ${sampleId} 缺少 conversation 对象。`);
  }

  const speakerA =
    typeof rawConv["speaker_a"] === "string" ? rawConv["speaker_a"].trim() : "SpeakerA";
  const speakerB =
    typeof rawConv["speaker_b"] === "string" ? rawConv["speaker_b"].trim() : "SpeakerB";

  // 扫描所有 session_<k> 键并按数字编号严格升序排列。
  const sessionNumbers: number[] = [];
  for (const key of Object.keys(rawConv)) {
    const match = /^session_(\d+)$/.exec(key);
    if (match !== null && Array.isArray(rawConv[key])) {
      sessionNumbers.push(Number(match[1]));
    }
  }
  sessionNumbers.sort((a, b) => a - b);

  if (sessionNumbers.length === 0) {
    throw new Error(`LoCoMo 样本 ${sampleId} 未包含任何 session_k 对话数组。`);
  }

  const sessions: LocomoSession[] = sessionNumbers.map((sessionNumber) => {
    const sessionKey = `session_${sessionNumber}`;
    const dateKey = `${sessionKey}_date_time`;
    const rawDateTime = typeof rawConv[dateKey] === "string" ? rawConv[dateKey] : "";
    const { isoDateTime, isoDate } = parseLocomoDateTimeToIso(rawDateTime);

    const rawTurns = rawConv[sessionKey] as readonly unknown[];
    const turns: LocomoTurn[] = [];
    for (let turnIdx = 0; turnIdx < rawTurns.length; turnIdx += 1) {
      const rawTurn = rawTurns[turnIdx];
      if (!isRecord(rawTurn)) continue;
      const diaId =
        typeof rawTurn["dia_id"] === "string" && rawTurn["dia_id"].trim().length > 0
          ? rawTurn["dia_id"].trim()
          : `D${sessionNumber}:${turnIdx + 1}`;
      const speaker =
        typeof rawTurn["speaker"] === "string" && rawTurn["speaker"].trim().length > 0
          ? rawTurn["speaker"].trim()
          : speakerA;
      const text = typeof rawTurn["text"] === "string" ? rawTurn["text"].trim() : "";
      const rawCaption =
        typeof rawTurn["blip_caption"] === "string" ? rawTurn["blip_caption"].trim() : "";
      turns.push(
        Object.freeze({
          diaId,
          speaker,
          text,
          ...(rawCaption.length > 0 ? { blipCaption: rawCaption } : {}),
        }),
      );
    }

    return Object.freeze({
      sessionNumber,
      sessionId: sessionKey,
      rawDateTime,
      isoDateTime,
      isoDate,
      turns: Object.freeze(turns),
    });
  });

  const rawQaList = Array.isArray(rawSample["qa"]) ? rawSample["qa"] : [];
  const qa: LocomoQaItem[] = rawQaList.map((rawItem, index) => {
    if (!isRecord(rawItem)) {
      throw new Error(`LoCoMo 样本 ${sampleId} 的 qa[${index}] 不是合法对象。`);
    }
    const question = typeof rawItem["question"] === "string" ? rawItem["question"].trim() : "";
    const categoryId = parseCategoryId(rawItem["category"]);
    const category = LOCOMO_CATEGORY_MAP[categoryId];
    const answer = normalizeOptionalAnswer(rawItem["answer"]);
    const adversarialAnswer = normalizeOptionalAnswer(rawItem["adversarial_answer"]);
    const evidence = normalizeEvidenceDiaIds(rawItem["evidence"]);

    // 特别处理 Category 5：即使数据中同时存在字段，也严格分槽存储，
    // 绝不把 adversarial_answer 填进 answer 槽位。
    return Object.freeze({
      qaId: `${sampleId}:q${index}`,
      sampleId,
      index,
      question,
      categoryId,
      category,
      ...(categoryId !== 5 && answer !== undefined ? { answer } : {}),
      ...(categoryId === 5 && answer !== undefined ? { answer } : {}),
      ...(adversarialAnswer !== undefined ? { adversarialAnswer } : {}),
      evidence,
    });
  });

  const lastSession = sessions[sessions.length - 1]!;
  return Object.freeze({
    sampleId,
    speakerA,
    speakerB,
    sessions: Object.freeze(sessions),
    qa: Object.freeze(qa),
    finalSessionIsoDateTime: lastSession.isoDateTime,
    finalSessionIsoDate: lastSession.isoDate,
  });
}

/** 从本地 JSON 文件加载完整 LoCoMo 数据集。 */
export function loadLocomoDataset(dataPath?: string): {
  readonly dataPath: string;
  readonly samples: readonly LocomoConversationSample[];
} {
  const resolvedPath = resolveLocomoDataPath(dataPath);
  if (!existsSync(resolvedPath)) {
    throw new LocomoDatasetNotFoundError(resolvedPath);
  }

  const rawText = readFileSync(resolvedPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (cause) {
    throw new Error(`解析 LoCoMo JSON 失败 (${resolvedPath}): ${String(cause)}`);
  }

  if (!Array.isArray(parsed)) {
    throw new Error(`LoCoMo 数据集顶层必须是数组 (${resolvedPath})。`);
  }

  const samples = parsed.map((item, idx) => parseLocomoSample(item, idx));
  return {
    dataPath: resolvedPath,
    samples: Object.freeze(samples),
  };
}

/**
 * 按 CLI `--conversations <N|ids>` 筛选要执行的对话子集：
 * - 纯正整数（如 "2"）：取前 N 段对话（Pilot 试跑）；
 * - 逗号分隔的 sample_id 列表（如 "conv-26,conv-30"）：按 ID 精确筛选。
 */
export function selectConversations(
  samples: readonly LocomoConversationSample[],
  selector?: string,
): readonly LocomoConversationSample[] {
  if (selector === undefined || selector.trim().length === 0) {
    return samples;
  }
  const trimmed = selector.trim();
  if (/^\d+$/.test(trimmed)) {
    const count = Math.max(1, Number(trimmed));
    return samples.slice(0, count);
  }
  const wantedIds = new Set(
    trimmed
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id.length > 0),
  );
  const selected = samples.filter((sample) => wantedIds.has(sample.sampleId));
  if (selected.length === 0) {
    const available = samples.map((s) => s.sampleId).join(", ");
    throw new Error(`未匹配到指定对话 ID (${trimmed})；可用 sample_id: ${available}`);
  }
  return selected;
}
