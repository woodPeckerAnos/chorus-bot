import type {
  ActiveActionRef,
  BackgroundJobSnapshot,
  CapabilitiesStatusSummary,
  CapabilityHealthState,
  CapabilityInfo,
  CharacterCardListResponse,
  DiscardedUtterance,
  DomainEvent,
  ExecutiveLoopStateSnapshot,
  ExtensionsDebugSnapshot,
  InputAmbient,
  InputPart,
  LlmProfileInfo,
  ManagedCharacterCardItem,
  MindState,
  PendingInteractionRecord,
  SessionInfo,
  StanceFrame,
  ThoughtEntry,
} from "../types";

interface ErrorBody {
  error?: string;
  hint?: string;
}

function describeFailure(status: number, body: ErrorBody): string {
  const detail = body.hint !== undefined ? `${body.error}（${body.hint}）` : body.error;
  return detail ?? `请求失败：HTTP ${status}`;
}

/** 非 JSON 响应（代理 502/HTML 错误页）不应盖掉 HTTP 状态码。 */
async function readJson<T>(response: Response): Promise<T> {
  return (await response.json().catch(() => ({}))) as T;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    headers: { "content-type": "application/json" },
    ...init,
  });
  const body = (await response.json()) as T & ErrorBody;
  if (!response.ok) {
    throw new Error(describeFailure(response.status, body));
  }
  return body;
}

export interface HealthInfo {
  ok: boolean;
  llmConfigured: boolean;
  embeddingStatus?: "configured" | "literal_fallback";
  runtimeState?: "HEALTHY" | "DEGRADED_RUNTIME";
  degradedReasons?: readonly string[];
  /** 各档位实际解析到的 provider/model/端点；后端启动时已 fail-fast 校验。 */
  llm: { profiles: LlmProfileInfo[] };
  /** 能力健康摘要：总数 / 各状态计数 / 最近一次重载时间与错误。 */
  capabilities: CapabilitiesStatusSummary;
}

export function fetchHealth(): Promise<HealthInfo> {
  return request("/api/health");
}

export function fetchSessions(): Promise<{ sessions: SessionInfo[] }> {
  return request("/api/sessions");
}

export function createSession(sessionId?: string): Promise<SessionInfo> {
  return request("/api/sessions", {
    method: "POST",
    body: JSON.stringify(sessionId === undefined ? {} : { sessionId }),
  });
}

export function fetchState(sessionId: string): Promise<MindState> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/state`);
}

export function fetchEvents(sessionId: string): Promise<{
  events: DomainEvent[];
  thoughtsByUtterance?: Readonly<Record<string, ThoughtEntry>>;
  pendingThoughtsByStep?: Readonly<Record<string, ThoughtEntry>>;
  discardedUtterances?: readonly DiscardedUtterance[];
}> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/events`);
}

export function fetchWorkers(sessionId: string): Promise<{ workers: ActiveActionRef[] }> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/workers`);
}

export function fetchExecutiveSnapshot(sessionId: string): Promise<{
  executive: ExecutiveLoopStateSnapshot | null;
  jobs: BackgroundJobSnapshot[];
}> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/executive`);
}

