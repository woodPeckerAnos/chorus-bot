/**
 * 会话级文件化 Append-Only `transcript.json` 持久化与紧急兜底压缩模块。
 *
 * 设计铁律（对比原生 Freehand 的关键改造）：
 * 1. **禁止模型自改历史**：虽然沿用 Freehand 文件化 `transcript.json`（原子 `.tmp + rename`
 *    落盘与崩溃恢复），但绝不读取或采纳模型在 bash 中对 `transcript.json` 的修改，从根源上
 *    杜绝 Cache Thrashing；
 * 2. **Epoch 内严格只追加（Append-Only）**：Epoch 静态头部（活跃工作画布 + 已封存章节目录 +
 *    Priority 护栏 + 可用能力清单）固定在索引 0，整个 Epoch 内只在尾部追加事件批次、模型步进、
 *    配对工具回执与 Meter 行，步步吃满上游前缀缓存；
 * 3. **正常翻页权 100% 归属 `EpochFlipController`**：仅当 `EpochFlipController.commitFlip()`
 *    确认新画布落盘后，才按原子工具调用闭环组重写新 Epoch 的头部与 overlap；
 * 4. **紧急 413 兜底压缩**：移植 Freehand `compaction.py` 的溢出判定与安全边界切分逻辑，
 *    仅在遭遇 HTTP 413 / `context_length_exceeded` 时作为最后保命兜底。
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LlmMessage } from "@chorus-bot/llm";
import { estimateLlmMessageTokens } from "./output-spill.js";
import type { TranscriptFile, TranscriptItem, TranscriptItemKind } from "./types.js";

const SYNTHETIC_MISSING_TOOL_RESULT =
  "[harness] this tool call has no result because the executive process stopped before it returned; re-run if still needed.";

/**
 * 判断一条上游异常是否属于上下文窗口溢出（移植自 Freehand `compaction.py:overflow`）。
 * 明确排除 429/rate-limit，避免把限流误判为上下文超限。
 */
export function isContextOverflowError(error: unknown): boolean {
  const status =
    typeof error === "object" && error !== null && "status" in error
      ? (error as { status?: unknown }).status
      : undefined;
  const responseBody =
    typeof error === "object" && error !== null && "responseBody" in error
      ? String((error as { responseBody?: unknown }).responseBody ?? "")
      : "";
  const message = error instanceof Error ? error.message : String(error ?? "");
  const combined = `${message}\n${responseBody}`;
  if (/rate limit|too many requests|throttl/iu.test(combined)) {
    return false;
  }
  if (status === 413) {
    return true;
  }
  return /context[_ ](?:length|window).*(?:exceed|limit)|exceeds.*context (?:window|length)|maximum context|prompt (?:is )?too long|input token count.*exceeds|maximum prompt length|exceeded model token limit|reduce the length of the messages|context_length_exceeded/iu.test(
    combined,
  );
}

/** 判断上游 HTTP 400 是否由未配对的 `tool_calls`/`tool` 消息导致（崩溃恢复自愈信号）。 */
export function isUnpairedToolCallError(error: unknown): boolean {
  const responseBody =
    typeof error === "object" && error !== null && "responseBody" in error
      ? String((error as { responseBody?: unknown }).responseBody ?? "")
      : "";
  const message = error instanceof Error ? error.message : String(error ?? "");
  const combined = `${message}\n${responseBody}`;
  return /tool_use.*without.*tool_result|no tool output found for function call|must be followed by tool messages responding to each|number of function response parts|not the same number of function calls and responses/iu.test(
    combined,
  );
}

export interface AtomicToolGroupSlice {
  readonly groupId: string;
  readonly items: readonly TranscriptItem[];
  readonly estimatedTokens: number;
}

/**
 * 将线性的 `TranscriptItem[]` 切分为不可拆分的原子工具调用闭环组：
 * - `assistant`（含 `reasoningContent` + `content` + `toolCalls`）必须与所有匹配其 `toolCallId`
 *   的 `role: "tool"` 消息以及紧随其后的 `meter` 行绑定在同一个原子组内；
 * - 任何翻页切片或紧急压缩只能在原子组边界进行，绝不允许拆散 `tool_call` 与 `tool_result`。
 */
