import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FakeLlmClient,
  type LlmClient,
  type LlmStreamDelta,
  type ModelProfile,
  type StreamChatRequest,
} from "@chorus-bot/llm";
import { LlmConfigError, type ResolvedProfile } from "../model-router.js";
import { ReloadableModelRouter, type RouterSnapshot } from "../reloadable-router.js";

const PROFILES: readonly ModelProfile[] = [
  "step0_fast",
  "slow_planner",
  "talker_chat",
  "sidecar_extract",
];

const REQUEST: StreamChatRequest = {
  profile: "talker_chat",
  messages: [{ role: "user", content: "hi" }],
  cacheableSystemPrefix: "",
};

const ENV_KEYS = ["CHORUS_LLM_API_KEY", "CHORUS_LLM_BASE_URL"] as const;
const originalEnvironment = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = originalEnvironment.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function profileOf(model: string): ResolvedProfile {
  return {
    profile: "talker_chat",
    provider: "openai",
    model,
    apiKeyEnv: "CHORUS_LLM_API_KEY",
    baseUrlEnv: "CHORUS_LLM_BASE_URL",
    baseUrl: "https://api.deepseek.com",
  };
}

function snapshotOf(model: string, chunks: readonly string[]): RouterSnapshot {
  return { router: new FakeLlmClient({ streamChat: [chunks] }), profiles: [profileOf(model)] };
}

