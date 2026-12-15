import { describe, expect, it } from "vitest";

import {
  MindStateSchema,
  SparkItemSchema,
  StanceFrameSchema,
} from "../mind-state.js";

const validUpdatedAt = "2026-12-06T08:00:00.000Z";

describe("MindStateSchema", () => {
  it("fills all collection and record defaults", () => {
    const state = MindStateSchema.parse({
      sessionId: "session-1",
      stateVersion: 0,
      updatedAt: validUpdatedAt,
    });

    expect(state).toEqual({
      sessionId: "session-1",
      stateVersion: 0,
      updatedAt: validUpdatedAt,
      emotionalState: {},
      recalledMemories: [],
      priorityDirectives: [],
      pragmaticTelemetry: [],
      verifiedFacts: [],
      pendingSparks: [],
      passthroughSlots: {},
    });
  });

  it("rejects invalid versions and timestamps", () => {
    const base = {
      sessionId: "session-1",
      stateVersion: 0,
      updatedAt: validUpdatedAt,
    };

    expect(
      MindStateSchema.safeParse({ ...base, stateVersion: -1 }).success,
    ).toBe(false);
    expect(
      MindStateSchema.safeParse({ ...base, stateVersion: 0.5 }).success,
    ).toBe(false);
    expect(
      MindStateSchema.safeParse({ ...base, updatedAt: "not-a-date" }).success,
    ).toBe(false);
  });
});

describe("StanceFrameSchema", () => {
  it("fills safe expression defaults", () => {
    const stance = StanceFrameSchema.parse({
      turnId: "turn-1",
      stateVersion: 3,
      posture: "DIRECT",
    });

    expect(stance).toEqual({
      turnId: "turn-1",
      stateVersion: 3,
      posture: "DIRECT",
      holdTimeoutMs: 0,
      interruptCurrentSpeech: false,
      inflightActions: [],
      missingCapabilities: [],
      forbidClaimingIncapacity: true,
      forbidGuessingFacts: false,
    });
  });

  it("rejects unknown postures (including removed PREEMPT) and negative timeouts", () => {
    const base = { turnId: "turn-1", stateVersion: 0 };

    expect(
      StanceFrameSchema.safeParse({ ...base, posture: "UNKNOWN" }).success,
    ).toBe(false);
    // 方案 A：PREEMPT 已从姿态枚举移除，打断由 interruptCurrentSpeech 正交表达。
    expect(
      StanceFrameSchema.safeParse({ ...base, posture: "PREEMPT" }).success,
    ).toBe(false);
    expect(
      StanceFrameSchema.safeParse({
        ...base,
        posture: "HOLD",
        holdTimeoutMs: -1,
      }).success,
    ).toBe(false);
  });
});

describe("SparkItemSchema", () => {
  it("defaults urgency to OPPORTUNISTIC", () => {
    const spark = SparkItemSchema.parse({
      sparkId: "spark-1",
      capId: "cap-1",
      summary: "A verified update",
      createdAt: validUpdatedAt,
    });

    expect(spark.urgency).toBe("OPPORTUNISTIC");
  });

  it("rejects invalid urgency", () => {
    expect(
      SparkItemSchema.safeParse({
        sparkId: "spark-1",
        capId: "cap-1",
        summary: "A verified update",
        urgency: "URGENT",
        createdAt: validUpdatedAt,
      }).success,
    ).toBe(false);
  });
});
