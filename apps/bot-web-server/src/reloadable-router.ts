import { createHash } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import type { LlmClient } from "@chorus-bot/llm";
import { createModelRouter, type ResolvedProfile } from "./model-router.js";

const DEFAULT_DEBOUNCE_MS = 200;

/** 某个时刻的完整路由快照；整体替换，绝不逐档位原地修改。 */
export interface RouterSnapshot {
  readonly router: LlmClient;
  readonly profiles: readonly ResolvedProfile[];
}

export interface LlmStatus {
  readonly profiles: readonly ResolvedProfile[];
  /** 被监听的 models.yaml 绝对路径。 */
  readonly source: string;
  /** 当前路由的生效时间（ISO 8601）。 */
  readonly loadedAt: string;
  /** 最近一次热重载失败的原因；从未失败或已成功后为 null。 */
  readonly reloadError: string | null;
  readonly watching: boolean;
}

export type ReloadOutcome =
  | { readonly ok: true; readonly changed: boolean; readonly profiles: readonly ResolvedProfile[] }
  | { readonly ok: false; readonly error: string };

export interface ReloadableModelRouterOptions {
  /** 路由构造器；默认 createModelRouter（启动期与热重载共用同一套 fail-fast 校验）。 */
  readonly load?: (modelsYamlPath: string) => Promise<RouterSnapshot>;
  /** 是否监听 models.yaml 所在目录并在变更后自动热重载；默认 true。 */
  readonly watch?: boolean;
  readonly debounceMs?: number;
  readonly onReloaded?: (profiles: readonly ResolvedProfile[]) => void;
  readonly onReloadError?: (error: unknown) => void;
}

/**
 * 可热重载的 LlmClient：内部持有一个可整体替换的路由快照。
 *
 * 启动时仍然 fail-fast（配置无效直接抛，进程不启动）；运行期重载失败则保留旧路由
 * 并记录原因——热重载是便利功能，绝不能因为一次写错配置就让在跑的进程失效。
 *
 * 密钥只在进程启动时从环境变量读取：重载只重新解析 models.yaml 里的供应商 /
 * 模型 / 端点 / 环境变量名。换密钥仍需重启；指向未设置的环境变量会被校验拒绝。
 */
export class ReloadableModelRouter implements LlmClient {
  readonly #path: string;
  readonly #load: (modelsYamlPath: string) => Promise<RouterSnapshot>;
  readonly #debounceMs: number;
  readonly #onReloaded: ((profiles: readonly ResolvedProfile[]) => void) | undefined;
  readonly #onReloadError: ((error: unknown) => void) | undefined;

  #current: LlmClient;
  #profiles: readonly ResolvedProfile[];
  #loadedAt: string;
  #hash: string;
  #reloadError: string | null = null;
  #watcher: FSWatcher | undefined;
  #debounce: NodeJS.Timeout | undefined;
  #chain: Promise<void> = Promise.resolve();

  public generateStructured: LlmClient["generateStructured"] = (request) =>
    this.#current.generateStructured(request);

  public planToolCalls: LlmClient["planToolCalls"] = (request) =>
    this.#current.planToolCalls(request);

  public streamChat: LlmClient["streamChat"] = (request) => this.#current.streamChat(request);

  /**
   * 透传底层路由的分轨流式接口（thought / speech），避免 Live 热路径因缺少该方法而静默回退到吞掉思维链的 streamChat。
   * 在调用瞬间固定捕获当前快照引用，确保运行期热重载不会打断或撕裂在途的思维链/正文流。
   */
  public streamChatEvents: NonNullable<LlmClient["streamChatEvents"]> = (request) => {
    const client = this.#current;
    if (client.streamChatEvents !== undefined) {
      return client.streamChatEvents(request);
    }
    return (async function* () {
      for await (const chunk of client.streamChat(request)) {
        if (chunk.length > 0) {
          yield { type: "speech" as const, text: chunk };
        }
      }
    })();
  };

  public complete: NonNullable<LlmClient["complete"]> = async (request) => {
    const client = this.#current;
    if (client.complete !== undefined) {
      return await client.complete(request);
    }
    const planned = await client.planToolCalls({
      profile: request.profile,
      messages: request.messages,
      systemPrompt: request.systemPrompt ?? request.cacheableSystemPrefix ?? "",
      tools: request.tools ?? [],
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    });
    return {
      content: planned.finalSummary ?? "",
      toolCalls: planned.toolCalls,
      finishReason: planned.toolCalls.length > 0 ? "tool_calls" : "stop",
    };
  };

  public streamCompletion: NonNullable<LlmClient["streamCompletion"]> = (request) => {
    const client = this.#current;
    if (client.streamCompletion !== undefined) {
      return client.streamCompletion(request);
    }
    return (async function* () {
      const response = await client.planToolCalls({
        profile: request.profile,
        messages: request.messages,
        systemPrompt: request.systemPrompt ?? request.cacheableSystemPrefix ?? "",
        tools: request.tools ?? [],
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
      });
      if (response.finalSummary && response.finalSummary.length > 0) {
        yield { type: "text" as const, text: response.finalSummary };
      }
      for (const toolCall of response.toolCalls) {
        yield { type: "tool_call" as const, toolCall };
      }
      yield {
        type: "done" as const,
        response: {
          content: response.finalSummary ?? "",
          toolCalls: response.toolCalls,
          finishReason: response.toolCalls.length > 0 ? "tool_calls" : "stop",
        },
      };
    })();
  };

