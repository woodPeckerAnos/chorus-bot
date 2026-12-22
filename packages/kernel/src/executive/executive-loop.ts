/**
 * Freehand 事件化常驻控制面主循环（`FreehandExecutiveLoop`）。
 *
 * 将 Freehand 原生极简 ReAct 循环以 TypeScript 1:1 思想移植并针对实时 IM Bot 做事件化演进：
 * 1. **唤醒-步进-休眠状态机（SLEEP <-> ACTIVE）**：
 *    - 平常休眠零 LLM 开销；任意事件入队 `EventInbox` 立即单飞唤醒；
 *    - 每步推理前自动排空 `EventInbox` 并封装为结构化增量批次追加到 `transcript.json`；
 *    - 单次唤醒受 Ring 0 防死循环护栏 `maxStepsPerWake`（默认 8）保护；
 * 2. **零多余空转休眠优化**：
 *    - 当模型不再发出 `tool_calls`，或本步执行的 `bash` 命令包含 `chorus speak --yield`
 *      且此时 `EventInbox` 为空时，主循环立即转入 `SLEEP`，省去多跑一轮确认休眠的无用调用；
 *    - 若工具/发言执行期间有新用户消息或 `JOB_FINISHED` 落入 `EventInbox`，则立刻衔接下一轮步进；
 * 3. **热缓存前缀不变性与 V2.2b 记忆侧车无缝接合**：
 *    - 会话级稳定 `prompt_cache_key` / `session_id` 请求头随每次模型调用发送；
 *    - Epoch 内严格 Append-Only（严禁模型自改历史）；正常翻页权 100% 归属 `EpochFlipController`
 *      与变体 A `CacheSafeForkConsolidator`（原样保留 `tools: [BASH_TOOL]` 与推理开关）；
 *    - 仅在 HTTP 413 / 上下文溢出时启用 Freehand 式紧急兜底压缩。
 */
import { createHash, randomUUID } from "node:crypto";
import { EffectScope } from "@chorus-bot/contracts";
import {
  computeCacheHitRate,
  type LlmClient,
  type LlmCompletionResponse,
  type LlmMessage,
  type LlmToolCall,
  type ModelProfile,
} from "@chorus-bot/llm";
import type { EpochFlipController, InFlightEpochFlip } from "../epoch-flip-controller.js";
import { EventizedBashRunner } from "./bash-runner.js";
import {
  BASH_TOOL,
  buildEpochStaticHeader,
  EXECUTIVE_SYSTEM_PROMPT,
  formatExecutiveMeterLine,
} from "./bash-tool.js";
import { EventInbox, formatEventBatchForTranscript } from "./event-inbox.js";
import {
  isContextOverflowError,
  isUnpairedToolCallError,
  partitionIntoAtomicGroups,
  TranscriptStore,
} from "./transcript-store.js";
import type {
  ExecutiveEpochConsolidateHandler,
  ExecutiveForkStablePrefix,
  ExecutiveJobBridge,
  ExecutiveLoopOptions,
  ExecutiveLoopPhase,
  ExecutiveLoopProgressEvent,
  ExecutiveLoopStateSnapshot,
  ExecutiveLoopStatus,
  ExecutiveMemoryBridge,
  InboxEvent,
  InboxEventInput,
} from "./types.js";

const DEFAULT_MAX_STEPS_PER_WAKE = 8;
const DEFAULT_EXECUTIVE_PROFILE: ModelProfile = "slow_planner";
const DEFAULT_EMERGENCY_KEEP_TOKENS = 12_000;

interface MutableSessionRuntime {
  readonly sessionId: string;
  /** 确定性会话级缓存亲和 UUID 样式键，跨步、跨唤醒与变体 A Fork 整理共享。 */
  readonly cacheSessionKey: string;
  readonly scope: EffectScope;
  readonly inbox: EventInbox;
  readonly transcript: TranscriptStore;
  status: ExecutiveLoopStatus;
  phase: ExecutiveLoopPhase;
  phaseLabel: string;
  totalSteps: number;
  stepsInCurrentWake: number;
  lastContextTokens: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  activeWakePromise?: Promise<void>;
  wakeAbortController?: AbortController;
  lastTurnId?: string;
  lastUserText?: string;
  lastAmbientNotes?: readonly string[];
  committedSeqCounter: number;
  /** 上一次写入 EpochFlipController 时在 `transcript.items` 中的末尾偏移，保证本轮原子切片无缝衔接。 */
  lastEpochRecordedItemIndex: number;
  updatedAt: string;
}

