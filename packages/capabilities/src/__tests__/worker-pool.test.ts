import type {
  CapabilityExecutor,
  CapabilityManifestItem,
  WorkerStepUpdate,
} from "@chorus-bot/contracts";
import type { ArtifactStore, SaveArtifactInput } from "@chorus-bot/store";
import { describe, expect, it, vi } from "vitest";

import { DefaultResultProjector } from "../default-projector.js";
import type { CapabilityRegistry, SubmitActionInput } from "../registry.js";
import { SleepMockExecutor } from "../testing.js";
import { DefaultWorkerPool } from "../worker-pool.js";
import { flushMicrotasks, makeSpec } from "./fixtures.js";

function registryFor(spec: CapabilityManifestItem, executor: CapabilityExecutor): CapabilityRegistry {
  const projector = new DefaultResultProjector(spec);
  return {
    loadManifestFromYaml: async () => undefined,
    registerExecutor: () => undefined,
    registerProjector: () => undefined,
    registerSidecar: () => undefined,
    listRouterCards: () => [],
    hasCapability: (capId) => capId === spec.capId,
    getSpec: () => structuredClone(spec),
    getExecutor: () => executor,
    getProjector: () => projector,
    listSidecars: () => [],
  };
}

function submission(
  spec: CapabilityManifestItem,
  updates: WorkerStepUpdate[],
  actionId = "action-1",
): SubmitActionInput {
  return {
    sessionId: "session-1",
    actionId,
    capId: spec.capId,
    toolName: "sleep",
    args: {},
    onUpdate: async (update) => {
      updates.push(update);
    },
  };
}