  public isEmbeddingConfigured = (): boolean => this.#current.isEmbeddingConfigured?.() ?? false;

  public embed: NonNullable<LlmClient["embed"]> = async (request) => {
    if (this.#current.embed === undefined) {
      throw new Error("Current LLM router does not support embed().");
    }
    return await this.#current.embed(request);
  };

  private constructor(
    path: string,
    snapshot: RouterSnapshot,
    hash: string,
    options: ReloadableModelRouterOptions,
  ) {
    this.#path = path;
    this.#load = options.load ?? createModelRouter;
    this.#debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.#onReloaded = options.onReloaded;
    this.#onReloadError = options.onReloadError;
    this.#current = snapshot.router;
    this.#profiles = snapshot.profiles;
    this.#loadedAt = new Date().toISOString();
    this.#hash = hash;
  }

  public static async load(
    modelsYamlPath: string,
    options: ReloadableModelRouterOptions = {},
  ): Promise<ReloadableModelRouter> {
    const path = resolve(modelsYamlPath);
    // 启动期：读不到文件或配置无效都直接抛，由组合根决定退出。
    const text = await readFile(path, "utf8");
    const snapshot = await (options.load ?? createModelRouter)(path);
    const router = new ReloadableModelRouter(path, snapshot, hashOf(text), options);
    if (options.watch !== false) router.#startWatching();
    return router;
  }

  public status(): LlmStatus {
    return {
      profiles: this.#profiles,
      source: this.#path,
      loadedAt: this.#loadedAt,
      reloadError: this.#reloadError,
      watching: this.#watcher !== undefined,
    };
  }

  /** 立即重载一次；并发调用按顺序串行执行。重载失败不抛异常，而是返回 ok:false。 */
  public reload(): Promise<ReloadOutcome> {
    const run = this.#chain.then(() => this.#reloadOnce());
    this.#chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  public dispose(): void {
    if (this.#debounce !== undefined) {
      clearTimeout(this.#debounce);
      this.#debounce = undefined;
    }
    this.#watcher?.close();
    this.#watcher = undefined;
  }

  async #reloadOnce(): Promise<ReloadOutcome> {
    let text: string;
    try {
      text = await readFile(this.#path, "utf8");
    } catch (error) {
      return this.#fail(error);
    }
    const hash = hashOf(text);
    if (hash === this.#hash) {
      // 编辑器"保存"常常不改内容：内容与已生效路由一致时不重建，也不刷日志。
      // 若上次重载失败过，说明文件已回退到生效版本，那条错误也随之失效。
      this.#reloadError = null;
      return { ok: true, changed: false, profiles: this.#profiles };
    }

    let snapshot: RouterSnapshot;
    try {
      snapshot = await this.#load(this.#path);
    } catch (error) {
      return this.#fail(error);
    }

    // 整体替换：进行中的请求/流已绑定旧 client，不受打断；之后的请求走新路由。
    this.#current = snapshot.router;
    this.#profiles = snapshot.profiles;
    this.#loadedAt = new Date().toISOString();
    this.#hash = hash;
    this.#reloadError = null;
    try {
      this.#onReloaded?.(snapshot.profiles);
    } catch {
      // 观测回调失败不影响已经生效的路由。
    }
    return { ok: true, changed: true, profiles: snapshot.profiles };
  }

  #fail(error: unknown): ReloadOutcome {
    const message = error instanceof Error ? error.message : String(error);
    this.#reloadError = message;
    this.#notifyReloadError(error);
    return { ok: false, error: message };
  }

  /** 观测回调不能反向影响进程：它们抛错时静默忽略。 */
  #notifyReloadError(error: unknown): void {
    try {
      this.#onReloadError?.(error);
    } catch {
      // 忽略：路由状态与健康信息已经如实记录。
    }
  }

  #startWatching(): void {
    const directory = dirname(this.#path);
    const target = basename(this.#path);
    // 监听目录而不是文件：编辑器多以"写临时文件 + rename"保存，watch 文件会丢事件。
    const watcher = watch(directory, { persistent: false }, (_event, filename) => {
      if (filename !== null && filename !== target) return;
      this.#scheduleReload();
    });
    watcher.on("error", (error) => {
      this.#notifyReloadError(error);
    });
    this.#watcher = watcher;
  }

  #scheduleReload(): void {
    if (this.#debounce !== undefined) clearTimeout(this.#debounce);
    this.#debounce = setTimeout(() => {
      this.#debounce = undefined;
      void this.reload();
    }, this.#debounceMs);
    this.#debounce.unref();
  }
}

function hashOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
