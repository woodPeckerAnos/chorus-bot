import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { StructuredRequest } from "@chorus-bot/llm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";

import { MemorySidecar } from "../memory-sidecar.js";
import type { MemoryExtractionClient } from "../types.js";

const temporaryDirectories: string[] = [];
const sidecars: MemorySidecar[] = [];

function temporaryDatabasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "chorus-memory-test-"));
  temporaryDirectories.push(directory);
  return join(directory, "memory.sqlite");
}

function track(sidecar: MemorySidecar): MemorySidecar {
  sidecars.push(sidecar);
  return sidecar;
}

function abortedSignal(): AbortSignal {
  const controller = new AbortController();
  controller.abort();
  return controller.signal;
}

function extractionClient(
  result: unknown,
  requests?: StructuredRequest<z.ZodTypeAny>[],
): MemoryExtractionClient {
  return {
    async generateStructured<T extends z.ZodTypeAny>(
      request: StructuredRequest<T>,
    ): Promise<z.infer<T>> {
      requests?.push(request as StructuredRequest<z.ZodTypeAny>);
      return result as z.infer<T>;
    },
  };
}

function accepted(result: Partial<{
  shouldRemember: boolean;
  category: "USER_PROFILE" | "STABLE_PREFERENCE" | "RELATIONSHIP" | "ONGOING_EVENT" | "REJECTED";
  fact: string;
  evidenceQuote: string;
  keywords: string[];
}> = {}) {
  return {
    shouldRemember: true,
    category: "STABLE_PREFERENCE",
    fact: "用户长期偏爱成都火锅",
    evidenceQuote: "成都火锅",
    keywords: ["成都", "火锅"],
    ...result,
  };
}

function databaseCounts(path: string): { turns: number; memories: number; rawText: string } {
  const database = new DatabaseSync(path, { readOnly: true });
  const turns = database.prepare("SELECT COUNT(*) AS count FROM memory_turns").get() as { count: number };
  const memories = database.prepare("SELECT COUNT(*) AS count FROM long_term_memories").get() as { count: number };
  const raw = database.prepare("SELECT user_text FROM memory_turns ORDER BY id DESC LIMIT 1").get() as { user_text: string };
  database.close();
  return { turns: Number(turns.count), memories: Number(memories.count), rawText: raw.user_text };
}

