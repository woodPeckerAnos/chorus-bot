import { z } from "zod";
import type {
  CognitiveSidecar,
  MemoryRecallPayload,
  RecalledMemoryNode,
} from "@chorus-bot/contracts";
import { MemoryColdStore } from "./memory-cold-store.js";
import { MemoryDatabase } from "./memory-db.js";
import { MissRecallAuditor } from "./miss-recall-auditor.js";
import { PragmaticTelemetryTracker } from "./pragmatic-telemetry.js";
import { PriorityRuleStore } from "./priority-rule-store.js";
import { preprocessForMemory } from "./text.js";
import type {
  MemoryCommitPatch,
  MemorySidecarOptions,
  MemoryV2MindStateProjection,
} from "./types.js";
import {
  CanvasEditOpSchema,
  WorkingCanvasManager,
  type WorkingCanvasLimits,
} from "./working-canvas-manager.js";

/**
 * Autonomous 记忆整理计划 Schema（严格零语义分类枚举、零修订原因枚举）。
 *
 * 仅提供三个极简原语：
 * 1. `canvasEdits` + `referencedNodeIdsToAdd`：局部编辑自由有界画布；
 * 2. `archiveNodes`：向不可变冷库归档新事实（必须带原文 evidenceQuote）；
 * 3. `annotateNodes`：为已有冷库节点追加非破坏性自由备注。
 *
 * Priority 护栏层规则完全不在此 Schema 中，模型无权修改或删除 Priority 层。
 */
export const AutonomousMemoryPlanSchema = z.object({
  canvasEdits: z.array(CanvasEditOpSchema).default([]),
  referencedNodeIdsToAdd: z.array(z.string().trim().min(1)).default([]),
  archiveNodes: z.array(z.object({
    content: z.string().trim().min(1).max(600),
    evidenceQuote: z.string().min(1),
    contextBrief: z.string().trim().max(240).optional(),
    eventTime: z.string().trim().max(80).optional(),
    corroboratesNodeId: z.string().trim().min(1).optional(),
  })).default([]),
  annotateNodes: z.array(z.object({
    targetNodeId: z.string().trim().min(1),
    note: z.string().trim().min(1).max(480),
  })).default([]),
});
export type AutonomousMemoryPlan = z.infer<typeof AutonomousMemoryPlanSchema>;

const CompactionPlanSchema = z.object({
  canvasEdits: z.array(CanvasEditOpSchema).min(1),
});

/**
 * 构造 Autonomous Memory Planner 系统提示词。
 *
 * 设计约束（最小护栏 + 模型放权）：
 * 1. 语言中性：要求画布、归档与备注自然保持与输入对话一致的语言，避免强迫模型用中文总结英文对话；
 * 2. 对称原语：提供增量 `append` / `replace` 与整块 `rewrite`，让模型在画布凌乱或逼近上限时自主重组；
 * 3. 客观水位：如实告知 `targetChars` / `softLimitChars` / `hardLimitChars` 物理水位，不写死机械删除策略。
 */
