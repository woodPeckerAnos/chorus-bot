import type { LlmClient } from "@chorus-bot/llm";
import type { StanceFrame } from "@chorus-bot/contracts";
import { createBenchmarkHarness } from "./harness.js";
import type { BenchmarkMessage, BenchmarkScenario } from "./schema.js";
import { buildReplayItems, logicalTurnText, replayDelay, type ReplayItem } from "./timeline.js";
import { errorText, TraceRecorder, type RunConfiguration, type ScenarioRun } from "./trace.js";

export interface ReplayScenarioOptions {
  readonly configuration: RunConfiguration;
  readonly liveLlm?: LlmClient;
  readonly settleTimeoutMs?: number;
}

interface PendingFragment {
  readonly record: () => void;
  recorded: boolean;
}

export async function replayScenario(
  scenario: BenchmarkScenario,
  options: ReplayScenarioOptions,
): Promise<ScenarioRun> {
  const recorder = new TraceRecorder();
  const startedAt = new Date().toISOString();
  const config = options.configuration;
  const harness = await createBenchmarkHarness({
    scenario,
    configuration: config,
    recorder,
    ...(options.liveLlm === undefined ? {} : { liveLlm: options.liveLlm }),
  });
  const localErrors: string[] = [];
  const inputs: Promise<void>[] = [];
  const firstTimestamp = Date.parse(scenario.messages[0]?.timestamp ?? "");
  let pendingFragments: PendingFragment[] = [];
  let fragmentTimers: NodeJS.Timeout[] = [];

  const reportLocalError = (error: unknown, turnId?: string): void => {
    const text = errorText(error);
    localErrors.push(text);
    recorder.record("ERROR", {
      ...(turnId === undefined ? {} : { turnId }),
      payload: { error: text },
    });
  };
  const replay = (rawMs: number): number =>
    replayDelay(rawMs, config.longGapThresholdMs, config.compressedGapMs);
  const stopIdleTicker = startIdleTicker();

  try {
    const items = buildReplayItems(scenario, config.coalesceMs);
    for (const item of items) {
      const message = item.messages.at(-1);
      recorder.record("INPUT_SCHEDULED", {
        ...(message === undefined ? {} : { messageId: message.id }),
        payload: {
          kind: item.kind,
          originalOffsetMs: item.offsetMs,
          sourceMessageIds: item.messages.map((candidate) => candidate.id),
        },
      });
    }

    let previousOffsetMs = 0;
    for (const item of items) {
      const rawDeltaMs = Math.max(0, item.offsetMs - previousOffsetMs);
      const previousOffset = previousOffsetMs;
      previousOffsetMs = item.offsetMs;
      const delayMs = replay(rawDeltaMs);
      if (item.kind === "HANDLE" && config.coalesceMs > 0) {
        // 单分片也真实等待了一个窗口；缺少 arrival 会把这 900ms 从 TTFT 漏掉。
        scheduleFragments(item, previousOffset, delayMs);
      }
      await sleep(delayMs);
      flushFragments();
      await dispatch(item, rawDeltaMs, delayMs);
    }

    await Promise.all(inputs);
    // tailIdleMs 从最后一条消息起算；周期 ticker 会在静默达到阈值后自行推送 Spark。
    const tailIdleMs = scenario.tailIdleMs ?? 0;
    if (tailIdleMs > 0) await sleep(replay(tailIdleMs));
    await waitForQuiescence();
    // 再给 ticker 一个完整周期，确保收尾阶段才产生的 Spark 也有机会被推送。
    await sleep(config.idleTickIntervalMs * 1.5);
    await waitForQuiescence();
    stopIdleTicker();
    if (config.llmMode === "annotated" && harness.annotated.remainingDecisionCount !== 0) {
      reportLocalError(
        new Error(
          `还有 ${harness.annotated.remainingDecisionCount} 个标注决策未消费，回放调用数不匹配`,
        ),
      );
    }
  } finally {
    stopIdleTicker();
    clearFragmentTimers();
    try {
      await harness.dispose();
    } catch (error) {
      reportLocalError(error);
    }
  }

  return {
    scenario,
    configuration: config,
    startedAt,
    durationMs: recorder.elapsedMs(),
    timeline: recorder.events,
    domainEvents: await harness.eventLog.replay(scenario.sessionId),
    finalMindState: await harness.mindStates.get(scenario.sessionId),
    errors: [...new Set([...harness.errors, ...localErrors])],
  };

  function turnIdFor(item: ReplayItem): string {
    const message = item.messages.at(-1);
    return `${scenario.scenarioId}:${message?.id ?? "unknown"}`;
  }

  /** 聚合分片按各自原始时刻到达；flush 发生在最后分片到达后的一个完整防抖窗。 */
  function scheduleFragments(item: ReplayItem, previousOffset: number, flushDelayMs: number): void {
    const turnId = turnIdFor(item);
    item.messages.forEach((message, index) => {
      const offset = Date.parse(message.timestamp) - firstTimestamp;
      // 间隔压缩是阶跃函数：分片时刻不得超过 flush 时刻，否则时间轴会倒置。
      const atMs = Math.min(replay(Math.max(0, offset - previousOffset)), flushDelayMs);
      const fragment: PendingFragment = {
        recorded: false,
        record: () => {
          if (fragment.recorded) return;
          fragment.recorded = true;
          recorder.record("INPUT_FRAGMENT_RECEIVED", {
            turnId,
            messageId: message.id,
            payload: {
              userText: message.text,
              fragmentIndex: index,
              fragmentCount: item.messages.length,
              coalesceMs: config.coalesceMs,
            },
          });
        },
      };
      pendingFragments.push(fragment);
      if (atMs <= 0) fragment.record();
      else fragmentTimers.push(setTimeout(fragment.record, atMs));
    });
  }

  function flushFragments(): void {
    for (const fragment of pendingFragments) fragment.record();
    pendingFragments = [];
    clearFragmentTimers();
  }

  function clearFragmentTimers(): void {
    for (const timer of fragmentTimers) clearTimeout(timer);
    fragmentTimers = [];
  }

  async function dispatch(item: ReplayItem, rawDeltaMs: number, delayMs: number): Promise<void> {
    const message = item.messages.at(-1);
    if (message === undefined) return;
    if (item.kind === "CONTEXT") {
      await injectContext(message);
      return;
    }
    if (item.kind === "IGNORE") {
      recorder.record("INPUT_IGNORED", {
        messageId: message.id,
        payload: { userText: message.text, kind: message.kind, address: message.address },
      });
      return;
    }

    const turnId = turnIdFor(item);
    const userText = logicalTurnText(item.messages);
    recorder.record("INPUT_STARTED", {
      turnId,
      messageId: message.id,
      payload: {
        userText,
        sourceMessageIds: item.messages.map((candidate) => candidate.id),
        rawDeltaMs,
        replayDelayMs: delayMs,
        coalesced: item.messages.length > 1,
      },
    });
    if (item.messages.length > 1) {
      recorder.record("INPUT_COALESCED", {
        turnId,
        messageId: message.id,
        payload: {
          sourceMessageIds: item.messages.map((candidate) => candidate.id),
          coalesceMs: config.coalesceMs,
        },
      });
    }
    // 不 await：后续消息必须能在本次 handleUserInput 完成前到达，才能保留真实连发竞态。
    const input = harness.kernel
      .handleUserInput({
        sessionId: scenario.sessionId,
        turnId,
        userText,
        modality: "text",
      })
      .then((stance: StanceFrame) => {
        recorder.record("INPUT_FINISHED", { turnId, payload: { posture: stance.posture } });
      })
      .catch((error: unknown) => reportLocalError(error, turnId));
    inputs.push(input);
  }

  async function injectContext(message: BenchmarkMessage): Promise<void> {
    if (message.senderRole === "bot") {
      // Bot 自己的历史回复在生产中本来就在 EventLog 里；注入后 Step 0/Talker 才能看到真实上下文。
      await harness.eventLog.appendHistory({
        type: "BOT_SPOKE",
        eventId: `history:${scenario.scenarioId}:${message.id}`,
        sessionId: scenario.sessionId,
        timestamp: new Date().toISOString(),
        turnId: `${scenario.scenarioId}:history:${message.id}`,
        actualSpokenText: message.text,
        wasInterrupted: false,
        consumedSparkIds: [],
      });
      return;
    }
    recorder.record("CONTEXT_OBSERVED", {
      messageId: message.id,
      payload: {
        senderRole: message.senderRole,
        kind: message.kind,
        address: message.address,
        reason: "passive group message; gateway does not dispatch it to the kernel",
      },
    });
  }

  /** 与生产 bot-cli 一致的周期 idle ticker：每 interval 读取静默时长并交给 SpeechGate。 */
  function startIdleTicker(): () => void {
    let stopped = false;
    let busy = false;
    let timer: NodeJS.Timeout | undefined;
    const tick = (): void => {
      if (stopped) return;
      timer = setTimeout(tick, config.idleTickIntervalMs);
      if (busy) return;
      const idleMs = recorder.idleMs();
      if (idleMs < config.idlePushThresholdMs) return;
      busy = true;
      void idleTick(scenario.sessionId, idleMs)
        .catch((error: unknown) => reportLocalError(error))
        .finally(() => {
          busy = false;
        });
    };
    timer = setTimeout(tick, config.idleTickIntervalMs);
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }

  async function idleTick(sessionId: string, idleMs: number): Promise<void> {
    const mindState = await harness.mindStates.get(sessionId);
    recorder.record("IDLE_TICK", {
      payload: { idleMs, pendingSparkIds: mindState.pendingSparks.map((spark) => spark.sparkId) },
    });
    await harness.gate.onIdleTick(sessionId, idleMs, mindState);
  }

  async function waitForQuiescence(): Promise<void> {
    const timeoutMs = options.settleTimeoutMs ?? (config.workerMode === "e2e" ? 60_000 : 15_000);
    const deadline = Date.now() + timeoutMs;
    let emptySince: number | undefined;
    while (Date.now() < deadline) {
      if (
        harness.workers.listActiveActions(scenario.sessionId).length === 0 &&
        harness.orchestrator.pendingForSession(scenario.sessionId) === 0 &&
        harness.gateway.openUtteranceCount === 0
      ) {
        emptySince ??= Date.now();
        if (Date.now() - emptySince >= 100) return;
      } else {
        emptySince = undefined;
      }
      await sleep(20);
    }
    // dispose 会取消残留 Worker/慢计划；这里只负责把超时事实写进轨迹和错误集合。
    reportLocalError(new Error(`等待 Worker/表达收尾超过 ${timeoutMs}ms`));
  }
}

function sleep(delayMs: number): Promise<void> {
  if (delayMs <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}
