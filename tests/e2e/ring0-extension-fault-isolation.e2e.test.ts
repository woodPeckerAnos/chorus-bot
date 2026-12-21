import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  createTurnLatencyTrace,
  EffectScope,
  runWithTurnTrace,
  type ChannelCapabilities,
  type ExtensionFaultSnapshot,
} from "@chorus-bot/contracts";
import { ExtensionSupervisor, type ExtensionProcessSpec } from "@chorus-bot/kernel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { waitUntil } from "./helpers/harness.js";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const faultyExtScript = fileURLToPath(new URL("./fixtures/faulty-extension.mjs", import.meta.url));
const ingressExtCli = path.join(repoRoot, "extensions/ingress-ux/dist/cli.js");
const styleExtCli = path.join(repoRoot, "extensions/style-pipeline/dist/cli.js");
const renderExtCli = path.join(repoRoot, "extensions/platform-render/dist/cli.js");

const PLAIN_IM_CAPABILITIES: ChannelCapabilities = {
  streamingEdit: "none",
  markdown: "plain_text",
  thinkingChannel: "drop",
  interactionUI: "numbered_text",
  maxMessageChars: 200,
  mediaInbound: ["image", "audio", "thread_log"],
};

function childProcessCount(): number {
  return process.getActiveResourcesInfo().filter((resource) => resource === "ProcessWrap").length;
}