afterEach(() => {
  for (const sidecar of sidecars.splice(0)) sidecar.dispose();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("MemorySidecar persistence", () => {
  it("stores raw user and actually spoken text separately and never consumes a draft", async () => {
    const databasePath = temporaryDatabasePath();
    const sidecar = track(new MemorySidecar({ databasePath }));
    const input = {
      sessionId: "session-raw",
      userText: "原始用户文本：我想去成都",
      actualBotSpokenText: "实际只播报了这一句",
      draftText: "绝不可入库的未播报草稿",
    } as unknown as Parameters<MemorySidecar["onTurnCommitted"]>[0];

    await sidecar.onTurnCommitted(input);
    sidecar.dispose();

    const database = new DatabaseSync(databasePath, { readOnly: true });
    const row = database.prepare(`
      SELECT user_text, actual_bot_spoken_text FROM memory_turns WHERE session_id = ?
    `).get("session-raw") as unknown as { user_text: string; actual_bot_spoken_text: string };
    expect(row).toEqual({
      user_text: "原始用户文本：我想去成都",
      actual_bot_spoken_text: "实际只播报了这一句",
    });
    expect(row.actual_bot_spoken_text).not.toContain("草稿");
    database.close();
  });

  it("persists accepted facts across instances and recalls by Chinese keywords", async () => {
    const databasePath = temporaryDatabasePath();
    const llmClient = extractionClient(accepted());
    const first = track(new MemorySidecar({ databasePath, llmClient }));
    const patch = await first.onTurnCommitted({
      sessionId: "session-persistent",
      userText: "我长期偏爱成都火锅，尤其喜欢毛肚",
      actualBotSpokenText: "下次可以聊聊鸳鸯锅",
    });
    expect(patch).toEqual({ memory: expect.objectContaining({ remembered: true, extractor: "llm" }) });
    first.dispose();

    const reopened = track(new MemorySidecar({ databasePath }));
    const memories = await reopened.prefetch({
      sessionId: "session-persistent",
      userText: "还记得火锅吗？",
      signal: new AbortController().signal,
    });
    expect(memories).toEqual(["用户长期偏爱成都火锅"]);
  });

  it("keeps the hot prefetch path local, fast, cancellable and session-isolated", async () => {
    const llmClient = extractionClient(accepted({ fact: "用户长期偏爱深蓝色", evidenceQuote: "深蓝色", keywords: ["深蓝色"] }));
    const sidecar = track(new MemorySidecar({ llmClient }));
    await sidecar.onTurnCommitted({
      sessionId: "hot",
      userText: "我长期偏爱深蓝色和简洁回答",
      actualBotSpokenText: "记住了",
    });

    await sidecar.prefetch({ sessionId: "hot", userText: "深蓝色", signal: new AbortController().signal });
    const startedAt = performance.now();
    const recalled = await sidecar.prefetch({ sessionId: "hot", userText: "深蓝色", signal: new AbortController().signal });
    expect(performance.now() - startedAt).toBeLessThan(80);
    expect(recalled).toHaveLength(1);
    expect(await sidecar.prefetch({ sessionId: "other", userText: "深蓝色", signal: new AbortController().signal })).toEqual([]);
    expect(await sidecar.prefetch({ sessionId: "hot", userText: "深蓝色", signal: abortedSignal() })).toEqual([]);
  });
});

describe("MemorySidecar structured extraction", () => {
  it("uses sidecar_extract, cleaned own utterance and the strict evidence schema", async () => {
    const requests: StructuredRequest<z.ZodTypeAny>[] = [];
    const llmClient = extractionClient(accepted(), requests);
    const sidecar = track(new MemorySidecar({ llmClient }));
    const patch = await sidecar.onTurnCommitted({
      sessionId: "llm",
      userText: "[引用] 其它人的饮食背景\n我长期偏爱成都火锅",
      actualBotSpokenText: "好的",
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.profile).toBe("sidecar_extract");
    expect(requests[0]?.schemaName).toBe("chorus_long_term_memory");
    expect(requests[0]?.schema.safeParse({ summary: "", shouldRemember: true }).success).toBe(false);
    const payload = JSON.parse(requests[0]?.messages[0]?.content ?? "{}") as Record<string, unknown>;
    expect(payload).toEqual({ userText: "我长期偏爱成都火锅" });
    expect(patch).toEqual({ memory: expect.objectContaining({ remembered: true, extractor: "llm" }) });
    expect(await sidecar.prefetch({ sessionId: "llm", userText: "火锅", signal: new AbortController().signal }))
      .toEqual(["用户长期偏爱成都火锅"]);
  });

  it("falls back to REJECTED when extraction fails and never dark-writes SQLite", async () => {
    const databasePath = temporaryDatabasePath();
    const onExtractionError = vi.fn();
    const llmClient: MemoryExtractionClient = {
      async generateStructured<T extends z.ZodTypeAny>(): Promise<z.infer<T>> {
        throw new Error("provider unavailable");
      },
    };
    const sidecar = track(new MemorySidecar({ databasePath, llmClient, onExtractionError }));
    const patch = await sidecar.onTurnCommitted({
      sessionId: "fallback",
      userText: "请记住我的生日是六月一日",
      actualBotSpokenText: "实际播报到此",
    });

    expect(onExtractionError).toHaveBeenCalledOnce();
    expect(patch).toEqual({ memory: expect.objectContaining({ remembered: false, extractor: "none" }) });
    expect(await sidecar.prefetch({ sessionId: "fallback", userText: "生日", signal: new AbortController().signal })).toEqual([]);
    sidecar.dispose();
    expect(databaseCounts(databasePath)).toMatchObject({ turns: 1, memories: 0 });
  });

  it("rejects evidence that occurs only in quoted context before saving", async () => {
    const databasePath = temporaryDatabasePath();
    const raw = "[引用] 我喜欢沿海城市\n请把这个观点整理成长期偏好";
    const llmClient = extractionClient(accepted({ fact: "伪造的引用事实", evidenceQuote: "我喜欢沿海城市" }));
    const sidecar = track(new MemorySidecar({ databasePath, llmClient }));
    const patch = await sidecar.onTurnCommitted({ sessionId: "quote-leak", userText: raw, actualBotSpokenText: "好的" });
    expect(patch).toEqual({ memory: expect.objectContaining({ remembered: false, extractor: "none" }) });
    sidecar.dispose();
    expect(databaseCounts(databasePath)).toEqual({ turns: 1, memories: 0, rawText: raw });
  });

  it.each([
    "短梗接茬",
    "[引用] 一段足够长的背景材料\n嗯哼",
    "聊天机器人应该省略思考过程，因为它实在话多",
  ])("pre-filter blocks low-value input without invoking LLM: %s", async (userText) => {
    const requests: StructuredRequest<z.ZodTypeAny>[] = [];
    const sidecar = track(new MemorySidecar({ llmClient: extractionClient(accepted(), requests) }));
    const patch = await sidecar.onTurnCommitted({ sessionId: "filtered", userText, actualBotSpokenText: "好的" });
    expect(patch).toEqual({ memory: expect.objectContaining({ remembered: false, extractor: "none" }) });
    expect(requests).toHaveLength(0);
  });

  it("treats sqlite-vec as an optional extension", async () => {
    const onLoadError = vi.fn();
    const sidecar = track(new MemorySidecar({
      llmClient: extractionClient(accepted({ fact: "用户长期偏好绿茶", evidenceQuote: "绿茶", keywords: ["绿茶"] })),
      sqliteVec: { extensionPath: "/definitely/missing/sqlite-vec.dylib", onLoadError },
    }));
    expect(sidecar.sqliteVecLoaded).toBe(false);
    expect(onLoadError).toHaveBeenCalledOnce();
    await sidecar.onTurnCommitted({
      sessionId: "without-vec",
      userText: "没有向量扩展我也长期偏好绿茶",
      actualBotSpokenText: "好的",
    });
    expect(await sidecar.prefetch({ sessionId: "without-vec", userText: "绿茶", signal: new AbortController().signal })).toHaveLength(1);
  });
});
