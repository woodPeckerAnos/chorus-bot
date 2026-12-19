import type { WorkerStepUpdate } from "@chorus-bot/contracts";
import { describe, expect, it } from "vitest";

import { LocalTsExecutor } from "../local-executor.js";
import { SleepMockExecutor } from "../testing.js";
import { makeSpec } from "./fixtures.js";

describe("LocalTsExecutor", () => {
  it("registers handlers, filters tools and canonicalizes progress/result ids", async () => {
    const executor = new LocalTsExecutor();
    const clues: WorkerStepUpdate[] = [];
    executor.register(
      "test-handler",
      async (input) => {
        await input.onStepClue?.({
          actionId: "forged",
          capId: "forged",
          status: "STEP_CLUE",
          summary: "working",
        });
        return {
          actionId: "forged",
          capId: "forged",
          status: "DONE",
          summary: `echo:${String(input.args["text"])}`,
        };
      },
      [
        { name: "echo", description: "Echo", inputSchema: { type: "object" } },
        { name: "secret", description: "Hidden", inputSchema: { type: "object" } },
      ],
    );
    const spec = makeSpec("local.cap");

    expect(await executor.listToolSchemas(spec)).toEqual([
      { name: "echo", description: "Echo", inputSchema: { type: "object" } },
    ]);
    const result = await executor.execute({
      actionId: "local-action",
      spec,
      toolName: "echo",
      args: { text: "hello" },
      signal: new AbortController().signal,
      onStepClue: async (update) => {
        clues.push(update);
      },
    });
    expect(clues).toEqual([
      { actionId: "local-action", capId: "local.cap", status: "STEP_CLUE", summary: "working" },
    ]);
    expect(result).toMatchObject({
      actionId: "local-action",
      capId: "local.cap",
      status: "DONE",
      summary: "echo:hello",
    });

    await expect(
      executor.execute({
        actionId: "other",
        spec,
        toolName: "secret",
        args: {},
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("allowedTools");
  });
});

describe("SleepMockExecutor", () => {
  it("exposes its actual signal and observes abort", async () => {
    const executor = new SleepMockExecutor({ delayMs: 5_000 });
    const controller = new AbortController();
    const pending = executor.execute({
      actionId: "sleep-action",
      spec: makeSpec("sleep.cap"),
      toolName: "sleep",
      args: {},
      signal: controller.signal,
    });
    expect(executor.lastSignalFor("sleep-action")).toBe(controller.signal);

    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(executor.hasObservedAbort("sleep-action")).toBe(true);
    expect(controller.signal.aborted).toBe(true);
  });

  it("supports configurable receipts without losing canonical ids", async () => {
    const executor = new SleepMockExecutor({
      delayMs: 0,
      receipt: { capId: "forged", summary: "custom", rawPayload: { ok: true } },
    });
    const update = await executor.execute({
      actionId: "sleep-action",
      spec: makeSpec("sleep.cap"),
      toolName: "sleep",
      args: {},
      signal: new AbortController().signal,
    });
    expect(update).toMatchObject({
      actionId: "sleep-action",
      capId: "sleep.cap",
      status: "DONE",
      summary: "custom",
      rawPayload: { ok: true },
    });
  });
});
