import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { CognitiveSidecar } from "@chorus-bot/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createWebBot, type WebBot } from "../../apps/bot-web-server/src/app.js";
import { createHttpApp } from "../../apps/bot-web-server/src/routes.js";
import { waitUntil } from "./helpers/harness.js";
import { testLlm } from "./helpers/web-bot.js";

const configDirectory = fileURLToPath(new URL("./fixtures/config", import.meta.url));

function memorySidecar(bot: WebBot): CognitiveSidecar {
  const sidecar = bot.registry.listSidecars().find((candidate) => candidate.sidecarId === "memory");
  if (sidecar === undefined) throw new Error("组合根未注册 memory 侧车");
  return sidecar;
}

async function recall(bot: WebBot, sessionId: string, userText: string): Promise<readonly string[]> {
  return memorySidecar(bot).prefetch({
    sessionId,
    userText,
    signal: new AbortController().signal,
  });
}

describe("持久化重启 E2E", () => {
  let dataDirectory: string;
  let bot: WebBot | undefined;

  beforeEach(async () => {
    dataDirectory = await mkdtemp(path.join(tmpdir(), "chorus-e2e-persist-"));
  });

  afterEach(async () => {
    await bot?.close();
    bot = undefined;
    await rm(dataDirectory, { recursive: true, force: true });
  });

  it("close() 后重建组合根：事件日志、状态版本、产物与长期记忆全部命中", async () => {
    const sessionId = "e2e-persist";
    const createBot = async (): Promise<WebBot> => createWebBot({
      configDirectory,
      dataDirectory,
      llm: testLlm({
        onStructured: (request) => request.profile === "step0_fast"
          ? { posture: "DIRECT", intentNature: "CHAT_OR_VENT" }
          : {
              shouldRemember: true,
              category: "STABLE_PREFERENCE",
              fact: "用户希望回答保持简洁",
              evidenceQuote: "以后都用简洁的回答",
              keywords: ["简洁", "回答"],
            },
        onStreamChat: () => ["好的，", "我记住了。"],
      }),
      probeCapabilities: false,
      idleTickIntervalMs: 0,
      watchModels: false,
    });

    bot = await createBot();
    const app = createHttpApp(bot);

    const response = await app.request(`/api/sessions/${sessionId}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "记住以后都用简洁的回答", coalesceMs: 0 }),
    });
    expect(response.status).toBe(200);

    const current = bot;
    await waitUntil(async () =>
      (await current.eventLog.replay(sessionId)).some((event) => event.type === "BOT_SPOKE"));
    // 长期记忆提取发生在 BOT_SPOKE 之后的后台任务里；等它真正可召回再关闭。
    await waitUntil(async () => (await recall(current, sessionId, "简洁的回答")).length > 0);

    const saved = await bot.artifacts.save({
      sessionId,
      bytes: Uint8Array.from([137, 80, 78, 71, 1]),
      mimeType: "image/png",
    });
    expect(saved.url).toBe(`/api/artifacts/${saved.artifactId}`);
    const before = {
      events: (await bot.eventLog.replay(sessionId)).length,
      version: (await bot.mindStates.get(sessionId)).stateVersion,
    };
    expect(before.events).toBeGreaterThanOrEqual(3);

    await bot.close();
    bot = undefined;

    bot = await createBot();
    const restarted = createHttpApp(bot);

    // 会话列表从 sessions 表恢复。
    expect(bot.sessions.list().map((session) => session.sessionId)).toContain(sessionId);

    // 事件日志完整重放。
    const events = await bot.eventLog.replay(sessionId);
    expect(events).toHaveLength(before.events);
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(["USER_SPOKE", "STANCE_ISSUED", "BOT_SPOKE"]),
    );
    expect(events.map((event) => event.seqId)).toEqual(
      [...events.map((event) => event.seqId)].sort((left, right) => (left ?? 0) - (right ?? 0)),
    );

    // MindState 版本号不因重启回退，并继续严格单调递增。
    const state = await bot.mindStates.get(sessionId);
    expect(state.stateVersion).toBe(before.version);
    const updated = await bot.mindStates.update(sessionId, (current) => ({
      ...current,
      verifiedFacts: [...current.verifiedFacts, "重启后新增事实"],
    }));
    expect(updated.stateVersion).toBe(before.version + 1);

    // 产物从本地目录与索引读回，同源 HTTP 也能直接渲染。
    const artifact = await bot.artifacts.read(saved.artifactId);
    expect(artifact?.mimeType).toBe("image/png");
    expect(Array.from(artifact?.bytes ?? [])).toEqual([137, 80, 78, 71, 1]);
    const httpArtifact = await restarted.request(`/api/artifacts/${saved.artifactId}`);
    expect(httpArtifact.status).toBe(200);
    expect(httpArtifact.headers.get("content-type")).toBe("image/png");

    // 长期记忆跨重启召回。
    const memories = await recall(bot, sessionId, "简洁的回答");
    expect(memories.join("\n")).toContain("简洁");
  });
});
