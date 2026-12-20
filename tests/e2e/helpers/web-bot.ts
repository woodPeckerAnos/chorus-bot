import {
  FakeLlmClient,
  type FakeLlmClientOptions,
  type FakeStructuredHandler,
} from "@chorus-bot/llm";
import type { WebLlm } from "../../../apps/bot-web-server/src/app.js";

interface DecisionSnapshot {
  readonly event?: { readonly type?: string };
  readonly meter?: {
    readonly unspokenFactIds?: readonly string[];
    readonly utterCount?: number;
    readonly maxUtterances?: number;
    readonly ackCount?: number;
  };
}

/** 旧 Web 夹具的最小协议适配；不进入任何生产包。 */
function adaptStructuredHandler(handler: FakeStructuredHandler): FakeStructuredHandler {
  return async (request) => {
    const value = (await handler(request)) as Record<string, unknown>;
    if (request.schemaName !== "turn_decision_gate" || "speech" in value) return value;
    const snapshot = JSON.parse(request.messages[0]?.content ?? "{}") as DecisionSnapshot;
    const meter = snapshot.meter;
    if (snapshot.event?.type !== "USER_INPUT") {
      if (snapshot.event?.type === "STALL_PULSE" && (meter?.ackCount ?? 0) === 0) {
        return {
          speech: { kind: "ACK", maxChars: 40, focusHint: "等待已确认结果" },
          work: [],
          rationale: "legacy web fixture ACK",
        };
      }
      const unspoken = meter?.unspokenFactIds ?? [];
      if (unspoken.length > 0 && (meter?.utterCount ?? 0) < (meter?.maxUtterances ?? 0)) {
        return {
          speech: {
            kind: "UTTER",
            mode: (meter?.utterCount ?? 0) === 0 ? "initial" : "delta_update",
            requiredFactIds: unspoken,
          },
          work: [],
          rationale: "legacy web fixture committed facts",
        };
      }
      return { speech: { kind: "SILENT" }, work: [], rationale: "legacy web fixture settled" };
    }
    const actions = Array.isArray(value["actionsToSpawn"])
      ? (value["actionsToSpawn"] as { capId?: string; intent?: string }[])
      : [];
    const work = actions.map((action) => ({
      kind: "SPAWN_WORKER",
      capability: action.capId ?? "",
      input: { intent: action.intent ?? "" },
    }));
    const wait = work.length > 0 && value["posture"] !== "DIRECT";
    return {
      speech: wait ? { kind: "SILENT" } : { kind: "UTTER", mode: "initial", requiredFactIds: [] },
      work,
      rationale: "legacy web fixture adapted to directive protocol",
    };
  };
}

/** 组合根可注入的 LLM 测试替身；真实配置加载仍在 createWebBot 的其它测试中覆盖。 */
export function testLlm(options: FakeLlmClientOptions = {}): WebLlm {
  const fake = new FakeLlmClient({
    ...options,
    ...(options.onStructured === undefined
      ? {}
      : { onStructured: adaptStructuredHandler(options.onStructured) }),
  });
  return Object.assign(fake, {
    status: () => ({
      profiles: [],
      source: "e2e-fake",
      loadedAt: new Date().toISOString(),
      reloadError: null,
      watching: false,
    }),
    reload: async () => ({ ok: true as const, changed: false, profiles: [] }),
    dispose: () => undefined,
  });
}
