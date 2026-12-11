import type {
  ActiveActionRef,
  CapabilityInfo,
  DomainEvent,
  LlmProfileInfo,
  MindState,
  SessionInfo,
  StanceFrame,
} from "../types";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    headers: { "content-type": "application/json" },
    ...init,
  });
  const body = (await response.json()) as T & { error?: string; hint?: string };
  if (!response.ok) {
    const detail = body.hint !== undefined ? `${body.error}（${body.hint}）` : body.error;
    throw new Error(detail ?? `请求失败：HTTP ${response.status}`);
  }
  return body;
}

export interface HealthInfo {
  ok: boolean;
  llmConfigured: boolean;
  /** 各档位实际解析到的 provider/model/端点；后端启动时已 fail-fast 校验。 */
  llm: { profiles: LlmProfileInfo[] };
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

export function fetchEvents(sessionId: string): Promise<{ events: DomainEvent[] }> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/events`);
}

export function fetchWorkers(sessionId: string): Promise<{ workers: ActiveActionRef[] }> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/workers`);
}

export function sendMessage(
  sessionId: string,
  text: string,
): Promise<{ turnId: string; stance: StanceFrame }> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
    method: "POST",
    body: JSON.stringify({ text }),
  });
}

export function bargeIn(sessionId: string): Promise<{ ok: boolean }> {
  return request(`/api/sessions/${encodeURIComponent(sessionId)}/barge-in`, {
    method: "POST",
    body: "{}",
  });
}

export function abortWorker(actionId: string): Promise<{ ok: boolean }> {
  return request(`/api/workers/${encodeURIComponent(actionId)}/abort`, {
    method: "POST",
    body: "{}",
  });
}

export function fetchCapabilities(): Promise<{ capabilities: CapabilityInfo[] }> {
  return request("/api/capabilities");
}