export function partitionIntoAtomicGroups(
  items: readonly TranscriptItem[],
): readonly AtomicToolGroupSlice[] {
  const groups: AtomicToolGroupSlice[] = [];
  let i = 0;

  while (i < items.length) {
    const current = items[i]!;
    // Epoch 头部与紧急压缩摘要独立成项，不参与尾部轮次合并。
    if (current.kind === "epoch_header" || current.kind === "compaction_summary") {
      groups.push({
        groupId: current.groupId,
        items: [current],
        estimatedTokens: estimateLlmMessageTokens(current.message),
      });
      i += 1;
      continue;
    }

    const bucket: TranscriptItem[] = [current];
    const pendingToolIds = new Set<string>(
      current.message.role === "assistant"
        ? (current.message.toolCalls?.map((call) => call.id) ?? [])
        : [],
    );
    i += 1;

    // 若当前条为 assistant(toolCalls)，吞入全部配对的 tool_result；即使中间因并发插入其它记录
    // 也会维持到 pendingToolIds 归零为止，并顺带吸收紧随其后的 meter 行。
    while (i < items.length) {
      const next = items[i]!;
      if (pendingToolIds.size > 0) {
        bucket.push(next);
        if (next.message.role === "tool" && next.message.toolCallId !== undefined) {
          pendingToolIds.delete(next.message.toolCallId);
        } else if (next.message.role === "assistant" && next.message.toolCalls) {
          for (const call of next.message.toolCalls) pendingToolIds.add(call.id);
        }
        i += 1;
        continue;
      }
      if (next.kind === "meter") {
        bucket.push(next);
        i += 1;
        continue;
      }
      break;
    }

    let tokens = 0;
    for (const item of bucket) {
      tokens += estimateLlmMessageTokens(item.message);
    }
    groups.push({
      groupId: current.groupId,
      items: Object.freeze(bucket),
      estimatedTokens: tokens,
    });
  }

  return Object.freeze(groups);
}

/**
 * 校验消息序列中不存在孤立的 `role: "tool"`，也不存在缺失配对 `tool` 结果的 `assistant.toolCalls`。
 */
export function validateTranscriptToolPairs(messages: readonly LlmMessage[]): {
  readonly valid: boolean;
  readonly orphanToolResultIds: readonly string[];
  readonly unclosedToolCallIds: readonly string[];
} {
  const seenCallIds = new Set<string>();
  const openCallIds = new Set<string>();
  const orphanToolResultIds: string[] = [];

  for (const msg of messages) {
    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      for (const call of msg.toolCalls) {
        seenCallIds.add(call.id);
        openCallIds.add(call.id);
      }
    } else if (msg.role === "tool") {
      const callId = msg.toolCallId ?? "";
      if (!seenCallIds.has(callId)) {
        orphanToolResultIds.push(callId);
      } else {
        openCallIds.delete(callId);
      }
    }
  }

  return {
    valid: orphanToolResultIds.length === 0 && openCallIds.size === 0,
    orphanToolResultIds: Object.freeze(orphanToolResultIds),
    unclosedToolCallIds: Object.freeze([...openCallIds]),
  };
}

export interface TranscriptStoreOptions {
  readonly sessionId: string;
  /** 可选数据根目录；提供时持久化到 `<dataDirectory>/sessions/<safeId>/transcript.json`。 */
  readonly dataDirectory?: string;
  readonly now?: () => Date;
  readonly createId?: () => string;
}

/**
 * 单会话 Append-Only `transcript.json` 管理器。
 */
export class TranscriptStore {
  public readonly sessionId: string;
  readonly #sessionDir: string | undefined;
  readonly #transcriptPath: string | undefined;
  readonly #outputsDir: string | undefined;
  readonly #now: () => Date;
  readonly #createId: () => string;

  #items: TranscriptItem[] = [];
  #epochIndex = 0;
  #loaded = false;

  public constructor(options: TranscriptStoreOptions) {
    this.sessionId = options.sessionId;
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? (() => randomUUID());
    if (options.dataDirectory !== undefined && options.dataDirectory.trim().length > 0) {
      const safeSessionId = options.sessionId.replace(/[^a-zA-Z0-9_.-]/gu, "_");
      this.#sessionDir = join(options.dataDirectory, "sessions", safeSessionId);
      this.#transcriptPath = join(this.#sessionDir, "transcript.json");
      this.#outputsDir = join(this.#sessionDir, "outputs");
    }
  }

  public get transcriptPath(): string | undefined {
    return this.#transcriptPath;
  }

  public get outputsDir(): string | undefined {
    return this.#outputsDir;
  }

  public get epochIndex(): number {
    return this.#epochIndex;
  }

  public get items(): readonly TranscriptItem[] {
    return this.#items;
  }