function buildPlannerSystemPrompt(limits: WorkingCanvasLimits, overSoftLimit: boolean): string {
  const lines = [
    "You are the asynchronous Autonomous Memory Planner for Chorus Bot.",
    "Maintain three things: (1) update the bounded Working Canvas (`canvasEdits`), (2) archive durable details to the immutable cold store (`archiveNodes`), and (3) append non-destructive annotations to existing cold-store nodes when facts evolve or need clarification (`annotateNodes`).",
    "Language: naturally write and maintain the Working Canvas, archived notes, and annotations in the same language as the input conversation (do not translate an English conversation into Chinese, or vice versa).",
    "Output strictly valid JSON matching this exact schema (do NOT rename keys):",
    '{"canvasEdits":[{"op":"append","newText":"..."} | {"op":"replace","oldText":"exact substring from currentCanvas.markdown","newText":"..."} | {"op":"rewrite","content":"full reorganized canvas markdown"}],"referencedNodeIdsToAdd":["nodeId"],"archiveNodes":[{"content":"...","evidenceQuote":"verbatim substring from userText","contextBrief":"optional","eventTime":"optional","corroboratesNodeId":"optional"}],"annotateNodes":[{"targetNodeId":"existingNodeId","note":"evolution/clarification note"}]}',
    "Field reminders: `append` and `replace` use `newText`; `rewrite` uses `content` (replacing the entire canvas atomically); `replace.oldText` must match `currentCanvas.markdown` verbatim; `annotateNodes` uses `targetNodeId`.",
    "Never fabricate facts the user did not say: every `archiveNodes[i].evidenceQuote` must be a verbatim contiguous substring of `userText` (never bot replies or quoted blocks).",
    "Skip pure filler, jokes, or meta-chatter about the bot with no lasting value; output empty arrays [] when nothing warrants an update.",
    "Canvas structure is completely free-form. Keep information density high; when the canvas grows cluttered, redundant, or approaches the capacity limit, you may use `rewrite` to cleanly reorganize, merge, and condense it in one step.",
    `Objective canvas meter reference: comfortable target ${limits.targetChars} chars | soft watermark ${limits.softLimitChars} chars | hard physical ceiling ${limits.hardLimitChars} chars (edits exceeding ${limits.hardLimitChars} chars are rejected by the storage boundary).`,
    "Priority-layer directives are managed separately by the system guardrail; you have no write access to them and need not duplicate them on the canvas.",
    "If `missedRecallCandidates` is present in the input, the user corrected or reiterated an older cold-store record not covered by the canvas: promote the relevant clue onto the canvas and include its `nodeId` in `referencedNodeIdsToAdd`.",
  ];
  if (overSoftLimit) {
    lines.push(
      `[Capacity Meter Notice] The canvas is currently above the soft watermark (${limits.softLimitChars} chars; comfortable target ${limits.targetChars} chars; hard physical ceiling ${limits.hardLimitChars} chars). Use \`rewrite\` to merge overlapping entries and shorten older phrasing down toward ~${limits.targetChars} chars so both existing highlights and new updates fit comfortably within the ${limits.hardLimitChars}-char physical ceiling.`,
    );
  }
  return lines.join("\n");
}

/**
 * V2 记忆认知侧车。
 *
 * 三层物理隔离：
 * - Priority 层（`priorityRules`）：仅允许显式确定性 CRUD，异步整理器无写权限；
 * - Autonomous 层（`canvasManager` + `pragmatics` + `missAuditor`）：无枚举自由有界画布 + 零 LLM 客观语用遥测 + 漏检冷库反查；
 * - Substrate 层（`coldStore`）：不可变冷库 + 非破坏性备注 + 在线 Embedding RRF 混合检索与平滑字面降级。
 */
export class MemorySidecar implements CognitiveSidecar {
  public readonly sidecarId = "memory";

  readonly #db: MemoryDatabase;
  readonly #llmClient: MemorySidecarOptions["llmClient"];
  readonly #extractionSignal: AbortSignal | undefined;
  readonly #now: () => Date;
  readonly #onExtractionError: MemorySidecarOptions["onExtractionError"];
  readonly #onCanvasWarning: MemorySidecarOptions["onCanvasWarning"];

  public readonly priorityRules: PriorityRuleStore;
  public readonly coldStore: MemoryColdStore;
  public readonly canvasManager: WorkingCanvasManager;
  public readonly pragmatics: PragmaticTelemetryTracker;
  public readonly missAuditor: MissRecallAuditor;

  /** 记录本轮通过显式 `memory_recall` 查回的节点，供同轮异步整理与漏检去重消费。 */
  readonly #recentRecalls = new Map<string, readonly RecalledMemoryNode[]>();
  #disposed = false;

