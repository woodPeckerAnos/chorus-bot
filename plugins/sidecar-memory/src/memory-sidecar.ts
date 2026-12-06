import { performance } from "node:perf_hooks";

import type { CognitiveSidecar } from "@chorus-bot/contracts";

import { SqliteMemoryStore } from "./sqlite-memory-store.js";
import {
  deterministicExtraction,
  extractKeywords,
  MemoryExtractionSchema,
  type MemoryExtraction,
} from "./text.js";
import {
  MEMORY_PREFETCH_BUDGET_MS,
  type MemoryCommitPatch,
  type MemorySidecarOptions,
  type StoredMemory,
} from "./types.js";

function positiveInteger(value: number | undefined, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError("Memory limits must be positive finite numbers.");
  }
  return Math.max(1, Math.min(maximum, Math.floor(value)));
}

function normalizeKeywords(keywords: readonly string[]): readonly string[] {
  const unique = new Set<string>();
  for (const keyword of keywords) {
    const normalized = keyword.trim().toLowerCase();
    if (normalized.length > 0) unique.add(normalized);
    if (unique.size >= 16) break;
  }
  return Object.freeze([...unique]);
}

/**
 * 认知记忆侧车。
 *
 * prefetch 只执行本地有界查询与内存评分；onTurnCommitted 才允许等待 LLM。
 * 原始轮次和长期摘要是两类数据：前者逐字保存，后者是可丢弃、可重建的索引。
 */
export class MemorySidecar implements CognitiveSidecar {
  public readonly sidecarId = "memory";

  readonly #store: SqliteMemoryStore;
  readonly #llmClient: MemorySidecarOptions["llmClient"];
  readonly #maxPrefetchResults: number;
  readonly #hotCandidateLimit: number;
  readonly #maxHotSessions: number;
  readonly #now: () => Date;
  readonly #onExtractionError: MemorySidecarOptions["onExtractionError"];
  readonly #hotCache = new Map<string, readonly StoredMemory[]>();
  #disposed = false;

  public constructor(options: MemorySidecarOptions = {}) {
    // 先验证所有会抛错的选项，再打开 SQLite，避免构造失败时泄漏句柄。
    this.#maxPrefetchResults = positiveInteger(options.maxPrefetchResults, 4, 16);
    this.#hotCandidateLimit = positiveInteger(options.hotCandidateLimit, 64, 256);
    this.#maxHotSessions = positiveInteger(options.maxHotSessions, 128, 1_024);
    this.#store = new SqliteMemoryStore(options.databasePath ?? ":memory:", options.sqliteVec);
    this.#llmClient = options.llmClient;
    this.#now = options.now ?? (() => new Date());
    this.#onExtractionError = options.onExtractionError;
  }

  public get sqliteVecLoaded(): boolean {
    return this.#store.sqliteVecLoaded;
  }

  /**
   * 热预取不调用 LLM，也不加载扩展。冷缓存仅从索引读取有限行，随后同一会话
   * 都在内存中评分。performance 预算用于截断评分，而不是用定时器制造竞态。
   */
  public async prefetch(input: {
    sessionId: string;
    userText: string;
    signal: AbortSignal;
  }): Promise<readonly string[]> {
    if (this.#disposed || input.signal.aborted || input.sessionId.trim().length === 0) {
      return [];
    }
    const startedAt = performance.now();
    const memories = this.#readHotMemories(input.sessionId);
    if (input.signal.aborted || memories.length === 0) return [];

    const queryKeywords = new Set(extractKeywords(input.userText));
    const ranked: Array<{ memory: StoredMemory; score: number; position: number }> = [];
    for (let position = 0; position < memories.length; position += 1) {
      // 每 16 行检查一次取消和预算。超限后停止评分，绝不退化成全表扫描。
      if ((position & 15) === 0) {
        if (input.signal.aborted) return [];
        if (performance.now() - startedAt >= MEMORY_PREFETCH_BUDGET_MS) break;
      }
      const memory = memories[position];
      if (memory === undefined) continue;
      const memoryKeywords = new Set(memory.keywords.map((keyword) => keyword.toLowerCase()));
      let overlap = 0;
      for (const keyword of queryKeywords) {
        if (memoryKeywords.has(keyword)) overlap += 1;
      }
      // 没有可索引词时召回最近上下文；有关键词时只返回真正相关的记忆。
      if (queryKeywords.size > 0 && overlap === 0) continue;
      const recencyScore = 1 - position / Math.max(1, memories.length);
      ranked.push({ memory, score: overlap * 10 + recencyScore, position });
    }

    ranked.sort((left, right) => right.score - left.score || left.position - right.position);
    return Object.freeze(ranked
      .slice(0, this.#maxPrefetchResults)
      .map(({ memory }) => memory.summary));
  }

  /**
   * 提交后先做原始轮次的持久化，再异步提取长期记忆。
   * actualBotSpokenText 可以是被语音通道截断后的文本；本方法没有也不会读取草稿字段。
   */
  public async onTurnCommitted(input: {
    sessionId: string;
    userText: string;
    actualBotSpokenText: string;
  }): Promise<Readonly<Record<string, unknown>>> {
    this.#assertActive();
    if (input.sessionId.trim().length === 0) throw new TypeError("sessionId must not be blank.");

    const turn = this.#store.appendTurn({
      sessionId: input.sessionId,
      userText: input.userText,
      actualBotSpokenText: input.actualBotSpokenText,
      committedAt: this.#now().toISOString(),
    });
    const fallback = deterministicExtraction(input.userText, input.actualBotSpokenText);
    let extraction: MemoryExtraction = fallback;
    let extractor: MemoryCommitPatch["extractor"] = "deterministic";