async function collect(stream: AsyncIterable<string>): Promise<string[]> {
  const chunks: string[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

async function collectEvents(stream: AsyncIterable<LlmStreamDelta>): Promise<LlmStreamDelta[]> {
  const events: LlmStreamDelta[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

async function modelsFile(content = "model: a\n"): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "chorus-reload-"));
  const path = join(directory, "models.yaml");
  await writeFile(path, content, "utf8");
  return path;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("ReloadableModelRouter", () => {
  it("配置变更后新请求走新路由，进行中的流继续用旧路由", async () => {
    const path = await modelsFile();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const streamA = (async function* (): AsyncIterable<string> {
      yield "a1";
      await gate;
      yield "a2";
    })();
    const routerA = new FakeLlmClient({ streamChat: [streamA] });
    const routerB = new FakeLlmClient({ streamChat: [["b1"]] });
    const load = vi.fn(async (file: string) => {
      const text = await readFile(file, "utf8");
      return text.includes("model: b")
        ? { router: routerB, profiles: [profileOf("model-b")] }
        : { router: routerA, profiles: [profileOf("model-a")] };
    });
    const router = await ReloadableModelRouter.load(path, { load, watch: false });

    const inFlight = router.streamChat(REQUEST)[Symbol.asyncIterator]();
    expect((await inFlight.next()).value).toBe("a1");

    await writeFile(path, "model: b\n");
    expect(await router.reload()).toEqual({
      ok: true,
      changed: true,
      profiles: [profileOf("model-b")],
    });

    release();
    // 旧流已绑定旧 client：热重载不打断它，也不会让它中途换路由。
    expect((await inFlight.next()).value).toBe("a2");
    // 之后的请求走新路由。
    expect(await collect(router.streamChat(REQUEST))).toEqual(["b1"]);
    expect(router.status()).toMatchObject({
      profiles: [profileOf("model-b")],
      reloadError: null,
      watching: false,
      source: path,
    });
  });

  it("重载失败时保留旧路由并记录原因，文件回退后错误失效", async () => {
    const path = await modelsFile();
    const routerA = new FakeLlmClient({ streamChat: [["a1"]] });
    const onReloadError = vi.fn();
    const load = vi.fn(async (file: string) => {
      const text = await readFile(file, "utf8");
      if (text.includes("bad")) {
        throw new LlmConfigError(["talker_chat：环境变量 CHORUS_LLM_BASE_URL 未设置或为空"]);
      }
      return { router: routerA, profiles: [profileOf("model-a")] };
    });
    const router = await ReloadableModelRouter.load(path, { load, watch: false, onReloadError });

    await writeFile(path, "bad\n");
    expect(await router.reload()).toEqual({
      ok: false,
      error: expect.stringContaining("CHORUS_LLM_BASE_URL 未设置或为空"),
    });
    expect(onReloadError).toHaveBeenCalledTimes(1);
    expect(router.status().reloadError).toContain("CHORUS_LLM_BASE_URL");
    expect(router.status().profiles).toEqual([profileOf("model-a")]);
    expect(await collect(router.streamChat(REQUEST))).toEqual(["a1"]);

    // 文件回退到已生效的内容：不重建路由，但那条失败记录不再适用。
    await writeFile(path, "model: a\n");
    expect(await router.reload()).toEqual({
      ok: true,
      changed: false,
      profiles: [profileOf("model-a")],
    });
    expect(router.status().reloadError).toBeNull();
  });

  it("内容未变时不重建路由", async () => {
    const path = await modelsFile();
    const load = vi.fn(async () => snapshotOf("model-a", ["a1"]));
    const router = await ReloadableModelRouter.load(path, { load, watch: false });
    expect(load).toHaveBeenCalledTimes(1);

    await writeFile(path, "model: a\n");
    expect(await router.reload()).toEqual({
      ok: true,
      changed: false,
      profiles: [profileOf("model-a")],
    });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("并发 reload 按顺序串行执行，最终状态与文件一致", async () => {
    const path = await modelsFile();
    const load = vi.fn(async (file: string) => {
      const text = await readFile(file, "utf8");
      await delay(10);
      return snapshotOf(text.trim(), ["x"]);
    });
    const router = await ReloadableModelRouter.load(path, { load, watch: false });

    await writeFile(path, "model: b\n");
    const outcomes = await Promise.all([router.reload(), router.reload()]);

    expect(outcomes.map((outcome) => outcome.ok)).toEqual([true, true]);
    expect(router.status().profiles).toEqual([profileOf("model: b")]);
  });

  it("监听目录：models.yaml 变更防抖后自动重载，dispose 后停止", async () => {
    const path = await modelsFile();
    const load = vi.fn(async (file: string) => {
      const text = await readFile(file, "utf8");
      return snapshotOf(text.includes("model: b") ? "model-b" : "model-a", ["x"]);
    });
    const onReloaded = vi.fn();
    const router = await ReloadableModelRouter.load(path, {
      load,
      watch: true,
      debounceMs: 20,
      onReloaded,
    });
    expect(router.status().watching).toBe(true);

    // 同目录的其他文件不触发重载。
    await writeFile(join(dirname(path), "persona.md"), "x", "utf8");
    await delay(80);
    expect(load).toHaveBeenCalledTimes(1);

    await writeFile(path, "model: b\n");
    await vi.waitFor(() => expect(router.status().profiles).toEqual([profileOf("model-b")]));
    expect(load).toHaveBeenCalledTimes(2);
    expect(onReloaded).toHaveBeenCalledTimes(1);

    router.dispose();
    expect(router.status().watching).toBe(false);
    await writeFile(path, "model: c\n");
    await delay(120);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("启动期仍然 fail-fast：配置无效或文件缺失都直接抛出", async () => {
    const path = await modelsFile();
    await expect(
      ReloadableModelRouter.load(path, {
        watch: false,
        load: async () => {
          throw new LlmConfigError(["step0_fast：环境变量 CHORUS_LLM_API_KEY 未设置或为空"]);
        },
      }),
    ).rejects.toBeInstanceOf(LlmConfigError);

    await expect(
      ReloadableModelRouter.load(join(tmpdir(), "chorus-reload-missing", "models.yaml"), {
        watch: false,
      }),
    ).rejects.toThrow();
  });

  it("与真实 createModelRouter 协作：模型/端点变更热生效，非法配置保留旧路由", async () => {
    process.env["CHORUS_LLM_API_KEY"] = "sk-test-0123456789abcdef";
    process.env["CHORUS_LLM_BASE_URL"] = "https://api.deepseek.com";
    const yaml = (model: string, baseUrlEnv: string): string =>
      `profiles:\n${PROFILES.map(
        (profile) =>
          `  ${profile}:\n    provider: openai\n    model: "${model}"\n    apiKeyEnv: CHORUS_LLM_API_KEY\n    baseUrlEnv: ${baseUrlEnv}\n`,
      ).join("")}`;
    const path = await modelsFile(yaml("model-a", "CHORUS_LLM_BASE_URL"));
    const router = await ReloadableModelRouter.load(path, { watch: false });
    const models = (): string[] => router.status().profiles.map((profile) => profile.model);
    expect(models()).toEqual(PROFILES.map(() => "model-a"));

    await writeFile(path, yaml("model-b", "CHORUS_LLM_BASE_URL"));
    expect((await router.reload()).ok).toBe(true);
    expect(models()).toEqual(PROFILES.map(() => "model-b"));

    // 指向未设置的环境变量：校验拒绝，保留旧路由（密钥不在热重载范围内）。
    await writeFile(path, yaml("model-c", "CHORUS_LLM_BASE_URL_TYPO"));
    const failed = await router.reload();
    expect(failed.ok).toBe(false);
    expect(models()).toEqual(PROFILES.map(() => "model-b"));
    expect(router.status().reloadError).toContain("CHORUS_LLM_BASE_URL_TYPO");
  });

  it("透传底层 streamChatEvents 分轨思维链，热重载不打断在途流，且无 streamChatEvents 时平滑回退", async () => {
    const path = await modelsFile("model: a\n");
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const clientA: LlmClient = Object.assign(new FakeLlmClient(), {
      async *streamChatEvents(): AsyncIterable<LlmStreamDelta> {
        yield { type: "thought", text: "思考第一步" };
        await gate;
        yield { type: "speech", text: "最终答复A" };
      },
    });
    const clientB: LlmClient = {
      generateStructured: () => {
        throw new Error("not used");
      },
      planToolCalls: () => {
        throw new Error("not used");
      },
      async *streamChat() {
        yield "纯正文B";
      },
    };

    const load = vi.fn(async (file: string) => {
      const text = await readFile(file, "utf8");
      return text.includes("model: b")
        ? { router: clientB, profiles: [profileOf("model-b")] }
        : { router: clientA, profiles: [profileOf("model-a")] };
    });
    const router = await ReloadableModelRouter.load(path, { load, watch: false });

    const inFlight = router.streamChatEvents(REQUEST)[Symbol.asyncIterator]();
    expect((await inFlight.next()).value).toEqual({ type: "thought", text: "思考第一步" });

    await writeFile(path, "model: b\n", "utf8");
    expect((await router.reload()).ok).toBe(true);

    // 在途流继续绑定旧快照完成正文输出；后续新流切换至新快照并兼容无 streamChatEvents 的旧 client。
    release();
    expect((await inFlight.next()).value).toEqual({ type: "speech", text: "最终答复A" });
    expect(await collectEvents(router.streamChatEvents(REQUEST))).toEqual([
      { type: "speech", text: "纯正文B" },
    ]);
  });
});