  public constructor(options: MemorySidecarOptions = {}) {
    this.#now = options.now ?? (() => new Date());
    this.#llmClient = options.llmClient;
    this.#extractionSignal = options.extractionSignal;
    this.#onExtractionError = options.onExtractionError;
    this.#onCanvasWarning = options.onCanvasWarning;

    this.#db = new MemoryDatabase(options.database ?? options.databasePath ?? ":memory:");
    this.priorityRules = new PriorityRuleStore(this.#db, { now: this.#now });
    this.coldStore = new MemoryColdStore(this.#db, {
      ...(options.llmClient !== undefined ? { embedClient: options.llmClient } : {}),
      ...(options.embedTimeoutMs !== undefined ? { embedTimeoutMs: options.embedTimeoutMs } : {}),
      now: this.#now,
      ...(options.onExtractionError !== undefined ? { onEmbeddingError: options.onExtractionError } : {}),
    });
    this.canvasManager = new WorkingCanvasManager(this.#db, {
      ...(options.canvasLimits !== undefined ? { limits: options.canvasLimits } : {}),
      now: this.#now,
    });
    this.pragmatics = new PragmaticTelemetryTracker(this.#db, { now: this.#now });
    this.missAuditor = new MissRecallAuditor(this.#db, this.coldStore, { now: this.#now });
  }

  /**
   * 0ms 同步读取当前会话的 V2 MindState 投影（Priority 规则 + 当前画布 + 语用遥测）。
   * 不调用 LLM，不调用在线 Embedding，供内核热路径直接挂载。
   */
  public getSessionProjection(sessionId: string): MemoryV2MindStateProjection {
    if (this.#disposed || sessionId.trim().length === 0) {
      return { priorityDirectives: [], pragmaticTelemetry: [] };
    }
    const priorityDirectives = this.priorityRules.listActiveDirectives(sessionId);
    const workingCanvas = this.canvasManager.getCurrentSnapshot(sessionId);
    const pragmaticTelemetry = workingCanvas === undefined
      ? []
      : this.pragmatics.getTelemetry(sessionId, workingCanvas.contentMarkdown, this.#now());

    return Object.freeze({
      priorityDirectives,
      ...(workingCanvas !== undefined ? { workingCanvas } : {}),
      pragmaticTelemetry,
    });
  }

  /** 记录本轮通过显式 `memory_recall` 召回的节点，供同轮 `onTurnCommitted` 消费。 */
  public recordExplicitRecall(sessionId: string, payload: MemoryRecallPayload): void {
    if (this.#disposed || payload.nodes.length === 0) return;
    const existing = this.#recentRecalls.get(sessionId) ?? [];
    const byId = new Map<string, RecalledMemoryNode>();
    for (const node of [...existing, ...payload.nodes]) {
      byId.set(node.nodeId, node);
    }
    this.#recentRecalls.set(sessionId, Object.freeze([...byId.values()]));
  }

  /**
   * V2 停用旧的每轮被动关键词预取热路径：保持 CognitiveSidecar 接口兼容，
   * 0ms 同步返回空数组，热上下文统一通过 `getSessionProjection()` 挂载到 MindState 专属槽位。
   */
  public async prefetch(_input: {
    sessionId: string;
    userText: string;
    signal: AbortSignal;
  }): Promise<readonly string[]> {
    return [];
  }

  /**
   * 轮次提交后的异步记忆闭环：
   * 1) 原始轮次落盘；
   * 2) 前置清洗 + 零 LLM 语用遥测更新；
   * 3) 漏检冷库反查；
   * 4) 异步自主整理（冷库归档 / 非破坏性备注 / 自由画布编辑与硬上限 1 次收缩重试）；
   * 5) 产出最新 V2 投影补丁供内核同步刷新 MindState。
   */
  public async onTurnCommitted(input: {
    sessionId: string;
    userText: string;
    actualBotSpokenText: string;
  }): Promise<Readonly<Record<string, unknown>>> {
    this.#assertActive();
    if (input.sessionId.trim().length === 0) {
      throw new TypeError("sessionId must not be blank.");
    }

    const committedAt = this.#now().toISOString();
    const turn = this.#db.appendTurn({
      sessionId: input.sessionId,
      userText: input.userText,
      actualBotSpokenText: input.actualBotSpokenText,
      committedAt,
    });
    const currentSeq = turn.turnId;
    const turnIdStr = `turn:${currentSeq}`;

    const preprocessed = preprocessForMemory(input.userText);
    const recentlyRecalled = this.#consumeRecentRecalls(input.sessionId);

    // 无论本轮是否需要语义整理，都先更新零 LLM 客观语用遥测。
    const canvasBefore = this.canvasManager.getCurrentSnapshot(input.sessionId);
    if (canvasBefore !== undefined && canvasBefore.contentMarkdown.length > 0) {
      this.pragmatics.recordTurn({
        sessionId: input.sessionId,
        canvasMarkdown: canvasBefore.contentMarkdown,
        ownUtterance: preprocessed.ownUtterance,
        actualBotSpokenText: input.actualBotSpokenText,
        seq: currentSeq,
        now: this.#now(),
      });
    }

    if (!preprocessed.shouldExtract) {
      return this.#buildCommitResult(input.sessionId, {
        turnId: currentSeq,
        remembered: false,
        archivedNodeIds: [],
        annotatedNodeIds: [],
        canvasVersion: canvasBefore?.canvasVersion ?? 0,
        canvasUpdated: false,
        missedAuditCount: 0,
      });
    }