    if (this.#llmClient !== undefined && fallback.shouldRemember) {
      try {
        const result = await this.#llmClient.generateStructured({
          profile: "sidecar_extract",
          systemPrompt: [
            "你是长期记忆提取器。只提取稳定偏好、事实、计划或对后续对话有用的信息。",
            "必须严格依据输入，不得补全被截断的回答，也不得把推测写成事实。",
            "actualBotSpokenText 是实际播报内容，可能已经截断；它不代表未播报草稿。",
            "没有长期价值时 shouldRemember=false，summary 留空。",
          ].join("\n"),
          schema: MemoryExtractionSchema,
          schemaName: "chorus_long_term_memory",
          messages: [{
            role: "user",
            content: JSON.stringify({
              userText: input.userText,
              actualBotSpokenText: input.actualBotSpokenText,
            }),
          }],
          temperature: 0,
          maxOutputTokens: 360,
          disableReasoning: true,
        });
        // 即使客户端有 schema，也在持久化边界再次解析，避免 Fake/自定义客户端绕过约束。
        extraction = MemoryExtractionSchema.parse(result);
        extractor = "llm";
      } catch (error) {
        extraction = fallback;
        extractor = "deterministic";
        try {
          this.#onExtractionError?.(error);
        } catch {
          // 日志/监控回调失败不应破坏确定性降级。
        }
      }
    }

    if (!extraction.shouldRemember) {
      return this.#patch({ turnId: turn.turnId, remembered: false, extractor: "none", keywords: [] });
    }

    // 模型关键词负责语义质量，确定性关键词负责基础可召回性；合并后仍有硬上限。
    const keywords = normalizeKeywords([
      ...extraction.keywords,
      ...fallback.keywords,
    ]);
    const memory = this.#store.saveMemory({
      turnId: turn.turnId,
      sessionId: input.sessionId,
      summary: extraction.summary,
      keywords,
      extractor,
      createdAt: turn.committedAt,
    });
    this.#updateHotCache(memory);
    return this.#patch({ turnId: turn.turnId, remembered: true, extractor, keywords });
  }

  /** 关闭数据库是幂等操作；进程退出前由宿主显式调用。 */
  public dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#hotCache.clear();
    this.#store.close();
  }

  #patch(patch: MemoryCommitPatch): Readonly<Record<string, unknown>> {
    return Object.freeze({ memory: Object.freeze({ ...patch, keywords: Object.freeze([...patch.keywords]) }) });
  }

  #assertActive(): void {
    if (this.#disposed) throw new Error("MemorySidecar has been disposed.");
  }

  #readHotMemories(sessionId: string): readonly StoredMemory[] {
    const cached = this.#hotCache.get(sessionId);
    if (cached !== undefined) {
      // Map 的插入顺序即 LRU 顺序；命中时移到末尾，O(1) 完成。
      this.#hotCache.delete(sessionId);
      this.#hotCache.set(sessionId, cached);
      return cached;
    }

    const loaded = this.#store.listRecentMemories(sessionId, this.#hotCandidateLimit);
    this.#hotCache.set(sessionId, loaded);
    while (this.#hotCache.size > this.#maxHotSessions) {
      const oldest = this.#hotCache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.#hotCache.delete(oldest);
    }
    return loaded;
  }

  #updateHotCache(memory: StoredMemory): void {
    const cached = this.#hotCache.get(memory.sessionId);
    // 未缓存的会话不能仅放入最新一条，否则下一次预取会错误漏掉历史记录。
    if (cached === undefined) return;
    this.#hotCache.delete(memory.sessionId);
    this.#hotCache.set(memory.sessionId, Object.freeze([
      memory,
      ...cached.slice(0, this.#hotCandidateLimit - 1),
    ]));
  }
}
