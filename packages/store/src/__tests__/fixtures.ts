import type {
  BotSpokeEvent,
  DomainEvent,
  MindState,
  UserSpokeEvent,
} from "@chorus-bot/contracts";

let nextEventId = 1;

export function userSpoke(
  sessionId: string,
  turnId: string,
  text: string,
): UserSpokeEvent {
  return {
    eventId: `event-${nextEventId++}`,
    sessionId,
    timestamp: "2026-01-01T00:00:00.000Z",
    type: "USER_SPOKE",
    turnId,
    text,
    modality: "text",
  };
}

export function botSpoke(
  sessionId: string,
  turnId: string,
  actualSpokenText: string,
): BotSpokeEvent {
  return {
    eventId: `event-${nextEventId++}`,
    sessionId,
    timestamp: "2026-01-01T00:00:00.000Z",
    type: "BOT_SPOKE",
    turnId,
    actualSpokenText,
    wasInterrupted: false,
    consumedSparkIds: [],
  };
}

export function proactiveTrigger(sessionId: string): DomainEvent {
  return {
    eventId: `event-${nextEventId++}`,
    sessionId,
    timestamp: "2026-01-01T00:00:00.000Z",
    type: "PROACTIVE_TRIGGER",
    source: "test",
    payload: { nested: { value: 1 } },
  };
}

export function mindState(sessionId: string): MindState {
  return {
    sessionId,
    stateVersion: 0,
    updatedAt: "2026-01-01T00:00:00.000Z",
    emotionalState: { mood: "calm" },
    recalledMemories: [],
    priorityDirectives: [],
    pragmaticTelemetry: [],
    verifiedFacts: ["initial"],
    pendingSparks: [],
    passthroughSlots: {},
  };
}