export function fetchPendingInteractions(
  sessionId: string,
): Promise<{ interactions: PendingInteractionRecord[] }> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/interactions`);
}

export function resolveInteraction(
  sessionId: string,
  interactionId: string,
  response: unknown,
): Promise<{ ok: boolean; idempotent: boolean; status: string }> {
  return request(
    `/api/sessions/${encodeURIComponent(sessionId)}/interactions/${encodeURIComponent(interactionId)}/resolve`,
    {
      method: "POST",
      body: JSON.stringify({ response }),
    },
  );
}

export function fetchExtensionsDebug(): Promise<ExtensionsDebugSnapshot> {
  return request("/api/debug/extensions");
}

export function fetchCharacterCards(): Promise<CharacterCardListResponse> {
  return request("/api/extensions/cards");
}

export interface ActivateCardResponse {
  ok: boolean;
  activeCardId: string;
  activeCard?: ManagedCharacterCardItem;
  hotSwapped?: boolean;
  buildRef?: string;
  cards: readonly ManagedCharacterCardItem[];
}

export function activateCharacterCard(cardId: string): Promise<ActivateCardResponse> {
  return request("/api/extensions/cards/active", {
    method: "POST",
    body: JSON.stringify({ cardId }),
  });
}

export async function uploadCharacterCardFile(file: File): Promise<ActivateCardResponse> {
  const form = new FormData();
  form.append("file", file, file.name);
  const response = await fetch("/api/extensions/cards/active", {
    method: "POST",
    body: form,
  });
  const body = await readJson<ActivateCardResponse & ErrorBody>(response);
  if (!response.ok) {
    throw new Error(describeFailure(response.status, body));
  }
  return body;
}

const HEALTH_STATES: readonly CapabilityHealthState[] = ["HEALTHY", "DEGRADED", "DISABLED"];

/**
 * 能力条目归一化：探活字段是本次新增的契约，后端灰度期间可能缺省。缺省时按
 * “启用且健康”降级，让面板只依赖必然存在的字段，不因 undefined 崩溃。
 */
function normalizeCapability(cap: CapabilityInfo): CapabilityInfo {
  const enabled = cap.enabled !== false;
  const state: CapabilityHealthState = HEALTH_STATES.includes(cap.state)
    ? cap.state
    : enabled
      ? "HEALTHY"
      : "DISABLED";
  return {
    ...cap,
    state,
    enabled,
    requiredEnvVars: cap.requiredEnvVars ?? [],
    missingEnvVars: cap.missingEnvVars ?? [],
    exposedTools: cap.exposedTools ?? [],
    lastCheckedAt: cap.lastCheckedAt ?? "",
  };
}

function normalizeCapabilities(value: unknown): CapabilityInfo[] {
  return Array.isArray(value) ? (value as CapabilityInfo[]).map(normalizeCapability) : [];
}

/**
 * 发消息。两种成功状态都按 response.status 判定（202 不走 !response.ok 的抛错分支）：
 * 202 = 已进入聚合窗、turn 尚未创建；200 = 同步路径当场返回 StanceFrame。
 * 渲染一律由 SSE 驱动，这里返回的 stance 不参与界面更新。
 */
export type SendMessageResult =
  | { status: 202; messageId: string }
  | {
      status: 200;
      turnId: string;
      stance?: StanceFrame;
      state?: string;
      duplicated?: boolean;
    };

interface SendMessageBody extends ErrorBody {
  messageId?: string;
  turnId?: string;
  stance?: StanceFrame;
  state?: string;
  duplicated?: boolean;
}

export async function sendMessage(
  sessionId: string,
  text: string,
  coalesceMs: number,
  options?: {
    readonly parts?: readonly InputPart[];
    readonly ambient?: InputAmbient;
    readonly idempotencyKey?: string;
    readonly turnId?: string;
  },
): Promise<SendMessageResult> {
  const payload: Record<string, unknown> = {
    coalesceMs,
    ...(text.trim().length > 0 ? { text } : {}),
    ...(options?.parts !== undefined && options.parts.length > 0 ? { parts: options.parts } : {}),
    ...(options?.ambient !== undefined ? { ambient: options.ambient } : {}),
    ...(options?.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options?.turnId !== undefined ? { turnId: options.turnId } : {}),
  };
  const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await readJson<SendMessageBody>(response);
  if (response.status === 202) {
    return { status: 202, messageId: body.messageId ?? "" };
  }
  if (response.status === 200) {
    if (body.turnId !== undefined) {
      return {
        status: 200,
        turnId: body.turnId,
        ...(body.stance === undefined ? {} : { stance: body.stance }),
        ...(body.state === undefined ? {} : { state: body.state }),
        ...(body.duplicated === undefined ? {} : { duplicated: body.duplicated }),
      };
    }
    throw new Error("发送失败：服务端未返回 turnId（HTTP 200）");
  }
  // 400（空文本）/ 502（同步路径失败）。
  throw new Error(describeFailure(response.status, body));
}

/** 打断当前播报。actualSpokenText 是流式气泡已渲染的文本，用于后端截断对账；没有则不传。 */
export function bargeIn(sessionId: string, actualSpokenText?: string): Promise<{ ok: boolean }> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/barge-in`, {
    method: "POST",
    body: JSON.stringify(actualSpokenText === undefined ? {} : { actualSpokenText }),
  });
}

export function abortWorker(actionId: string): Promise<{ ok: boolean }> {
  return request(`/api/jobs/${encodeURIComponent(actionId)}/abort`, {
    method: "POST",
    body: "{}",
  });
}

export async function fetchCapabilities(): Promise<{ capabilities: CapabilityInfo[] }> {
  const body = await request<{ capabilities?: unknown }>("/api/capabilities");
  return { capabilities: normalizeCapabilities(body.capabilities) };
}

export interface ReloadCapabilitiesResult {
  ok: boolean;
  error?: string;
  hint?: string;
  capabilities: CapabilityInfo[];
}

/**
 * 重新探活并重载能力。422（重载失败、后端保留旧连接）不抛异常：返回 ok=false
 * 与后端回传的旧清单，由调用方刷新列表并展示 error。其他失败状态照常抛出。
 */
export async function reloadCapabilities(): Promise<ReloadCapabilitiesResult> {
  const response = await fetch("/api/capabilities/reload", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const body = await readJson<ErrorBody & { capabilities?: unknown }>(response);
  if (response.status === 200 || response.status === 422) {
    return {
      ok: response.status === 200,
      ...(body.error === undefined ? {} : { error: body.error }),
      ...(body.hint === undefined ? {} : { hint: body.hint }),
      capabilities: normalizeCapabilities(body.capabilities),
    };
  }
  throw new Error(describeFailure(response.status, body));
}