    // 漏检冷库反查（在事务外运行，遵循 extractionSignal 停机中止）。
    const missedCandidates = await this.missAuditor.auditTurn({
      sessionId: input.sessionId,
      turnId: turnIdStr,
      detectedSeq: currentSeq,
      ownUtterance: preprocessed.ownUtterance,
      currentCanvasReferencedNodeIds: canvasBefore?.referencedNodeIds ?? [],
      recalledNodeIdsInTurn: recentlyRecalled.map((node) => node.nodeId),
      ...(this.#extractionSignal !== undefined ? { signal: this.#extractionSignal } : {}),
    });

    const archivedNodeIds: string[] = [];
    const annotatedNodeIds: string[] = [];
    let canvasUpdated = false;
    let canvasVersion = canvasBefore?.canvasVersion ?? 0;

    if (this.#llmClient !== undefined && !(this.#extractionSignal?.aborted ?? false)) {
      try {
        const plan = await this.#planAutonomousUpdate({
          currentCanvasMarkdown: canvasBefore?.contentMarkdown ?? "",
          currentChars: canvasBefore?.charCount ?? 0,
          overSoftLimit: this.canvasManager.isOverSoftLimit(canvasBefore),
          ownUtterance: preprocessed.ownUtterance,
          actualBotSpokenText: input.actualBotSpokenText,
          missedCandidates,
          recentlyRecalled,
        });

        // 1. 冷库归档（每条均在事务外计算 Embedding，并强制校验 evidenceQuote 归属）。
        for (const item of plan.archiveNodes) {
          if (this.#extractionSignal?.aborted) break;
          const result = await this.coldStore.archiveNode({
            sessionId: input.sessionId,
            content: item.content,
            evidenceQuote: item.evidenceQuote,
            ownUtterance: preprocessed.ownUtterance,
            turnId: turnIdStr,
            createdSeq: currentSeq,
            ...(item.contextBrief !== undefined ? { contextBrief: item.contextBrief } : {}),
            ...(item.eventTime !== undefined ? { eventTime: item.eventTime } : {}),
            ...(item.corroboratesNodeId !== undefined ? { corroboratesNodeId: item.corroboratesNodeId } : {}),
            ...(this.#extractionSignal !== undefined ? { signal: this.#extractionSignal } : {}),
          });
          if (result.accepted) {
            archivedNodeIds.push(result.nodeId);
          }
        }

        // 2. 非破坏性自由备注（绝不篡改原节点 content）。
        for (const item of plan.annotateNodes) {
          const added = this.coldStore.addAnnotation({
            sessionId: input.sessionId,
            targetNodeId: item.targetNodeId,
            note: item.note,
            sourceTurnId: turnIdStr,
            createdSeq: currentSeq,
          });
          if (added !== null) {
            annotatedNodeIds.push(item.targetNodeId);
          }
        }

        // 3. 自由画布局部编辑（含超 hardLimitChars 最多 1 次收缩重试与失败回滚）。
        const nodeRefsToAdd = [
          ...plan.referencedNodeIdsToAdd,
          ...archivedNodeIds,
        ];
        if (plan.canvasEdits.length > 0 || nodeRefsToAdd.length > 0) {
          const applied = await this.#applyCanvasWithCompactionRetry({
            sessionId: input.sessionId,
            edits: plan.canvasEdits,
            referencedNodeIdsToAdd: nodeRefsToAdd,
            triggerReason: missedCandidates.length > 0 ? "miss_recall_promotion" : "turn_committed",
            triggerSeq: currentSeq,
            currentCanvasMarkdown: canvasBefore?.contentMarkdown ?? "",
          });
          if (applied !== null) {
            canvasVersion = applied.canvasVersion;
            canvasUpdated = applied.changed;
          }
        }
      } catch (error) {
        this.#reportExtractionError(error);
      }
    }

    // 若画布本轮新增了线索，补录一次本轮语用遥测。
    const canvasAfter = this.canvasManager.getCurrentSnapshot(input.sessionId);
    if (canvasUpdated && canvasAfter !== undefined && canvasAfter.contentMarkdown.length > 0) {
      this.pragmatics.recordTurn({
        sessionId: input.sessionId,
        canvasMarkdown: canvasAfter.contentMarkdown,
        ownUtterance: preprocessed.ownUtterance,
        actualBotSpokenText: input.actualBotSpokenText,
        seq: currentSeq,
        now: this.#now(),
      });
    }

    const remembered = archivedNodeIds.length > 0 || annotatedNodeIds.length > 0 || canvasUpdated;
    return this.#buildCommitResult(input.sessionId, {
      turnId: currentSeq,
      remembered,
      archivedNodeIds,
      annotatedNodeIds,
      canvasVersion,
      canvasUpdated,
      missedAuditCount: missedCandidates.length,
    });
  }

  /** 关闭数据库（幂等；若借用主库连接则为空操作）。 */
  public dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#recentRecalls.clear();
    this.#db.close();
  }

  async #planAutonomousUpdate(input: {
    readonly currentCanvasMarkdown: string;
    readonly currentChars: number;
    readonly overSoftLimit: boolean;
    readonly ownUtterance: string;
    readonly actualBotSpokenText: string;
    readonly missedCandidates: readonly RecalledMemoryNode[];
    readonly recentlyRecalled: readonly RecalledMemoryNode[];
  }): Promise<AutonomousMemoryPlan> {
    if (this.#llmClient === undefined) {
      return { canvasEdits: [], referencedNodeIdsToAdd: [], archiveNodes: [], annotateNodes: [] };
    }
    const limits = this.canvasManager.limits;
    const nowIso = this.#now().toISOString();
    const payload: Record<string, unknown> = {
      sessionTimestamp: nowIso,
      currentCanvas: {
        markdown: input.currentCanvasMarkdown,
        charCount: input.currentChars,
        remainingHeadroomChars: Math.max(0, limits.hardLimitChars - input.currentChars),
        targetChars: limits.targetChars,
        softLimitChars: limits.softLimitChars,
        hardLimitChars: limits.hardLimitChars,
        overSoftLimit: input.overSoftLimit,
      },
      userText: input.ownUtterance,
      actualBotSpokenText: input.actualBotSpokenText,
    };
    if (input.missedCandidates.length > 0) {
      payload["missedRecallCandidates"] = input.missedCandidates.map((node) => ({
        nodeId: node.nodeId,
        content: node.content,
        evidenceQuote: node.evidenceQuote,
        eventTime: node.eventTime,
        annotations: node.annotations.map((ann) => ({
          seq: ann.createdSeq,
          note: ann.note,
        })),
      }));
    }
    if (input.recentlyRecalled.length > 0) {
      payload["recentlyRecalledNodes"] = input.recentlyRecalled.map((node) => ({
        nodeId: node.nodeId,
        content: node.content,
        annotations: node.annotations.map((ann) => ann.note),
      }));
    }

    const raw = await this.#llmClient.generateStructured({
      profile: "sidecar_extract",
      systemPrompt: buildPlannerSystemPrompt(limits, input.overSoftLimit),
      schema: AutonomousMemoryPlanSchema,
      schemaName: "chorus_autonomous_memory_plan",
      messages: [{ role: "user", content: JSON.stringify(payload) }],
      temperature: 0,
      // 预留足够输出预算以容纳最高 2200 字符的完整 rewrite + 少量备注/归档 JSON，避免中途截断。
      maxOutputTokens: 1_800,
      disableReasoning: true,
      ...(this.#extractionSignal !== undefined ? { signal: this.#extractionSignal } : {}),
    });
    return AutonomousMemoryPlanSchema.parse(raw);
  }

  async #applyCanvasWithCompactionRetry(input: {
    readonly sessionId: string;
    readonly edits: AutonomousMemoryPlan["canvasEdits"];
    readonly referencedNodeIdsToAdd: readonly string[];
    readonly triggerReason: string;
    readonly triggerSeq: number;
    readonly currentCanvasMarkdown: string;
  }): Promise<{ readonly canvasVersion: number; readonly changed: boolean } | null> {
    const first = this.canvasManager.applyEdits({
      sessionId: input.sessionId,
      edits: input.edits,
      referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
      triggerReason: input.triggerReason,
      triggerSeq: input.triggerSeq,
    });

    if (first.ok) {
      return { canvasVersion: first.snapshot.canvasVersion, changed: first.changed };
    }
    if (first.reason !== "hard_limit_exceeded") {
      this.#reportCanvasWarning(
        `Canvas edit rejected (${first.reason}): oldText not found in current canvas.`,
      );
      return null;
    }

    // 超出硬上限：允许最多 1 次模型收缩重试，明确告知当前字数与超限差值。
    if (this.#llmClient === undefined || (this.#extractionSignal?.aborted ?? false)) {
      this.#reportCanvasWarning(
        `Canvas edit exceeded hardLimitChars (${first.currentChars}/${first.hardLimitChars}, excess ${first.excessChars}); rolled back.`,
      );
      return null;
    }

    try {
      const limits = this.canvasManager.limits;
      const keepRatioPct = Math.max(30, Math.min(85, Math.round((limits.targetChars / first.currentChars) * 100)));
      const retryRaw = await this.#llmClient.generateStructured({
        profile: "sidecar_extract",
        systemPrompt: [
          "The previous Working Canvas edit exceeded the hard physical character ceiling and was rejected.",
          `Objective meter feedback: attemptedDraftMarkdown length=${first.currentChars} chars, hardLimitChars=${first.hardLimitChars} chars, excess=${first.excessChars} chars (comfortable target=${limits.targetChars} chars, softLimitChars=${limits.softLimitChars} chars).`,
          `Use \`{"op":"rewrite","content":"..."}\` to condense \`attemptedDraftMarkdown\` down to roughly ${keepRatioPct}% of its current length (around ~${limits.targetChars} chars, strictly <= ${limits.hardLimitChars} chars) so it stays well within the physical ceiling while incorporating the latest session updates and preserving the same language.`,
          'Strict JSON schema: {"canvasEdits":[{"op":"rewrite","content":"..."}]}.',
        ].join("\n"),
        schema: CompactionPlanSchema,
        schemaName: "chorus_canvas_compaction",
        messages: [{
          role: "user",
          content: JSON.stringify({
            currentCanvasMarkdown: input.currentCanvasMarkdown,
            attemptedDraftMarkdown: first.attemptedContent,
            currentChars: first.currentChars,
            hardLimitChars: first.hardLimitChars,
            excessChars: first.excessChars,
            targetChars: limits.targetChars,
            softLimitChars: limits.softLimitChars,
          }),
        }],
        temperature: 0,
        maxOutputTokens: 1_600,
        disableReasoning: true,
        ...(this.#extractionSignal !== undefined ? { signal: this.#extractionSignal } : {}),
      });
      const retryPlan = CompactionPlanSchema.parse(retryRaw);
      const second = this.canvasManager.applyEdits({
        sessionId: input.sessionId,
        edits: retryPlan.canvasEdits,
        referencedNodeIdsToAdd: input.referencedNodeIdsToAdd,
        triggerReason: "COMPACT",
        triggerSeq: input.triggerSeq,
      });
      if (second.ok) {
        return { canvasVersion: second.snapshot.canvasVersion, changed: second.changed };
      }
      this.#reportCanvasWarning(
        `Canvas compaction retry still rejected (${second.reason}); keeping previous snapshot.`,
      );
      return null;
    } catch (error) {
      this.#reportExtractionError(error);
      this.#reportCanvasWarning("Canvas compaction retry failed; keeping previous snapshot.");
      return null;
    }
  }

  #consumeRecentRecalls(sessionId: string): readonly RecalledMemoryNode[] {
    const items = this.#recentRecalls.get(sessionId) ?? [];
    this.#recentRecalls.delete(sessionId);
    return items;
  }

  #buildCommitResult(
    sessionId: string,
    patch: MemoryCommitPatch,
  ): Readonly<Record<string, unknown>> {
    const projection = this.getSessionProjection(sessionId);
    return Object.freeze({
      memory: Object.freeze({
        ...patch,
        archivedNodeIds: Object.freeze([...patch.archivedNodeIds]),
        annotatedNodeIds: Object.freeze([...patch.annotatedNodeIds]),
      }),
      v2Projection: projection,
    });
  }

  #assertActive(): void {
    if (this.#disposed) {
      throw new Error("MemorySidecar has been disposed.");
    }
  }

  #reportExtractionError(error: unknown): void {
    try {
      this.#onExtractionError?.(error);
    } catch {
      // 观测回调异常不破坏降级路径。
    }
  }

  #reportCanvasWarning(warning: string): void {
    try {
      this.#onCanvasWarning?.(warning);
    } catch {
      // 忽略告警回调异常。
    }
  }
}
