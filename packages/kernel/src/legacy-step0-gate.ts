import type { GateDecision, TurnDecisionGate, TurnDecisionInput } from "@chorus-bot/contracts";
import type { CapabilityRegistry } from "@chorus-bot/capabilities";
import type { Step0Router } from "./silent-kernel.js";

/**
 * @deprecated 仅供既有黄金夹具与 benchmark 的最小协议迁移；生产组合根不得使用。
 * 旧 Step0 只在新 USER_INPUT 时被调用一次，后续事件完全由台账驱动，不再产生姿态/超时。
 */
export class LegacyStep0DecisionGate implements TurnDecisionGate {
  readonly #router: Step0Router;
  readonly #registry: Pick<CapabilityRegistry, "listRouterCards" | "listUnavailableCards">;

  public constructor(
    router: Step0Router,
    registry: Pick<CapabilityRegistry, "listRouterCards" | "listUnavailableCards">,
  ) {
    this.#router = router;
    this.#registry = registry;
  }

  public async decide(input: TurnDecisionInput): Promise<GateDecision> {
    if (input.event.type === "USER_INPUT") {
      const old = await this.#router.decide({
        userText: input.event.text,
        recentTurns: input.turnContext.recentHistory,
        activeActions: [],
        routerCards: this.#registry.listRouterCards(),
        ...(this.#registry.listUnavailableCards === undefined
          ? {}
          : { unavailableCapabilities: this.#registry.listUnavailableCards() }),
        signal: input.signal,
      });
      const work: GateDecision["work"] = old.actionsToSpawn.map((action) => ({
        kind: "SPAWN_WORKER",
        capability: action.capId,
        input: { intent: action.intent },
      }));
      const waitForWork = work.length > 0 && old.posture !== "DIRECT";
      return {
        speech: waitForWork
          ? { kind: "SILENT" }
          : { kind: "UTTER", mode: "initial", requiredFactIds: [] },
        work,
        rationale: "legacy golden fixture adapted to the directive protocol",
      };
    }
    if (input.event.type === "STALL_PULSE" && input.meter.ackCount === 0) {
      return {
        speech: { kind: "ACK", maxChars: 40, focusHint: "等待已确认结果" },
        work: [],
        rationale: "legacy stall fixture adapted to ACK",
      };
    }
    if (
      input.meter.unspokenFactIds.length > 0 &&
      input.meter.utterCount < input.meter.maxUtterances
    ) {
      return {
        speech: {
          kind: "UTTER",
          mode: input.meter.utterCount === 0 ? "initial" : "delta_update",
          requiredFactIds: [...input.meter.unspokenFactIds],
        },
        work: [],
        rationale: "legacy fixture speaks committed facts",
      };
    }
    if (input.event.type === "WORKER_FAILED" && input.meter.utterCount === 0) {
      return {
        speech: { kind: "UTTER", mode: "initial", requiredFactIds: [] },
        work: [],
        rationale: "legacy fixture graceful failure",
      };
    }
    return { speech: { kind: "SILENT" }, work: [], rationale: "legacy fixture settled" };
  }
}
