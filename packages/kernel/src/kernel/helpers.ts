import { createHash } from "node:crypto";
import {
  DEFAULT_MAX_SUMMARY_CHARS,
  PriorityDirectiveSchema,
  PragmaticTelemetryItemSchema,
  WorkingCanvasProjectionSchema,
  type MindState,
  type PragmaticTelemetryItem,
  type PriorityDirective,
  type TurnWorkerRequest,
  type VerifiedFactSnapshot,
  type WorkingCanvasProjection,
} from "@chorus-bot/contracts";

/**
 * 内核模块级纯辅助函数：V2 投影解析、产物地址提取、去重与截断。
 */

export interface ParsedV2Projection {
  readonly priorityDirectives: readonly PriorityDirective[];
  readonly workingCanvas?: WorkingCanvasProjection;
  readonly pragmaticTelemetry: readonly PragmaticTelemetryItem[];
}

export function parseV2Projection(raw: unknown): ParsedV2Projection | undefined {
  if (!isRecord(raw)) return undefined;
  const priorityResult = PriorityDirectiveSchema.array().safeParse(raw["priorityDirectives"] ?? []);
  const telemetryResult = PragmaticTelemetryItemSchema.array().safeParse(
    raw["pragmaticTelemetry"] ?? [],
  );
  if (!priorityResult.success || !telemetryResult.success) return undefined;

  let workingCanvas: WorkingCanvasProjection | undefined;
  if (raw["workingCanvas"] !== undefined) {
    const canvasResult = WorkingCanvasProjectionSchema.safeParse(raw["workingCanvas"]);
    if (canvasResult.success) workingCanvas = canvasResult.data;
  }

  return {
    priorityDirectives: priorityResult.data,
    ...(workingCanvas !== undefined ? { workingCanvas } : {}),
    pragmaticTelemetry: telemetryResult.data,
  };
}

export function extractV2Projection(
  patch: Readonly<Record<string, unknown>>,
): ParsedV2Projection | undefined {
  return parseV2Projection(patch["v2Projection"]);
}

export function deduplicate(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/**
 * 从待消费的 Spark 中提取产物地址，按消费顺序去重。
 * 只保留同源 `/api/artifacts/` 与 `https:` 两类安全地址，其余一律丢弃。
 */
export function collectArtifactUrls(
  mindState: MindState,
  consumedSparkIds: readonly string[],
): readonly string[] {
  const byId = new Map(mindState.pendingSparks.map((spark) => [spark.sparkId, spark]));
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const sparkId of consumedSparkIds) {
    const url = byId.get(sparkId)?.artifactUrl?.trim();
    if (url === undefined || url.length === 0 || seen.has(url) || !isSafeArtifactUrl(url)) {
      continue;
    }
    seen.add(url);
    urls.push(url);
  }
  return urls;
}

function isSafeArtifactUrl(url: string): boolean {
  // 协议相对地址会跟随页面协议降级，不落盘。
  if (url.startsWith("//")) return false;
  if (url.startsWith("/api/artifacts/")) return true;
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

/** 失败摘要会原样进入事件日志与 MindState；按码点截断，避免长响应体撑爆上下文。 */
export function clipFact(text: string, maxChars: number = DEFAULT_MAX_SUMMARY_CHARS): string {
  const characters = Array.from(text.trim());
  return characters.length <= maxChars
    ? characters.join("")
    : `${characters.slice(0, maxChars).join("")}…（已截断）`;
}

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function factMetadata(text: string, key: "factId" | "node" | "createdAt"): string | undefined {
  const sourceKey = key === "node" ? "node" : key;
  return new RegExp(`(?:^|\\[|\\|)\\s*${sourceKey}=([^ |\\]]+)`, "u").exec(text)?.[1];
}

export function buildTurnFacts(
  request: TurnWorkerRequest,
  texts: readonly string[],
): readonly Omit<VerifiedFactSnapshot, "mindVersion">[] {
  const facts: Omit<VerifiedFactSnapshot, "mindVersion">[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    const projectedId = factMetadata(text, "factId");
    const factId =
      projectedId ??
      `fact:${createHash("sha256").update(`${request.workerId}\u0000${text}`).digest("hex").slice(0, 20)}`;
    if (seen.has(factId)) continue;
    seen.add(factId);
    const nodeId = factMetadata(text, "node");
    const createdAt = factMetadata(text, "createdAt");
    facts.push({
      factId,
      text,
      workerId: request.workerId,
      kind: request.kind,
      ...(nodeId === undefined ? {} : { nodeId }),
      ...(createdAt === undefined ? {} : { createdAt }),
    });
  }
  return facts;
}

export function extractSidecarNamespacePatch(
  sidecarId: string,
  patch: Readonly<Record<string, unknown>>,
): unknown {
  const direct = patch[sidecarId];
  if (isRecord(direct)) return direct;
  const emotionalState = patch.emotionalState;
  if (isRecord(emotionalState)) {
    const namespaced = emotionalState[sidecarId];
    if (isRecord(namespaced)) return namespaced;
  }
  return patch;
}