describe("DefaultWorkerPool", () => {
  it("runs in background, forwards clues, then emits exactly one DONE and cleans active", async () => {
    const spec = makeSpec();
    const updates: WorkerStepUpdate[] = [];
    let release!: (update: WorkerStepUpdate) => void;
    const gate = new Promise<WorkerStepUpdate>((resolve) => {
      release = resolve;
    });
    const executor: CapabilityExecutor = {
      listToolSchemas: async () => [],
      execute: async (input) => {
        await input.onStepClue?.({
          actionId: "forged",
          capId: "forged",
          status: "STEP_CLUE",
          summary: "halfway",
        });
        return gate;
      },
    };
    const pool = new DefaultWorkerPool(registryFor(spec, executor));
    pool.submit(submission(spec, updates));

    await vi.waitFor(() => {
      expect(updates.map((update) => update.status)).toEqual(["STEP_CLUE"]);
    });
    expect(updates[0]).toMatchObject({ actionId: "action-1", capId: spec.capId });
    expect(pool.listActiveActions("session-1")).toEqual([
      { actionId: "action-1", capId: spec.capId },
    ]);
    expect(pool.listActiveActions("another-session")).toEqual([]);

    release({ actionId: "forged", capId: "forged", status: "DONE", summary: "finished" });
    await vi.waitFor(() => {
      expect(updates.map((update) => update.status)).toEqual(["STEP_CLUE", "DONE"]);
    });
    expect(updates.at(-1)).toMatchObject({ actionId: "action-1", capId: spec.capId });
    expect(pool.listActiveActions("session-1")).toEqual([]);
  });

  it("cancels immediately, makes abort observable and never retries it", async () => {
    const spec = makeSpec();
    spec.executionPolicy.maxRetries = 3;
    const executor = new SleepMockExecutor({ delayMs: 10_000 });
    const updates: WorkerStepUpdate[] = [];
    const pool = new DefaultWorkerPool(registryFor(spec, executor));
    pool.submit(submission(spec, updates));

    await vi.waitFor(() => {
      expect(executor.signalsFor("action-1")).toHaveLength(1);
    });
    await pool.cancel("action-1", "user changed intent");
    await pool.cancel("action-1", "duplicate cancellation");
    await flushMicrotasks();

    expect(executor.lastSignalFor("action-1")?.aborted).toBe(true);
    expect(executor.hasObservedAbort("action-1")).toBe(true);
    expect(executor.signalsFor("action-1")).toHaveLength(1);
    expect(pool.isCancelled("action-1")).toBe(true);
    expect(pool.listActiveActions("session-1")).toEqual([]);
    expect(updates.map((update) => update.status)).toEqual(["CANCELLED"]);
  });

  it("uses tombstones to suppress late clues and rejection after cancellation", async () => {
    const spec = makeSpec();
    const updates: WorkerStepUpdate[] = [];
    let lateClue: ((update: WorkerStepUpdate) => Promise<void>) | undefined;
    let rejectExecution!: (error: Error) => void;
    const executor: CapabilityExecutor = {
      listToolSchemas: async () => [],
      execute: (input) => {
        lateClue = input.onStepClue;
        return new Promise<WorkerStepUpdate>((_resolve, reject) => {
          rejectExecution = reject;
        });
      },
    };
    const pool = new DefaultWorkerPool(registryFor(spec, executor));
    pool.submit(submission(spec, updates));
    await vi.waitFor(() => expect(lateClue).toBeDefined());

    await pool.cancel("action-1", "stop now");
    await lateClue?.({
      actionId: "action-1",
      capId: spec.capId,
      status: "STEP_CLUE",
      summary: "late clue",
    });
    rejectExecution(new Error("late failure"));
    await flushMicrotasks();

    expect(updates).toEqual([
      {
        actionId: "action-1",
        capId: spec.capId,
        status: "CANCELLED",
        summary: "stop now",
        errorCode: "CANCELLED",
      },
    ]);
  });

  it("enforces timeout when executor ignores AbortSignal and suppresses its late DONE", async () => {
    const spec = makeSpec();
    spec.executionPolicy.timeoutMs = 20;
    const signals: AbortSignal[] = [];
    let completeLate!: (update: WorkerStepUpdate) => void;
    const executor: CapabilityExecutor = {
      listToolSchemas: async () => [],
      execute: ({ signal }) => {
        signals.push(signal);
        return new Promise<WorkerStepUpdate>((resolve) => {
          completeLate = resolve;
        });
      },
    };
    const updates: WorkerStepUpdate[] = [];
    const pool = new DefaultWorkerPool(registryFor(spec, executor));
    pool.submit(submission(spec, updates));

    await vi.waitFor(() => {
      expect(updates.map((update) => update.status)).toEqual(["FAILED"]);
    }, { timeout: 300 });
    expect(updates[0]).toMatchObject({ errorCode: "TIMEOUT" });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    expect(pool.listActiveActions("session-1")).toEqual([]);

    completeLate({
      actionId: "action-1",
      capId: spec.capId,
      status: "DONE",
      summary: "too late",
    });
    await flushMicrotasks();
    expect(updates.map((update) => update.status)).toEqual(["FAILED"]);
  });

  it("retries ordinary errors up to maxRetries and then fails once", async () => {
    const spec = makeSpec();
    spec.executionPolicy.maxRetries = 2;
    let calls = 0;
    const executor: CapabilityExecutor = {
      listToolSchemas: async () => [],
      execute: async () => {
        calls += 1;
        throw new Error(`failure-${calls}`);
      },
    };
    const updates: WorkerStepUpdate[] = [];
    const pool = new DefaultWorkerPool(registryFor(spec, executor));
    pool.submit(submission(spec, updates));

    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(calls).toBe(3);
    expect(updates[0]).toMatchObject({
      status: "FAILED",
      summary: "failure-3",
      errorCode: "EXECUTION_ERROR",
    });
    expect(pool.listActiveActions("session-1")).toEqual([]);
  });

  it("optionally stores artifacts and exposes their URL on DONE", async () => {
    const spec = makeSpec("artifact.cap");
    spec.projectionRule.targetSlot = "pending_sparks";
    spec.projectionRule.storeArtifact = true;
    const executor: CapabilityExecutor = {
      listToolSchemas: async () => [],
      execute: async ({ actionId, spec: currentSpec }) => ({
        actionId,
        capId: currentSpec.capId,
        status: "DONE",
        summary: "report ready",
        rawPayload: { title: "Report" },
        artifact: {
          bytes: new Uint8Array([1, 2, 3]),
          mimeType: "text/plain",
          filenameHint: "report.txt",
        },
      }),
    };
    const saved: SaveArtifactInput[] = [];
    const artifactStore: ArtifactStore = {
      save: async (input) => {
        saved.push(input);
        return { artifactId: "artifact-1", url: "/api/artifacts/artifact-1" };
      },
    };
    const updates: WorkerStepUpdate[] = [];
    const registry = registryFor(spec, executor);
    const pool = new DefaultWorkerPool(registry, { artifactStore });
    pool.submit(submission(spec, updates));

    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      sessionId: "session-1",
      mimeType: "text/plain",
      filenameHint: "report.txt",
    });
    expect(Array.from(saved[0]?.bytes ?? [])).toEqual([1, 2, 3]);
    expect(updates[0]?.artifact).toBeUndefined();
    expect(updates[0]?.rawPayload).toEqual({
      title: "Report",
      artifactId: "artifact-1",
      artifactUrl: "/api/artifacts/artifact-1",
    });
    expect(registry.getProjector(spec.capId).projectToSpark(updates[0]!)).toMatchObject({
      artifactUrl: "/api/artifacts/artifact-1",
    });
  });

  it("stores detected binary artifacts even when storeArtifact is false", async () => {
    const spec = makeSpec("image.cap");
    spec.projectionRule.targetSlot = "pending_sparks";
    spec.projectionRule.storeArtifact = false;
    const executor: CapabilityExecutor = {
      listToolSchemas: async () => [],
      execute: async ({ actionId, spec: currentSpec }) => ({
        actionId,
        capId: currentSpec.capId,
        status: "DONE",
        summary: "图片已生成",
        artifact: { bytes: new Uint8Array([137, 80, 78, 71]), mimeType: "image/png" },
      }),
    };
    const artifactStore: ArtifactStore = {
      save: async () => ({ artifactId: "artifact-2", url: "/api/artifacts/artifact-2" }),
    };
    const updates: WorkerStepUpdate[] = [];
    const pool = new DefaultWorkerPool(registryFor(spec, executor), { artifactStore });
    pool.submit(submission(spec, updates));

    await vi.waitFor(() => expect(updates).toHaveLength(1));
    // 字节只进产物存储；回执里只剩短 URL。
    expect(updates[0]?.artifact).toBeUndefined();
    expect(updates[0]?.rawPayload).toMatchObject({ artifactUrl: "/api/artifacts/artifact-2" });
  });
});
