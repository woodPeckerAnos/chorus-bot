/**
 * 持久化重启 E2E：验证重启后会话表、EventLog、MindState 版本、产物、transcript.json
 * 与变体 A Fork 长期记忆画布跨重启 100% 完整恢复。
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createWebBot, type WebBot } from "../../apps/bot-web-server/src/app.js";
import { createHttpApp } from "../../apps/bot-web-server/src/routes.js";
import { waitUntil } from "./helpers/harness.js";
import { testLlm } from "./helpers/web-bot.js";

const configDirectory = fileURLToPath(new URL("./fixtures/config", import.meta.url));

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

  it("close() 后重建组合根：事件日志、状态版本、产物、transcript.json 与变体 A 画布全部命中", async () => {
    const sessionId = "e2e-persist";
    const createBot = async (): Promise<WebBot> =>
      createWebBot({
        configDirectory,
        dataDirectory,
        // 2 轮即可触发一次 Epoch 翻页 + 变体 A Fork 整理以验证画布跨重启持久化
        epochConfig: {
          epochFlipTurns: 2,
          epochFlipTokens: 100_000,
          epochHardCeilingTokens: 200_000,
          epochOverlapTurns: 1,
          epochCostHorizonTurns: 16,
          cacheWriteReadRatio: 2,
        },
        llm: testLlm({
          onStreamCompletion: () => ({
            toolCalls: [
              {
                id: `tc_persist_${Date.now()}`,
                name: "bash",
                arguments: {
                  command: `chorus speak --intent "确认记住用户偏好" --facts "已记住保持简洁" --yield`,
                },
              },
            ],
          }),
          onStreamChat: (req) => {
            const last = req.messages.at(-1)?.content ?? "";
            if (last.includes("[INTERNAL MEMORY CONSOLIDATION — CACHE-SAFE FORK]")) {
              return [
                JSON.stringify({
                  canvasEdits: [{ op: "append", newText: "## 沟通偏好\n- 用户希望回答保持简洁" }],
                  referencedNodeIdsToAdd: [],
                  archiveNodes: [
                    {
                      content: "用户希望回答保持简洁",
                      evidenceQuote: "以后都用简洁的回答",
                    },
                  ],
                  annotateNodes: [],
                }),
              ];
            }
            return ["好的，", "我记住了。"];
          },
        }),
        probeCapabilities: false,
        idleTickIntervalMs: 0,
        watchModels: false,
      });

    bot = await createBot();
    const app = createHttpApp(bot);

    for (const msg of ["记住以后都用简洁的回答", "好的，没问题"]) {
      const response = await app.request(`/api/sessions/${sessionId}/messages`, {
        method: "POST",
        body: JSON.stringify({ text: msg, coalesceMs: 0 }),
      });
      expect(response.status).toBe(200);
      await bot.executive.waitForIdle(sessionId);
    }

    const current = bot;
    await waitUntil(async () => {
      const state = await current.mindStates.get(sessionId);
      return state.workingCanvas?.contentMarkdown.includes("简洁") === true;
    });

    const saved = await bot.artifacts.save({
      sessionId,
      bytes: Uint8Array.from([137, 80, 78, 71, 1]),
      mimeType: "image/png",
    });
    expect(saved.url).toBe(`/api/artifacts/${saved.artifactId}`);

    const before = {
      events: (await bot.eventLog.replay(sessionId)).length,
      version: (await bot.mindStates.get(sessionId)).stateVersion,
      transcriptPath: bot.executive.getTranscriptStore(sessionId).transcriptPath!,
    };
    expect(before.events).toBeGreaterThanOrEqual(4);
    expect(await readFile(before.transcriptPath, "utf8")).toContain("简洁");

    await bot.close();
    bot = undefined;

    bot = await createBot();
    const restarted = createHttpApp(bot);

    expect(bot.sessions.list().map((session) => session.sessionId)).toContain(sessionId);

    const events = await bot.eventLog.replay(sessionId);
    expect(events).toHaveLength(before.events);
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(["USER_SPOKE", "BOT_SPOKE"]),
    );

    const state = await bot.mindStates.get(sessionId);
    expect(state.stateVersion).toBe(before.version);
    expect(state.workingCanvas?.contentMarkdown).toContain("简洁");
    // 确认情绪槽位是覆写式写入 emotionalState，绝不污染 recalledMemories
    expect(state.emotionalState["emotion"]).toBeDefined();
    expect(state.recalledMemories.some((m) => m.includes("情绪="))).toBe(false);

    const updated = await bot.mindStates.update(sessionId, (curr) => ({
      ...curr,
      verifiedFacts: [...curr.verifiedFacts, "重启后新增事实"],
    }));
    expect(updated.stateVersion).toBe(before.version + 1);

    const artifact = await bot.artifacts.read(saved.artifactId);
    expect(artifact?.mimeType).toBe("image/png");
    const httpArtifact = await restarted.request(`/api/artifacts/${saved.artifactId}`);
    expect(httpArtifact.status).toBe(200);
    expect(httpArtifact.headers.get("content-type")).toBe("image/png");
  });
});