/** 为每个 sessionId 生成稳定的 UUID v4 形态亲和键，兼顾各类上游网关对 `session_id` 格式的要求。 */
function deriveStableCacheSessionKey(sessionId: string): string {
  const hex = createHash("sha256").update(`chorus-exec:${sessionId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * 常驻事件化控制面核心类（按 sessionId 隔离状态、收件箱、transcript 与单飞执行循环）。
 */
export class FreehandExecutiveLoop {
  readonly #llmClient: LlmClient;
  readonly #memoryBridge: ExecutiveMemoryBridge | undefined;
  readonly #jobBridge: ExecutiveJobBridge | undefined;
  readonly #epochController: EpochFlipController | undefined;
  readonly #onEpochConsolidate: ExecutiveEpochConsolidateHandler | undefined;
  readonly #listAvailableCapabilities: ExecutiveLoopOptions["listAvailableCapabilities"];
  readonly #bashRunner: EventizedBashRunner;
  readonly #scope: EffectScope;
  readonly #profile: ModelProfile;
  readonly #disableReasoning: boolean;
  readonly #maxStepsPerWake: number;
  readonly #emergencyCompactKeepTokens: number;
  readonly #contextWindowTokens: number | undefined;
  readonly #dataDirectory: string | undefined;
  readonly #onProgress: ExecutiveLoopOptions["onProgress"];
  readonly #onStateChange: ExecutiveLoopOptions["onStateChange"];
  readonly #onThoughtDelta: ExecutiveLoopOptions["onThoughtDelta"];
  readonly #onStepCompleted: ExecutiveLoopOptions["onStepCompleted"];
  readonly #onTurnCommitted: ExecutiveLoopOptions["onTurnCommitted"];
  readonly #onError: ExecutiveLoopOptions["onError"];
  readonly #now: () => Date;
  readonly #createId: () => string;

  readonly #sessions = new Map<string, MutableSessionRuntime>();
  #disposed = false;

  public constructor(options: ExecutiveLoopOptions) {
    this.#llmClient = options.llmClient;
    this.#memoryBridge = options.memoryBridge;
    this.#jobBridge = options.jobBridge;
    this.#epochController = options.epochController;
    this.#onEpochConsolidate = options.onEpochConsolidate;
    this.#listAvailableCapabilities = options.listAvailableCapabilities;
    this.#scope = options.parentScope?.fork("executive-loop") ?? new EffectScope("executive-loop");
    this.#profile = options.config?.profile ?? DEFAULT_EXECUTIVE_PROFILE;
    this.#disableReasoning = options.config?.disableReasoning ?? false;
    this.#maxStepsPerWake = Math.max(
      1,
      Math.floor(options.config?.maxStepsPerWake ?? DEFAULT_MAX_STEPS_PER_WAKE),
    );
    this.#emergencyCompactKeepTokens = Math.max(
      1_000,
      Math.floor(options.config?.emergencyCompactKeepTokens ?? DEFAULT_EMERGENCY_KEEP_TOKENS),
    );
    this.#contextWindowTokens = options.config?.contextWindowTokens;
    this.#dataDirectory = options.config?.dataDirectory;
    this.#onProgress = options.onProgress;
    this.#onStateChange = options.onStateChange;
    this.#onThoughtDelta = options.onThoughtDelta;
    this.#onStepCompleted = options.onStepCompleted;
    this.#onTurnCommitted = options.onTurnCommitted;
    this.#onError = options.onError;
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? (() => randomUUID());

    this.#bashRunner = new EventizedBashRunner({
      ...(options.memoryBridge === undefined ? {} : { memoryBridge: options.memoryBridge }),
      ...(options.talkerBridge === undefined ? {} : { talkerBridge: options.talkerBridge }),
      ...(options.interactionBridge === undefined
        ? {}
        : { interactionBridge: options.interactionBridge }),
      ...(options.jobBridge === undefined ? {} : { jobBridge: options.jobBridge }),
      ...(options.config?.toolOutputMaxChars === undefined
        ? {}
        : { toolOutputMaxChars: options.config.toolOutputMaxChars }),
      ...(options.config?.shellGraceMs === undefined
        ? {}
        : { shellGraceMs: options.config.shellGraceMs }),
      ...(options.config?.defaultShellTimeoutMs === undefined
        ? {}
        : { defaultShellTimeoutMs: options.config.defaultShellTimeoutMs }),
      ...(options.config?.workdir === undefined ? {} : { workdir: options.config.workdir }),
      ...(options.onWarning === undefined ? {} : { onWarning: options.onWarning }),
    });

    this.#scope.onDispose("stop-executive-sessions", async () => {
      this.#disposed = true;
      const waits: Promise<void>[] = [];
      for (const session of this.#sessions.values()) {
        session.inbox.clear();
        session.wakeAbortController?.abort("executive loop disposed");
        if (session.activeWakePromise !== undefined) {
          waits.push(session.activeWakePromise.catch(() => undefined));
        }
      }
      await Promise.all(waits);
    });
  }

  public get scope(): EffectScope {
    return this.#scope;
  }

  public get systemPrompt(): string {
    return EXECUTIVE_SYSTEM_PROMPT;
  }

  public get profile(): ModelProfile {
    return this.#profile;
  }

  public get disableReasoning(): boolean {
    return this.#disableReasoning;
  }

  /**
   * 将一条外部或异步事件投递到指定会话的 `EventInbox`；
   * 若会话当前处于 `SLEEP`，立刻异步唤醒主循环开始步进（单飞保证不并发启动第二个循环）。
   */
  public enqueueEvent(sessionId: string, event: InboxEventInput): InboxEvent {
    const session = this.#getOrCreateSession(sessionId);
    const queued = session.inbox.enqueue(event);
    if (!this.#disposed) {
      this.#ensureAwake(session);
    }
    return queued;
  }

  /** 等待指定会话当前在途唤醒周期完成并回到 `SLEEP`（主要用于确定性单测与优雅收尾）。 */
  public async waitForIdle(sessionId: string): Promise<void> {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) return;
    while (session.activeWakePromise !== undefined) {
      await session.activeWakePromise;
    }
  }

  /** 读取指定会话当前的只读状态快照（供 SSE 与右侧 Inspector 展示）。 */
  public getSessionState(sessionId: string): ExecutiveLoopStateSnapshot {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      return Object.freeze({
        sessionId,
        status: "SLEEP",
        phase: "sleeping",
        phaseLabel: "休眠中",
        epochIndex: 0,
        totalSteps: 0,
        stepsInCurrentWake: 0,
        maxStepsPerWake: this.#maxStepsPerWake,
        lastContextTokens: 0,
        totalInputTokens: 0,
        totalCachedTokens: 0,
        totalOutputTokens: 0,
        cacheHitRate: null,
        activeJobsCount: this.#activeRunningJobCount(sessionId),
        inboxDepth: 0,
        updatedAt: this.#now().toISOString(),
      });
    }
    return this.#snapshotSession(session);
  }

  /** 读取指定会话当前的持久化 `TranscriptStore`（供测试校验原子性与落盘文件）。 */
  public getTranscriptStore(sessionId: string): TranscriptStore {
    return this.#getOrCreateSession(sessionId).transcript;
  }

  /**
   * 构造变体 A 逐字节对齐的热缓存 Fork 前缀快照：
   * - 与主循环完全相同的 `profile`、`disableReasoning`、`promptCacheKey`、`sessionId`、
   *   `cacheableSystemPrefix` 与 `tools: [BASH_TOOL]`；
   * - 严禁改变推理参数，严禁传 `tool_choice: "none"`。
   */
  public buildForkStablePrefix(
    sessionId: string,
    overrideMessages?: readonly LlmMessage[],
  ): ExecutiveForkStablePrefix {
    const session = this.#getOrCreateSession(sessionId);
    return Object.freeze({
      profile: this.#profile,
      disableReasoning: this.#disableReasoning,
      promptCacheKey: session.cacheSessionKey,
      sessionId: session.cacheSessionKey,
      cacheableSystemPrefix: EXECUTIVE_SYSTEM_PROMPT,
      messages: overrideMessages ?? session.transcript.toLlmMessages(),
      tools: [BASH_TOOL],
    });
  }

  /** 优雅销毁执行循环作用域并等待全部在途唤醒周期退出。 */
  public async dispose(): Promise<void> {
    await this.#scope.dispose("executive loop disposed");
  }

  #getOrCreateSession(sessionId: string): MutableSessionRuntime {
    let session = this.#sessions.get(sessionId);
    if (session !== undefined) {
      return session;
    }
    const scope = this.#scope.fork(`exec:${sessionId}`);
    const transcript = new TranscriptStore({
      sessionId,
      ...(this.#dataDirectory === undefined ? {} : { dataDirectory: this.#dataDirectory }),
      now: this.#now,
      createId: this.#createId,
    });
    const inbox = new EventInbox({
      sessionId,
      now: this.#now,
    });
    session = {
      sessionId,
      cacheSessionKey: deriveStableCacheSessionKey(sessionId),
      scope,
      inbox,
      transcript,
      status: "SLEEP",
      phase: "sleeping",
      phaseLabel: "休眠中",
      totalSteps: 0,
      stepsInCurrentWake: 0,
      lastContextTokens: 0,
      totalInputTokens: 0,
      totalCachedTokens: 0,
      totalOutputTokens: 0,
      committedSeqCounter: 0,
      lastEpochRecordedItemIndex: 0,
      updatedAt: this.#now().toISOString(),
    };
    this.#sessions.set(sessionId, session);
    return session;
  }

  #ensureAwake(session: MutableSessionRuntime): void {
    if (session.activeWakePromise !== undefined || this.#disposed) {
      return;
    }
    const promise = this.#runWakeCycle(session).finally(() => {
      if (session.activeWakePromise === promise) {
        delete session.activeWakePromise;
      }
      // 防竞态窗口：若在转入 SLEEP 与清理 Promise 之间的微任务里有新事件落入，立即再次唤醒。
      if (!this.#disposed && !session.inbox.isEmpty()) {
        this.#ensureAwake(session);
      }
    });
    session.activeWakePromise = promise;
  }

  async #runWakeCycle(session: MutableSessionRuntime): Promise<void> {
    const wakeAbort = new AbortController();
    session.wakeAbortController = wakeAbort;
    const wakeSignal = AbortSignal.any([session.scope.signal, wakeAbort.signal]);

    session.status = "ACTIVE";
    session.stepsInCurrentWake = 0;
    this.#emitProgress(session, "waking", "思考中…");

    let spokeInWake: { turnId: string; userText: string; spokenText: string } | undefined;
    // 若当前步在模型/工具异常或中止时尚未走完正常收口，finally 中也要清理其临时思考占位。
    let incompleteStepId: string | undefined;

    try {
      await session.transcript.loadIfNeeded();
      await this.#ensureEpochHeaderInitialized(session);

      while (!wakeSignal.aborted && !this.#disposed) {
        // 1. 排空本步前新到达的全部事件（用户消息、后台任务完成/失败/超时、交互确认等）。
        const batch = session.inbox.drain();
        if (batch.length > 0) {
          const latestUser = [...batch]
            .reverse()
            .find(
              (evt): evt is Extract<InboxEvent, { type: "USER_SPOKE" }> =>
                evt.type === "USER_SPOKE",
            );
          if (latestUser !== undefined) {
            session.lastTurnId = latestUser.turnId;
            session.lastUserText = latestUser.text;
            if (latestUser.ambientNotes !== undefined) {
              session.lastAmbientNotes = latestUser.ambientNotes;
            } else {
              delete session.lastAmbientNotes;
            }
          }

          const batchGroupId = `evt-batch-${batch[0]!.seq}-${batch.at(-1)!.seq}`;
          session.transcript.append([
            {
              kind: "event_batch",
              groupId: batchGroupId,
              ...(session.lastTurnId === undefined ? {} : { turnId: session.lastTurnId }),
              message: {
                role: "user",
                content: formatEventBatchForTranscript(batch),
              },
            },
          ]);
          await session.transcript.persist();
        } else if (session.stepsInCurrentWake === 0) {
          // 队列已空且尚未开始任何步进，直接休眠。
          break;
        }

        // 2. Ring 0 防死循环护栏：单次唤醒步进达到上限，注入收敛提示并强制休眠。
        if (session.stepsInCurrentWake >= this.#maxStepsPerWake) {
          const guardGroupId = `guard-max-steps-${Date.now()}`;
          session.transcript.append([
            {
              kind: "meter",
              groupId: guardGroupId,
              message: {
                role: "user",
                content: `[harness] reached maxStepsPerWake=${this.#maxStepsPerWake}; pausing into SLEEP to prevent an infinite loop. Yield concisely on the next wake.`,
              },
            },
          ]);
          await session.transcript.persist();
          break;
        }

        session.stepsInCurrentWake += 1;
        session.totalSteps += 1;
        const stepNumber = session.totalSteps;
        const stepGroupId = `step-${stepNumber}`;
        incompleteStepId = stepGroupId;

        this.#emitProgress(session, "thinking", "思考中…");

        // 3. 发起流式模型推理（携带会话缓存路由头、唯一 bash 工具与一致推理开关）。
        const response = await this.#callExecutiveModelWithRecovery(
          session,
          stepGroupId,
          wakeSignal,
        );
        if (wakeSignal.aborted || this.#disposed) {
          break;
        }

        this.#accountUsage(session, response);

        // 4. 将模型回复（保留交错 reasoningContent + toolCalls）追加进 transcript。
        const assistantMessage: LlmMessage = {
          role: "assistant",
          content: response.content,
          ...(response.toolCalls.length > 0 ? { toolCalls: response.toolCalls } : {}),
          ...(response.reasoningContent !== undefined && response.reasoningContent.length > 0
            ? { reasoningContent: response.reasoningContent }
            : {}),
        };
        session.transcript.append([
          {
            kind: "assistant_step",
            groupId: stepGroupId,
            ...(session.lastTurnId === undefined ? {} : { turnId: session.lastTurnId }),
            message: assistantMessage,
          },
        ]);

        // 5. 若模型未调用工具：追加 Meter 行，若收件箱无新事件则直接转入 SLEEP。
        if (response.toolCalls.length === 0) {
          this.#appendMeterLine(session, stepGroupId);
          await session.transcript.persist();
          this.#completeStep(session, stepGroupId);
          incompleteStepId = undefined;
          if (session.inbox.isEmpty()) {
            break;
          }
          continue;
        }

        // 6. 顺序执行本步工具调用，并严格按 toolCallId 写入闭合的 `role: "tool"` 回执。
        let yieldedThisStep = false;
        const spokenSegments: string[] = [];

        for (const call of response.toolCalls) {
          if (wakeSignal.aborted || this.#disposed) {
            break;
          }
          const execResult = await this.#executeToolCall(session, call, stepGroupId, wakeSignal);
          session.transcript.append([
            {
              kind: "tool_result",
              groupId: stepGroupId,
              ...(session.lastTurnId === undefined ? {} : { turnId: session.lastTurnId }),
              message: {
                role: "tool",
                toolCallId: call.id,
                content: execResult.output,
              },
            },
          ]);
          if (execResult.yielded) {
            yieldedThisStep = true;
          }
          if (execResult.spokenText !== undefined && execResult.spokenText.trim().length > 0) {
            spokenSegments.push(execResult.spokenText.trim());
          }
        }

        // 崩溃/中断保护：若中途被中止导致部分 toolCall 未写回执，立即补齐合成回执闭合协议对。
        session.transcript.repairOpenToolCalls();

        // 7. 追加 Freehand 风格精简 Meter 状态行并原子落盘 transcript.json。
        this.#appendMeterLine(session, stepGroupId);
        await session.transcript.persist();
        this.#completeStep(session, stepGroupId);
        incompleteStepId = undefined;

        if (spokenSegments.length > 0) {
          const spokenText = spokenSegments.join("\n");
          const turnId = session.lastTurnId ?? `wake-${stepNumber}`;
          const userText = session.lastUserText ?? "";
          spokeInWake = { turnId, userText, spokenText };

          // 通知下游异步侧车（如覆写式情绪更新等），不阻塞主循环。
          if (this.#onTurnCommitted !== undefined) {
            void Promise.resolve(
              this.#onTurnCommitted({
                sessionId: session.sessionId,
                turnId,
                userText,
                spokenText,
              }),
            ).catch((error: unknown) => this.#reportError(error, session));
          }
        }

        // 8. 零多余空转休眠优化：执行完 `--yield`（如 `chorus speak --yield` 或 `chorus job start && chorus speak --yield`）
        //    且此时 `EventInbox` 为空，立即转入 SLEEP，省去多跑一轮空转模型调用。
        if (yieldedThisStep && session.inbox.isEmpty()) {
          break;
        }
      }

      // 9. 本次唤醒收敛后，记录原子轮次并按 EpochFlipController + CostGate 门控评估是否需要热缓存翻页。
      if (spokeInWake !== undefined && !this.#disposed && !wakeSignal.aborted) {
        await this.#maybeRecordAndFlipEpoch(session, spokeInWake, wakeSignal);
      }
    } catch (error: unknown) {
      if (!wakeSignal.aborted && !this.#disposed) {
        this.#emitProgress(
          session,
          "error",
          "执行异常",
          error instanceof Error ? error.message : String(error),
        );
        this.#reportError(error, session);
      }
    } finally {
      if (incompleteStepId !== undefined) {
        this.#completeStep(session, incompleteStepId);
      }
      delete session.wakeAbortController;
      session.status = "SLEEP";
      session.stepsInCurrentWake = 0;
      this.#emitProgress(session, "sleeping", "休眠中");
    }
  }

  async #ensureEpochHeaderInitialized(session: MutableSessionRuntime): Promise<void> {
    if (session.transcript.items.length > 0) {
      return;
    }
    const header = await this.#buildEpochHeaderText(
      session.sessionId,
      session.transcript.epochIndex,
    );
    if (session.transcript.ensureEpochHeader(header)) {
      await session.transcript.persist();
    }
  }

  async #buildEpochHeaderText(sessionId: string, epochIndex: number): Promise<string> {
    const memoryContext = await this.#memoryBridge?.getEpochHeaderContext?.(sessionId);
    const capabilities = this.#listAvailableCapabilities?.();
    return buildEpochStaticHeader({
      epochIndex,
      ...(memoryContext?.priorityDirectives === undefined
        ? {}
        : { priorityDirectives: memoryContext.priorityDirectives }),
      ...(memoryContext?.workingCanvas === undefined
        ? {}
        : { workingCanvas: memoryContext.workingCanvas }),
      ...(memoryContext?.archivedChapters === undefined
        ? {}
        : { archivedChapters: memoryContext.archivedChapters }),
      ...(capabilities === undefined ? {} : { capabilities }),
    });
  }

  async #callExecutiveModelWithRecovery(
    session: MutableSessionRuntime,
    stepId: string,
    signal: AbortSignal,
  ): Promise<LlmCompletionResponse> {
    let attemptedEmergencyCompact = false;
    let attemptedPairRepair = false;
    let attempt = 0;

    while (true) {
      attempt += 1;
      const attemptId = `${stepId}:attempt-${attempt}`;
      try {
        return await this.#invokeExecutiveModel(session, stepId, attemptId, signal);
      } catch (error: unknown) {
        if (signal.aborted || this.#disposed) {
          throw error;
        }
        // 兜底 1：HTTP 413 / 上下文窗口溢出 -> 触发 Freehand 式紧急原子组压缩后重试一次。
        if (!attemptedEmergencyCompact && isContextOverflowError(error)) {
          attemptedEmergencyCompact = true;
          const compacted = await session.transcript.emergencyCompactOnOverflow(
            this.#emergencyCompactKeepTokens,
          );
          if (compacted) {
            continue;
          }
        }
        // 兜底 2：意外出现未闭合的 tool_call_id -> 自动修补配对后重试一次。
        if (!attemptedPairRepair && isUnpairedToolCallError(error)) {
          attemptedPairRepair = true;
          if (session.transcript.repairOpenToolCalls() > 0) {
            await session.transcript.persist();
            continue;
          }
        }
        throw error;
      }
    }
  }

  async #invokeExecutiveModel(
    session: MutableSessionRuntime,
    stepId: string,
    attemptId: string,
    signal: AbortSignal,
  ): Promise<LlmCompletionResponse> {
    const request = {
      profile: this.#profile,
      cacheableSystemPrefix: EXECUTIVE_SYSTEM_PROMPT,
      messages: session.transcript.toLlmMessages(),
      tools: [BASH_TOOL],
      disableReasoning: this.#disableReasoning,
      promptCacheKey: session.cacheSessionKey,
      sessionId: session.cacheSessionKey,
      signal,
    };

    if (this.#llmClient.streamCompletion !== undefined) {
      let doneResponse: LlmCompletionResponse | undefined;
      let textBuffer = "";
      let thoughtBuffer = "";
      const collectedCalls: LlmToolCall[] = [];

      for await (const event of this.#llmClient.streamCompletion(request)) {
        if (signal.aborted) {
          throw new Error("Executive LLM stream aborted");
        }
        if (event.type === "thought") {
          thoughtBuffer += event.text;
          this.#onThoughtDelta?.({
            sessionId: session.sessionId,
            ...(session.lastTurnId === undefined ? {} : { turnId: session.lastTurnId }),
            stepId,
            attemptId,
            deltaText: event.text,
          });
        } else if (event.type === "text") {
          textBuffer += event.text;
        } else if (event.type === "tool_call") {
          collectedCalls.push(event.toolCall);
        } else if (event.type === "done") {
          doneResponse = event.response;
        }
      }

      if (doneResponse !== undefined) {
        return doneResponse;
      }
      return {
        content: textBuffer,
        toolCalls: collectedCalls,
        ...(thoughtBuffer.length > 0 ? { reasoningContent: thoughtBuffer } : {}),
        finishReason: collectedCalls.length > 0 ? "tool_calls" : "stop",
      };
    }

    if (this.#llmClient.complete !== undefined) {
      return await this.#llmClient.complete(request);
    }

    const planned = await this.#llmClient.planToolCalls({
      profile: this.#profile,
      systemPrompt: EXECUTIVE_SYSTEM_PROMPT,
      messages: session.transcript.toLlmMessages(),
      tools: [BASH_TOOL],
      promptCacheKey: session.cacheSessionKey,
      sessionId: session.cacheSessionKey,
      signal,
    });
    return {
      content: planned.finalSummary ?? "",
      toolCalls: planned.toolCalls,
      finishReason: planned.toolCalls.length > 0 ? "tool_calls" : "stop",
    };
  }

  async #executeToolCall(
    session: MutableSessionRuntime,
    call: LlmToolCall,
    stepId: string,
    signal: AbortSignal,
  ) {
    if (call.name !== BASH_TOOL.name) {
      return {
        output: `[error] unknown tool "${call.name}". Only "bash" is available.`,
        yielded: false,
        dispatchedJobIds: [] as readonly string[],
      };
    }
    const rawCommand = call.arguments["command"];
    if (typeof rawCommand !== "string" || rawCommand.trim().length === 0) {
      return {
        output: `[error] bash requires a non-empty string "command" argument.`,
        yielded: false,
        dispatchedJobIds: [] as readonly string[],
      };
    }
    const rawTimeout = call.arguments["timeout_s"];
    const timeoutSeconds =
      typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
        ? rawTimeout
        : undefined;

    try {
      return await this.#bashRunner.execute(
        {
          command: rawCommand,
          ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
        },
        {
          sessionId: session.sessionId,
          turnId: session.lastTurnId ?? `step-${session.totalSteps}`,
          stepId,
          ...(session.transcript.outputsDir === undefined
            ? {}
            : { outputsDir: session.transcript.outputsDir }),
          ...(session.lastAmbientNotes === undefined
            ? {}
            : { ambientNotes: session.lastAmbientNotes }),
          signal,
          onPhase: (update) => {
            this.#emitProgress(session, update.phase, update.label, update.detail, {
              ...(update.jobId === undefined ? {} : { jobId: update.jobId }),
              ...(update.capability === undefined ? {} : { capability: update.capability }),
            });
          },
        },
      );
    } catch (error: unknown) {
      return {
        output: `[bash error] ${error instanceof Error ? error.message : String(error)}`,
        yielded: false,
        dispatchedJobIds: [] as readonly string[],
      };
    }
  }

  #accountUsage(session: MutableSessionRuntime, response: LlmCompletionResponse): void {
    const usage = response.usage;
    if (usage === undefined) {
      session.lastContextTokens = session.transcript.estimateTokens();
      return;
    }
    const inputTokens = usage.inputTokens ?? 0;
    const cachedTokens = usage.cachedPromptTokens ?? 0;
    const outputTokens = usage.outputTokens ?? 0;
    session.totalInputTokens += inputTokens;
    session.totalCachedTokens += cachedTokens;
    session.totalOutputTokens += outputTokens;
    session.lastContextTokens = inputTokens > 0 ? inputTokens : session.transcript.estimateTokens();
  }

  #appendMeterLine(session: MutableSessionRuntime, groupId: string): void {
    const activeJobs = this.#jobBridge?.listJobs(session.sessionId) ?? [];
    const contextTokens =
      session.lastContextTokens > 0
        ? session.lastContextTokens
        : session.transcript.estimateTokens();
    const meterText = formatExecutiveMeterLine({
      step: session.totalSteps,
      epochIndex: session.transcript.epochIndex,
      contextTokens,
      ...(this.#contextWindowTokens === undefined
        ? {}
        : { contextWindowTokens: this.#contextWindowTokens }),
      totalInputTokens: session.totalInputTokens,
      totalCachedTokens: session.totalCachedTokens,
      totalOutputTokens: session.totalOutputTokens,
      activeJobs,
    });
    session.transcript.append([
      {
        kind: "meter",
        groupId,
        ...(session.lastTurnId === undefined ? {} : { turnId: session.lastTurnId }),
        message: { role: "user", content: meterText },
      },
    ]);
  }

  /**
   * 登记已提交轮次并在 `EpochFlipController` + `CostGate` 放行时发起热缓存 Fork 整理与原子翻页重建。
   */
  async #maybeRecordAndFlipEpoch(
    session: MutableSessionRuntime,
    spoken: { readonly turnId: string; readonly userText: string; readonly spokenText: string },
    signal: AbortSignal,
  ): Promise<void> {
    const ctrl = this.#epochController;
    if (ctrl === undefined) {
      return;
    }
    const committedSeq = ++session.committedSeqCounter;
    // 抽取自上次登记以来新追加的完整原子工具调用闭环组消息，使 CostGate 与原子切片精确反映真实 Token 体积。
    const startIdx = Math.min(session.lastEpochRecordedItemIndex, session.transcript.items.length);
    const newItems = session.transcript.items
      .slice(startIdx)
      .filter((item) => item.kind !== "epoch_header");
    session.lastEpochRecordedItemIndex = session.transcript.items.length;
    ctrl.recordCommittedTurn({
      sessionId: session.sessionId,
      turnId: spoken.turnId,
      userText: spoken.userText,
      assistantText: spoken.spokenText,
      committedSeq,
      ...(newItems.length > 0 ? { messages: newItems.map((item) => item.message) } : {}),
    });

    const flip: InFlightEpochFlip | undefined = ctrl.beginFlipIfEligible(session.sessionId);
    if (flip === undefined) {
      return;
    }

    if (this.#onEpochConsolidate === undefined) {
      ctrl.commitFlip(session.sessionId, flip.flipWatermarkTurnId);
      return;
    }

    this.#emitProgress(session, "epoch_flipping", "整理长期记忆与翻页中…");
    // 发起翻页瞬间锁定热前缀快照（水位线之前完整 transcript，严格满足变体 A 缓存铁律）。
    const watermarkIndex = session.transcript.items.length;
    const stablePrefix = this.buildForkStablePrefix(
      session.sessionId,
      session.transcript.items.slice(0, watermarkIndex).map((item) => item.message),
    );

    let ok = false;
    try {
      ok = await this.#onEpochConsolidate({
        sessionId: session.sessionId,
        watermarkTurnId: flip.flipWatermarkTurnId,
        triggerReason: flip.triggerReason,
        triggerSeq: committedSeq,
        stablePrefix,
        signal,
      });
    } catch (error: unknown) {
      this.#reportError(error, session);
      ok = false;
    }

    if (!ok || signal.aborted) {
      ctrl.abortFlip(session.sessionId, flip.flipWatermarkTurnId);
      return;
    }

    const committed = ctrl.commitFlip(session.sessionId, flip.flipWatermarkTurnId);
    if (!committed.committed) {
      return;
    }

    // 按原子工具调用闭环组切分：仅保留水位线之前最近 `epochOverlapTurns` 个完整原子组
    // 以及翻页整理期间新增的水位线后全部记录，严禁撕裂任何 tool_call / tool_result 对。
    const upToWatermark = session.transcript.items.slice(0, watermarkIndex);
    const postWatermark = session.transcript.items.slice(watermarkIndex);
    const bodyGroups = partitionIntoAtomicGroups(upToWatermark).filter(
      (g) => g.items[0]?.kind !== "epoch_header",
    );
    const overlapGroups =
      ctrl.config.epochOverlapTurns > 0 ? bodyGroups.slice(-ctrl.config.epochOverlapTurns) : [];
    const retainedItems = [...overlapGroups.flatMap((g) => g.items), ...postWatermark];
    const nextHeader = await this.#buildEpochHeaderText(session.sessionId, committed.epochIndex);
    await session.transcript.commitEpochRebuild({
      nextEpochIndex: committed.epochIndex,
      nextHeaderContent: nextHeader,
      retainedItems,
    });
    session.lastEpochRecordedItemIndex = session.transcript.items.length;
  }

  #activeRunningJobCount(sessionId: string): number {
    return (
      this.#jobBridge?.listJobs(sessionId).filter((job) => job.status === "running").length ?? 0
    );
  }

  #snapshotSession(session: MutableSessionRuntime): ExecutiveLoopStateSnapshot {
    const hitRate =
      session.totalInputTokens > 0
        ? (computeCacheHitRate({
            inputTokens: session.totalInputTokens,
            cachedPromptTokens: session.totalCachedTokens,
          }) ?? null)
        : null;
    return Object.freeze({
      sessionId: session.sessionId,
      status: session.status,
      phase: session.phase,
      phaseLabel: session.phaseLabel,
      epochIndex: session.transcript.epochIndex,
      totalSteps: session.totalSteps,
      stepsInCurrentWake: session.stepsInCurrentWake,
      maxStepsPerWake: this.#maxStepsPerWake,
      lastContextTokens: session.lastContextTokens,
      totalInputTokens: session.totalInputTokens,
      totalCachedTokens: session.totalCachedTokens,
      totalOutputTokens: session.totalOutputTokens,
      cacheHitRate: hitRate,
      activeJobsCount: this.#activeRunningJobCount(session.sessionId),
      inboxDepth: session.inbox.size(),
      updatedAt: session.updatedAt,
    });
  }

  #emitProgress(
    session: MutableSessionRuntime,
    phase: ExecutiveLoopPhase,
    label: string,
    detail?: string,
    extra?: { readonly jobId?: string; readonly capability?: string },
  ): void {
    const timestamp = this.#now().toISOString();
    session.phase = phase;
    session.phaseLabel = label;
    session.updatedAt = timestamp;
    const hitRate =
      session.totalInputTokens > 0
        ? computeCacheHitRate({
            inputTokens: session.totalInputTokens,
            cachedPromptTokens: session.totalCachedTokens,
          })
        : undefined;
    const progress: ExecutiveLoopProgressEvent = Object.freeze({
      sessionId: session.sessionId,
      ...(session.lastTurnId === undefined ? {} : { turnId: session.lastTurnId }),
      status: session.status,
      phase,
      label,
      ...(detail === undefined ? {} : { detail }),
      step: session.stepsInCurrentWake,
      maxStepsPerWake: this.#maxStepsPerWake,
      epochIndex: session.transcript.epochIndex,
      contextTokensEst:
        session.lastContextTokens > 0
          ? session.lastContextTokens
          : session.transcript.estimateTokens(),
      ...(hitRate === undefined ? {} : { cacheHitRate: hitRate }),
      activeJobsCount: this.#activeRunningJobCount(session.sessionId),
      ...(extra?.jobId === undefined ? {} : { jobId: extra.jobId }),
      ...(extra?.capability === undefined ? {} : { capability: extra.capability }),
      timestamp,
    });
    try {
      this.#onProgress?.(progress);
      this.#onStateChange?.(this.#snapshotSession(session));
    } catch {
      // 只读观测回调异常绝不阻断主循环。
    }
  }

  #reportError(error: unknown, session: MutableSessionRuntime): void {
    try {
      this.#onError?.(error, {
        sessionId: session.sessionId,
        ...(session.lastTurnId === undefined ? {} : { turnId: session.lastTurnId }),
      });
    } catch {
      // 忽略观测错误回调自身异常。
    }
  }

  /** 步进完成通知只做只读观测/临时 UI 清理，回调异常绝不反向影响主循环。 */
  #completeStep(session: MutableSessionRuntime, stepId: string): void {
    try {
      this.#onStepCompleted?.({
        sessionId: session.sessionId,
        ...(session.lastTurnId === undefined ? {} : { turnId: session.lastTurnId }),
        stepId,
      });
    } catch {
      // 观测回调失败不改变主循环状态机。
    }
  }
}