describe("Ring 0 / Ring 2-3 外挂故障隔离、金丝雀回滚与生命周期关停 E2E", () => {
  let directory: string;
  let faultDir: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "chorus-ring0-ext-e2e-"));
    faultDir = path.join(directory, "extension-faults");
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("3. 外挂故障 Fail-Open 隔离：死循环超时 / exit(1) 崩溃 / 畸形 JSON / 洗空正文均走 Bare Fallback 且 OPEN 旁路 < 5ms", async () => {
    const modes = ["infinite_loop", "crash_exit", "malformed_json", "empty_wash"] as const;

    for (const mode of modes) {
      const rootScope = new EffectScope(`test-fault-${mode}`);
      const supervisor = new ExtensionSupervisor({
        parentScope: rootScope,
        hookTimeoutsMs: { "hook.render_egress": 80 },
        breaker: {
          consecutiveFailureThreshold: 3,
          consecutiveTimeoutThreshold: 3,
          baseOpenDurationMs: 15_000,
          maxOpenDurationMs: 120_000,
        },
      });

      try {
        await supervisor.register({
          extensionId: `ext-${mode}`,
          buildRef: `${mode}@bad`,
          command: process.execPath,
          args: [faultyExtScript],
          env: {
            FAULT_MODE: mode,
            EXT_ID: `ext-${mode}`,
            EXT_BUILD_REF: `${mode}@bad`,
            EXT_HOOK: "hook.render_egress",
          },
        });

        const trace = createTurnLatencyTrace("sess-fault", `turn-${mode}`);
        await runWithTurnTrace(trace, async () => {
          for (let attempt = 1; attempt <= 3; attempt += 1) {
            const outcome = await supervisor.invokeRenderEgress({
              sessionId: "sess-fault",
              turnId: `turn-${mode}`,
              text: "# 报告\n这是 **重要回复**。",
              capabilities: PLAIN_IM_CAPABILITIES,
            });
            expect(outcome.fallbackUsed).toBe(true);
            expect(outcome.result.text).toContain("【报告】");
            expect(outcome.result.text).toContain("重要回复");
            expect(outcome.result.text).not.toContain("**");
          }

          const snap = supervisor.snapshots()[0];
          expect(snap?.state).toBe("OPEN");

          // OPEN 状态旁路严格 < 5ms。
          const t0 = performance.now();
          const bypass = await supervisor.invokeRenderEgress({
            sessionId: "sess-fault",
            turnId: `turn-${mode}`,
            text: "**熔断旁路测试**",
            capabilities: PLAIN_IM_CAPABILITIES,
          });
          const elapsed = performance.now() - t0;
          expect(bypass.fallbackUsed).toBe(true);
          expect(bypass.result.text).toBe("熔断旁路测试");
          expect(elapsed).toBeLessThan(5);
        });

        expect(trace.extensionCalls?.length).toBe(4);
      } finally {
        await rootScope.dispose(`cleanup-${mode}`);
      }
    }
  });

  it("5. 金丝雀自动回滚：热切至故意崩溃的 v2 后自动切回 v1、封禁 v2 并落盘诊断快照", async () => {
    const rootScope = new EffectScope("test-canary-rollback");
    const collectedSnapshots: ExtensionFaultSnapshot[] = [];
    const supervisor = new ExtensionSupervisor({
      parentScope: rootScope,
      faultSnapshotDir: faultDir,
      canaryWindowMs: 5 * 60 * 1_000,
      onFaultSnapshot: (snap) => {
        collectedSnapshots.push(snap);
      },
    });

    try {
      await supervisor.register({
        extensionId: "platform-render",
        buildRef: "platform-render@1.0.0",
        command: process.execPath,
        args: [renderExtCli],
        cwd: repoRoot,
      });

      const v1Ok = await supervisor.invokeRenderEgress({
        sessionId: "s-canary",
        turnId: "t-v1",
        text: "# 标题\n正文 **正常**",
        capabilities: PLAIN_IM_CAPABILITIES,
      });
      expect(v1Ok.fallbackUsed).toBe(false);
      expect(v1Ok.buildRef).toBe("platform-render@1.0.0");

      const swapped = await supervisor.hotSwap("platform-render", {
        extensionId: "platform-render",
        buildRef: "platform-render@2.0.0-bad",
        command: process.execPath,
        args: [faultyExtScript],
        env: {
          FAULT_MODE: "canary_crash_after_smoke",
          EXT_ID: "platform-render",
          EXT_BUILD_REF: "platform-render@2.0.0-bad",
          EXT_HOOK: "hook.render_egress",
        },
      });
      expect(swapped.ok).toBe(true);
      expect(supervisor.snapshots()[0]?.buildRef).toBe("platform-render@2.0.0-bad");
      expect(supervisor.snapshots()[0]?.inCanary).toBe(true);

      const fail1 = await supervisor.invokeRenderEgress({
        sessionId: "s-canary",
        turnId: "t-v2-1",
        text: "第一次金丝雀调用",
        capabilities: PLAIN_IM_CAPABILITIES,
      });
      expect(fail1.fallbackUsed).toBe(true);

      const fail2 = await supervisor.invokeRenderEgress({
        sessionId: "s-canary",
        turnId: "t-v2-2",
        text: "第二次金丝雀调用触发自动回滚",
        capabilities: PLAIN_IM_CAPABILITIES,
      });
      expect(fail2.fallbackUsed).toBe(true);

      const afterRollback = supervisor.snapshots()[0];
      expect(afterRollback?.buildRef).toBe("platform-render@1.0.0");
      expect(afterRollback?.state).toBe("CLOSED");
      expect(afterRollback?.bannedBuildRefs).toContain("platform-render@2.0.0-bad");

      const retryBad = await supervisor.hotSwap("platform-render", {
        extensionId: "platform-render",
        buildRef: "platform-render@2.0.0-bad",
        command: process.execPath,
        args: [faultyExtScript],
      });
      expect(retryBad.ok).toBe(false);
      expect(retryBad.error).toContain("banned");

      const recovered = await supervisor.invokeRenderEgress({
        sessionId: "s-canary",
        turnId: "t-v1-recovered",
        text: "# 恢复正常\n| 项 | 值 |\n| --- | --- |\n| 状态 | OK |",
        capabilities: PLAIN_IM_CAPABILITIES,
      });
      expect(recovered.fallbackUsed).toBe(false);
      expect(recovered.buildRef).toBe("platform-render@1.0.0");
      expect(recovered.result.text).toContain("项: 状态；值: OK");

      expect(collectedSnapshots).toHaveLength(1);
      const files = await readdir(faultDir);
      expect(files).toHaveLength(1);
      const persisted = JSON.parse(
        await readFile(path.join(faultDir, files[0] as string), "utf8"),
      ) as ExtensionFaultSnapshot;
      expect(persisted.buildRef).toBe("platform-render@2.0.0-bad");
      expect(persisted.rollbackToRef).toBe("platform-render@1.0.0");
      expect(persisted.stderrTail.join("\n")).toContain("SimulatedCanaryCrash");
      expect(persisted.inputSummary).toContain("hook.render_egress");
    } finally {
      await rootScope.dispose("cleanup-canary");
    }
  });

  it("6. 生命周期关停：启动核心 + 三套真实外层子进程后关停 -> EffectScope 干净极速回收且零僵尸残留", async () => {
    const baseline = childProcessCount();
    const rootScope = new EffectScope("ring0-lifecycle-root");
    const supervisor = new ExtensionSupervisor({ parentScope: rootScope });

    const specs: ExtensionProcessSpec[] = [
      {
        extensionId: "ingress-ux",
        buildRef: "ingress-ux@1.0.0",
        command: process.execPath,
        args: [ingressExtCli],
        cwd: repoRoot,
      },
      {
        extensionId: "style-pipeline",
        buildRef: "style-pipeline@1.0.0",
        command: process.execPath,
        args: [styleExtCli],
        cwd: repoRoot,
      },
      {
        extensionId: "platform-render",
        buildRef: "platform-render@1.0.0",
        command: process.execPath,
        args: [renderExtCli],
        cwd: repoRoot,
      },
    ];

    for (const spec of specs) {
      await supervisor.register(spec);
    }
    await waitUntil(() => childProcessCount() - baseline === 3, 2_000);

    const pre = await supervisor.invokePreprocessInput({
      envelope: {
        turnId: "t-life",
        sessionId: "s-life",
        idempotencyKey: "k-life",
        parts: [
          { type: "text", content: "看看截图" },
          { type: "media", kind: "image", assetId: "img-life", mimeType: "image/png" },
        ],
      },
    });
    expect(pre.fallbackUsed).toBe(false);

    const styled = await supervisor.invokeDecoratePrompt({
      sessionId: "s-life",
      turnId: "t-life",
      baseSystemPrompt: "核心基础提示词",
      capabilities: PLAIN_IM_CAPABILITIES,
    });
    expect(styled.fallbackUsed).toBe(false);
    expect(styled.result.systemPrompt).toContain("禁止总-分-总八股结构");

    const rendered = await supervisor.invokeRenderEgress({
      sessionId: "s-life",
      turnId: "t-life",
      text: "# 完成\n一切顺利，见 [详情](https://example.com)。",
      capabilities: PLAIN_IM_CAPABILITIES,
    });
    expect(rendered.fallbackUsed).toBe(false);
    expect(rendered.result.text).toContain("【完成】");

    const startedAt = performance.now();
    const report = await rootScope.dispose("graceful-shutdown");
    const shutdownMs = performance.now() - startedAt;

    expect(report.errors).toEqual([]);
    expect(rootScope.snapshot().state).toBe("DISPOSED");
    expect(rootScope.snapshot().children).toEqual([]);
    await waitUntil(() => childProcessCount() - baseline === 0, 2_000);
    expect(shutdownMs).toBeLessThan(300);
  });
});
