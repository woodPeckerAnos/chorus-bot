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

afterEach(() => {
  for (const sidecar of sidecars.splice(0)) sidecar.dispose();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("MemorySidecar persistence", () => {
  it("stores user and actually spoken text separately and never consumes a draft", async () => {
    const databasePath = temporaryDatabasePath();
    const sidecar = track(new MemorySidecar({ databasePath }));
    const input = {
      sessionId: "session-raw",
      userText: "原始用户文本：我想去成都",
      actualBotSpokenText: "实际只播报了这一句",
      // 模拟 JavaScript 调用方绕过 TS 额外字段检查，实现仍必须忽略未播报草稿。
      draftText: "绝不可入库的未播报草稿",
    } as unknown as Parameters<MemorySidecar["onTurnCommitted"]>[0];

    await sidecar.onTurnCommitted(input);
    sidecar.dispose();

    const database = new DatabaseSync(databasePath, { readOnly: true });
    const row = database.prepare(`
      SELECT user_text, actual_bot_spoken_text
      FROM memory_turns
      WHERE session_id = ?
    `).get("session-raw") as unknown as {
      user_text: string;
      actual_bot_spoken_text: string;
    };
    expect(row).toEqual({
      user_text: "原始用户文本：我想去成都",
      actual_bot_spoken_text: "实际只播报了这一句",
    });
    expect(row.actual_bot_spoken_text).not.toContain("草稿");
    database.close();
  });

  it("persists deterministic summaries across instances and recalls by Chinese keywords", async () => {
    const databasePath = temporaryDatabasePath();
    const first = track(new MemorySidecar({ databasePath }));
    const patch = await first.onTurnCommitted({
      sessionId: "session-persistent",
      userText: "我喜欢成都火锅，尤其喜欢毛肚",
      actualBotSpokenText: "下次可以聊聊鸳鸯锅",
    });
    expect(patch).toEqual({
      memory: expect.objectContaining({ remembered: true, extractor: "deterministic" }),
    });
    first.dispose();

    const reopened = track(new MemorySidecar({ databasePath }));
    const memories = await reopened.prefetch({
      sessionId: "session-persistent",
      userText: "还记得火锅吗？",
      signal: new AbortController().signal,
    });
    expect(memories).toHaveLength(1);
    expect(memories[0]).toContain("成都火锅");
    expect(memories[0]).toContain("实际回复");
  });

  it("keeps the hot prefetch path local, fast, cancellable and session-isolated", async () => {
    const sidecar = track(new MemorySidecar());
    await sidecar.onTurnCommitted({
      sessionId: "hot",
      userText: "我喜欢蓝色",
      actualBotSpokenText: "记住了",
    });

    // 先建立热缓存，随后重复测量；这里不允许出现 LLM 或异步 I/O。
    await sidecar.prefetch({ sessionId: "hot", userText: "蓝色", signal: new AbortController().signal });
    const startedAt = performance.now();
    const recalled = await sidecar.prefetch({
      sessionId: "hot",
      userText: "蓝色",
      signal: new AbortController().signal,
    });
    expect(performance.now() - startedAt).toBeLessThan(80);
    expect(recalled).toHaveLength(1);

    expect(await sidecar.prefetch({
      sessionId: "other",
      userText: "蓝色",
      signal: new AbortController().signal,
    })).toEqual([]);
    expect(await sidecar.prefetch({
      sessionId: "hot",
      userText: "蓝色",
      signal: abortedSignal(),
    })).toEqual([]);
  });
});

describe("MemorySidecar structured extraction", () => {
  it("uses sidecar_extract and a Zod schema when an LlmClient is injected", async () => {
    const requests: StructuredRequest<z.ZodTypeAny>[] = [];
    const llmClient: MemoryExtractionClient = {
      async generateStructured<T extends z.ZodTypeAny>(
        request: StructuredRequest<T>,
      ): Promise<z.infer<T>> {
        requests.push(request as StructuredRequest<z.ZodTypeAny>);
        return {
          summary: "用户偏好成都火锅",
          keywords: ["成都", "火锅"],
          shouldRemember: true,
        } as z.infer<T>;
      },
    };
    const sidecar = track(new MemorySidecar({ llmClient }));
    const patch = await sidecar.onTurnCommitted({
      sessionId: "llm",
      userText: "我喜欢成都火锅",
      actualBotSpokenText: "好的",
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.profile).toBe("sidecar_extract");
    expect(requests[0]?.schemaName).toBe("chorus_long_term_memory");
    expect(requests[0]?.schema.safeParse({ summary: "", shouldRemember: true }).success).toBe(false);
    expect(patch).toEqual({
      memory: expect.objectContaining({ remembered: true, extractor: "llm" }),
    });
    expect(await sidecar.prefetch({
      sessionId: "llm",
      userText: "火锅",
      signal: new AbortController().signal,
    })).toEqual(["用户偏好成都火锅"]);
  });

  it("falls back deterministically when extraction fails", async () => {
    const onExtractionError = vi.fn();
    const llmClient: MemoryExtractionClient = {
      async generateStructured<T extends z.ZodTypeAny>(): Promise<z.infer<T>> {
        throw new Error("provider unavailable");
      },
    };
    const sidecar = track(new MemorySidecar({ llmClient, onExtractionError }));
    const patch = await sidecar.onTurnCommitted({
      sessionId: "fallback",
      userText: "请记住我的生日是六月一日",
      actualBotSpokenText: "实际播报到此",
    });

    expect(onExtractionError).toHaveBeenCalledOnce();
    expect(patch).toEqual({
      memory: expect.objectContaining({ remembered: true, extractor: "deterministic" }),
    });
    const recalled = await sidecar.prefetch({
      sessionId: "fallback",
      userText: "生日",
      signal: new AbortController().signal,
    });
    expect(recalled[0]).toContain("实际播报到此");
  });

  it("treats sqlite-vec as an optional extension", async () => {
    const onLoadError = vi.fn();
    const sidecar = track(new MemorySidecar({
      sqliteVec: { extensionPath: "/definitely/missing/sqlite-vec.dylib", onLoadError },
    }));
    expect(sidecar.sqliteVecLoaded).toBe(false);
    expect(onLoadError).toHaveBeenCalledOnce();

    await sidecar.onTurnCommitted({
      sessionId: "without-vec",
      userText: "没有向量扩展也能记住绿茶",
      actualBotSpokenText: "好的",
    });
    expect(await sidecar.prefetch({
      sessionId: "without-vec",
      userText: "绿茶",
      signal: new AbortController().signal,
    })).toHaveLength(1);
  });
});
