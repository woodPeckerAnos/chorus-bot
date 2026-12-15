import type { MindState, SparkItem, StanceFrame } from "@chorus-bot/contracts";
import type { SpeechScheduler } from "../speech-gate.js";

export function makeMindState(
  overrides: Partial<MindState> = {},
): MindState {
  return {
    sessionId: "session-1",
    stateVersion: 1,
    updatedAt: "2026-12-06T08:00:00.000Z",
    emotionalState: {},
    recalledMemories: [],
    priorityDirectives: [],
    pragmaticTelemetry: [],
    verifiedFacts: [],
    pendingSparks: [],
    passthroughSlots: {},
    ...overrides,
  };
}

export function makeStance(
  overrides: Partial<StanceFrame> = {},
): StanceFrame {
  return {
    turnId: "turn-1",
    stateVersion: 1,
    posture: "DIRECT",
    holdTimeoutMs: 0,
    interruptCurrentSpeech: false,
    inflightActions: [],
    missingCapabilities: [],
    forbidClaimingIncapacity: true,
    forbidGuessingFacts: true,
    ...overrides,
  };
}

export function makeSpark(overrides: Partial<SparkItem> = {}): SparkItem {
  return {
    sparkId: "spark-1",
    capId: "cap-1",
    summary: "一条已经确认的进展",
    urgency: "IDLE_PUSH",
    createdAt: "2026-12-06T08:00:00.000Z",
    ...overrides,
  };
}

interface ScheduledCallback {
  readonly callback: () => void;
  readonly timeoutMs: number;
}

export class FakeScheduler implements SpeechScheduler {
  public readonly callbacks = new Map<number, ScheduledCallback>();
  private sequence = 0;

  public setTimeout(callback: () => void, timeoutMs: number): unknown {
    const id = ++this.sequence;
    this.callbacks.set(id, { callback, timeoutMs });
    return id;
  }

  public clearTimeout(handle: unknown): void {
    this.callbacks.delete(handle as number);
  }

  public runNext(): void {
    const first = this.callbacks.entries().next().value as
      | [number, ScheduledCallback]
      | undefined;
    if (first === undefined) {
      return;
    }
    this.callbacks.delete(first[0]);
    first[1].callback();
  }
}

export function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve = (_value: T | PromiseLike<T>): void => undefined;
  let reject = (_reason?: unknown): void => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