  /** 启动/首次唤醒时从磁盘恢复历史 `transcript.json`（只读一次，运行期绝不采纳外部/模型篡改）。 */
  public async loadIfNeeded(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    if (this.#transcriptPath === undefined) return;
    try {
      const raw = await readFile(this.#transcriptPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<TranscriptFile>;
      if (Array.isArray(parsed.items)) {
        this.#items = parsed.items.filter(
          (entry): entry is TranscriptItem =>
            typeof entry === "object" &&
            entry !== null &&
            typeof entry.id === "string" &&
            typeof entry.kind === "string" &&
            typeof entry.message === "object" &&
            entry.message !== null,
        );
      }
      if (typeof parsed.epochIndex === "number" && Number.isInteger(parsed.epochIndex)) {
        this.#epochIndex = Math.max(0, parsed.epochIndex);
      }
      // 崩溃恢复：若上次进程在工具调用中途异常退出，补齐合成 tool_result 保证下次 API 请求合法。
      const repaired = this.repairOpenToolCalls();
      if (repaired > 0) {
        await this.persist();
      }
    } catch {
      // 文件尚不存在或损坏时从空 transcript 起步。
      this.#items = [];
    }
  }

  /**
   * 仅在当前 transcript 为空（新会话首步）时写入 Epoch 静态头部；
   * Epoch 运行期间严禁覆盖已有头部，否则会击穿整条前缀缓存。
   */
  public ensureEpochHeader(headerContent: string): boolean {
    if (this.#items.length > 0) {
      return false;
    }
    const trimmed = headerContent.trim();
    if (trimmed.length === 0) {
      return false;
    }
    this.#items.push({
      id: this.#createId(),
      kind: "epoch_header",
      groupId: `epoch-${this.#epochIndex}-header`,
      createdAt: this.#now().toISOString(),
      message: {
        role: "user",
        content: trimmed,
      },
    });
    return true;
  }

  /** 严格尾部追加一条或多条记录（Epoch 内唯一允许的写操作）。 */
  public append(
    entries: readonly {
      readonly kind: TranscriptItemKind;
      readonly groupId: string;
      readonly message: LlmMessage;
      readonly turnId?: string;
    }[],
  ): readonly TranscriptItem[] {
    const nowIso = this.#now().toISOString();
    const created: TranscriptItem[] = [];
    for (const entry of entries) {
      const item: TranscriptItem = {
        id: this.#createId(),
        kind: entry.kind,
        groupId: entry.groupId,
        createdAt: nowIso,
        message: entry.message,
        ...(entry.turnId === undefined ? {} : { turnId: entry.turnId }),
      };
      this.#items.push(item);
      created.push(item);
    }
    return created;
  }

  /**
   * 仅在 `EpochFlipController.commitFlip()` 确认新画布落盘后调用：
   * 用新的 Epoch 静态头部 + 完整保留的 overlap 原子组 + 水位线后并发新消息原子重建 transcript。
   */
  public async commitEpochRebuild(input: {
    readonly nextEpochIndex: number;
    readonly nextHeaderContent: string;
    readonly retainedItems: readonly TranscriptItem[];
  }): Promise<void> {
    const nextItems: TranscriptItem[] = [];
    const trimmedHeader = input.nextHeaderContent.trim();
    if (trimmedHeader.length > 0) {
      nextItems.push({
        id: this.#createId(),
        kind: "epoch_header",
        groupId: `epoch-${input.nextEpochIndex}-header`,
        createdAt: this.#now().toISOString(),
        message: { role: "user", content: trimmedHeader },
      });
    }
    nextItems.push(...input.retainedItems);
    this.#epochIndex = input.nextEpochIndex;
    this.#items = nextItems;
    this.repairOpenToolCalls();
    await this.persist();
  }

  /**
   * 崩溃恢复工具调用配对修补（移植自 Freehand `Chat.pair_calls`）：
   * 为每一个缺少匹配 `role: "tool"` 的 `assistant.toolCalls` 紧跟其后插入合成错误结果。
   */
  public repairOpenToolCalls(syntheticMessage = SYNTHETIC_MISSING_TOOL_RESULT): number {
    const answered = new Set<string>();
    for (const item of this.#items) {
      if (item.message.role === "tool" && item.message.toolCallId !== undefined) {
        answered.add(item.message.toolCallId);
      }
    }

    let added = 0;
    const repaired: TranscriptItem[] = [];
    const nowIso = this.#now().toISOString();

    for (const item of this.#items) {
      repaired.push(item);
      if (item.message.role === "assistant" && item.message.toolCalls) {
        for (const call of item.message.toolCalls) {
          if (!answered.has(call.id)) {
            repaired.push({
              id: this.#createId(),
              kind: "tool_result",
              groupId: item.groupId,
              createdAt: nowIso,
              ...(item.turnId === undefined ? {} : { turnId: item.turnId }),
              message: {
                role: "tool",
                toolCallId: call.id,
                content: syntheticMessage,
              },
            });
            answered.add(call.id);
            added += 1;
          }
        }
      }
    }

    if (added > 0) {
      this.#items = repaired;
    }
    return added;
  }

  /**
   * 紧急 HTTP 413 / 上下文硬顶保命兜底（非日常翻页路径，仅在模型撞窗口硬墙时触发）：
   * 严格按原子工具调用组边界保留最近 `keepRecentTokens` 内的完整组，
   * 将早期组折叠为单条不可执行的 `<summary>` 兜底块并存档原 transcript。
   */
  public async emergencyCompactOnOverflow(keepRecentTokens: number): Promise<boolean> {
    const groups = partitionIntoAtomicGroups(this.#items);
    const headerGroup =
      groups[0]?.items[0]?.kind === "epoch_header" ? groups[0] : undefined;
    const bodyGroups = headerGroup !== undefined ? groups.slice(1) : groups;
    if (bodyGroups.length <= 1) {
      return false;
    }

    let keptTokens = 0;
    let cutIndex = bodyGroups.length - 1;
    for (let idx = bodyGroups.length - 1; idx >= 0; idx -= 1) {
      const group = bodyGroups[idx]!;
      keptTokens += group.estimatedTokens;
      cutIndex = idx;
      if (keptTokens >= keepRecentTokens && idx > 0) {
        break;
      }
    }
    if (cutIndex <= 0) {
      // 至少折叠最早的一组，避免 413 死循环。
      cutIndex = Math.min(1, bodyGroups.length - 1);
    }
    if (cutIndex <= 0) {
      return false;
    }

    // 归档压缩前的原始 transcript 便于排障审计。
    if (this.#outputsDir !== undefined) {
      try {
        await mkdir(this.#outputsDir, { recursive: true });
        const archivePath = join(
          this.#outputsDir,
          `emergency-compaction-e${this.#epochIndex}-${Date.now()}.json`,
        );
        await writeFile(archivePath, JSON.stringify({ items: this.#items }, null, 2), "utf8");
      } catch {
        // 归档失败不阻断保命压缩。
      }
    }

    const droppedGroups = bodyGroups.slice(0, cutIndex);
    const keptGroups = bodyGroups.slice(cutIndex);
    const summaryLines: string[] = [
      "[EMERGENCY CONTEXT COMPACTION — HTTP 413 FALLBACK]",
      `Earlier ${droppedGroups.length} atomic interaction group(s) were compacted to recover from context overflow. Use \`chorus-mem search\` or \`chorus-mem chapter\` if you need verbatim earlier details.`,
    ];
    for (const group of droppedGroups) {
      for (const item of group.items) {
        if (item.kind === "event_batch" || item.kind === "tool_result") {
          const preview = item.message.content.replace(/\s+/gu, " ").trim().slice(0, 180);
          if (preview.length > 0) {
            summaryLines.push(`- [${item.kind}] ${preview}`);
          }
        }
      }
    }

    const summaryItem: TranscriptItem = {
      id: this.#createId(),
      kind: "compaction_summary",
      groupId: `emergency-compact-${Date.now()}`,
      createdAt: this.#now().toISOString(),
      message: {
        role: "user",
        content: summaryLines.slice(0, 24).join("\n"),
      },
    };

    this.#items = [
      ...(headerGroup !== undefined ? headerGroup.items : []),
      summaryItem,
      ...keptGroups.flatMap((g) => g.items),
    ];
    this.repairOpenToolCalls();
    await this.persist();
    return true;
  }

  /** 返回按线缆顺序投影的只读 `LlmMessage[]`。 */
  public toLlmMessages(): readonly LlmMessage[] {
    return this.#items.map((item) => item.message);
  }

  /** 返回当前 transcript 的物理估算 Token 总数。 */
  public estimateTokens(): number {
    let total = 0;
    for (const item of this.#items) {
      total += estimateLlmMessageTokens(item.message);
    }
    return total;
  }

  /** 使用 `.tmp + rename` 原子持久化 `transcript.json`（与 Freehand `write_json` 一致）。 */
  public async persist(): Promise<void> {
    if (this.#transcriptPath === undefined || this.#sessionDir === undefined) {
      return;
    }
    await mkdir(this.#sessionDir, { recursive: true });
    const payload: TranscriptFile = {
      version: 1,
      sessionId: this.sessionId,
      epochIndex: this.#epochIndex,
      updatedAt: this.#now().toISOString(),
      items: this.#items,
    };
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    const tempPath = `${this.#transcriptPath}.tmp.${process.pid}.${Date.now()}`;
    await writeFile(tempPath, serialized, "utf8");
    await rename(tempPath, this.#transcriptPath);
  }
}
