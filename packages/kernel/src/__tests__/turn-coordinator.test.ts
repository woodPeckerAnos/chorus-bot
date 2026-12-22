import {
  EffectScope,
  MindStateSchema,
  type GateDecision,
  type MindState,
  type ScopeTimers,
  type TurnDecisionInput,
  type TurnDecisionObservation,
  type VerifiedFactSnapshot,
} from "@chorus-bot/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  TurnCoordinator,
  type TurnSettlement,
  type TurnSpeechRequest,
  type TurnWorkerRequest,
} from "../turn-coordinator.js";

interface FakeTimers extends ScopeTimers {
  fire(handle: unknown): void;
  size(): number;
}

function fakeTimers(): FakeTimers {
  const callbacks = new Map<number, () => void>();
  let sequence = 0;
  const add = (callback: () => void): number => {
    const id = ++sequence;
    callbacks.set(id, callback);
    return id;
  };
  return {
    setTimeout: (callback) => add(callback),
    clearTimeout: (handle) => callbacks.delete(handle as number),
    setInterval: (callback) => add(callback),
    clearInterval: (handle) => callbacks.delete(handle as number),
    fire: (handle) => {
      const callback = callbacks.get(handle as number);
      callbacks.delete(handle as number);
      callback?.();
    },
    size: () => callbacks.size,
  };
}

function mindState(sessionId: string, verifiedFacts: readonly string[] = []): MindState {
  return MindStateSchema.parse({
    sessionId,
    stateVersion: 0,
    updatedAt: new Date(0).toISOString(),
    verifiedFacts,
  });
}

function fact(
  factId: string,
  text: string,
  workerId: string,
): Omit<VerifiedFactSnapshot, "mindVersion"> {
  return {
    factId,
    text,
    workerId,
    kind: "memory_recall",
    nodeId: factId.replace("memory:", ""),
    createdAt: new Date(0).toISOString(),
  };
}

const silent = (work: GateDecision["work"] = []): GateDecision => ({
  speech: { kind: "SILENT" },
  work,
  rationale: "test silent",
});
const recall = (queries: string[]): GateDecision["work"][number] => ({
  kind: "MEMORY_RECALL",
  queries,
});
const utter = (requiredFactIds: string[]): GateDecision => ({
  speech: { kind: "UTTER", mode: "initial", requiredFactIds },
  work: [],
  rationale: "test utter",
});

function setup(
  answers: readonly (
    | GateDecision
    | ((input: TurnDecisionInput) => GateDecision | Promise<GateDecision>)
  )[],
  limits: {
    maxRecallHops?: number;
    workerHardTimeoutMs?: number;
    turnWallTimeoutMs?: number;
    allowedCapabilities?: readonly string[];
  } = {},
) {
  const timers = fakeTimers();
  const parentScope = new EffectScope("turn-test", { timers });
  const gateInputs: TurnDecisionInput[] = [];
  const observations: TurnDecisionObservation[] = [];
  const speeches: TurnSpeechRequest[] = [];
  const cancelSpeech = vi.fn();
  const workers: TurnWorkerRequest[] = [];
  const settlements: TurnSettlement[] = [];
  const remaining = [...answers];
  const coordinator = new TurnCoordinator(
    {
      gate: {
        decide: async (input) => {
          gateInputs.push(input);
          const answer = remaining.shift() ?? silent();
          return typeof answer === "function" ? await answer(input) : answer;
        },
      },
      speech: { start: (request) => speeches.push(request), cancel: cancelSpeech },
      workers: { start: (request) => workers.push(request), cancel: vi.fn() },
      memoryRecallAvailable: () => true,
      allowedCapabilities: () => limits.allowedCapabilities ?? [],
      onPresence: () => undefined,
      onSettled: (settlement) => settlements.push(settlement),
      onDecision: (observation) => observations.push(observation),
    },
    { parentScope, ...limits },
  );
  return {
    coordinator,
    parentScope,
    timers,
    gateInputs,
    observations,
    speeches,
    cancelSpeech,
    workers,
    settlements,
  };
}

async function cleanup(coordinator: TurnCoordinator, scope: EffectScope): Promise<void> {
  await coordinator.dispose();
  await scope.dispose("test finished");
}

describe("TurnCoordinator 确定性护栏", () => {
  it("在途发言期间写入新事实，SPEECH_FINISHED 后重入并补发 delta_update", async () => {
    const first = utter(["memory:n1"]);
    first.work = [recall(["后续线索"])];
    const h = setup([first, utter(["memory:n2"])]);
    const initialText = "[冷库回忆][factId=memory:n1 | node=n1] 首条完整事实";
    h.coordinator.startTurn({
      sessionId: "s",
      turnId: "t",
      userText: "问题",
      mindState: mindState("s", [initialText]),
      recentHistory: [],
    });
    await vi.waitFor(() => expect(h.speeches).toHaveLength(1));
    expect(h.workers).toHaveLength(1);
    expect(h.gateInputs).toHaveLength(1);

    const worker = h.workers[0]!;
    const nextText = "[冷库回忆][factId=memory:n2 | node=n2] 在途新增完整事实";
    const completed = h.coordinator.completeWorker({
      sessionId: "s",
      workerId: worker.workerId,
      mindState: mindState("s", [initialText, nextText]),
      facts: [fact("memory:n2", nextText, worker.workerId)],
    });
    expect(completed).toEqual({ accepted: true, deltaFactIds: ["memory:n2"] });
    // 单飞：事实已入账，但绝不并发启动第二个 Gate 或打断当前 Talker。
    expect(h.gateInputs).toHaveLength(1);
    expect(h.speeches).toHaveLength(1);

    h.coordinator.finishSpeech({
      sessionId: "s",
      turnId: "t",
      speechId: h.speeches[0]!.speechId,
      kind: "utter",
      text: "首条回答",
      spokenMindVersion: 0,
      wasInterrupted: false,
    });
    await vi.waitFor(() => expect(h.speeches).toHaveLength(2));
    expect(h.gateInputs[1]?.event).toMatchObject({
      type: "WORKER_DONE",
      workerId: worker.workerId,
      deltaFactIds: ["memory:n2"],
    });
    expect(h.speeches[1]?.directive).toEqual({
      kind: "UTTER",
      mode: "delta_update",
      requiredFactIds: ["memory:n2"],
    });
    expect(h.speeches[1]?.verifiedFacts.map((item) => item.text)).toEqual([nextText]);

    h.coordinator.finishSpeech({
      sessionId: "s",
      turnId: "t",
      speechId: h.speeches[1]!.speechId,
      kind: "utter",
      text: "增量回答",
      spokenMindVersion: 1,
      wasInterrupted: false,
    });
    await vi.waitFor(() => expect(h.settlements).toHaveLength(1));
    expect(h.settlements[0]).toMatchObject({
      reason: "COMPLETED",
      mindVersion: 1,
      lastSpokenMindVersion: 1,
      utterCount: 2,
    });
    expect(h.settlements[0]?.spokenInThisTurn.map((item) => item.text)).toEqual([
      "首条回答",
      "增量回答",
    ]);
    expect(h.gateInputs).toHaveLength(2);
    await cleanup(h.coordinator, h.parentScope);
  });

  it("查询规范化去重，空 DONE 触发 recallExhausted，跳数触顶后剥离 work 权限", async () => {
    const h = setup(
      [
        silent([recall(["  同一查询  ", "同一查询"])]),
        // 故意越权再发检索，内核仍必须剥离，证明限制不依赖 Prompt 自觉。
        silent([recall(["另一个查询"])]),
      ],
      { maxRecallHops: 1 },
    );
    h.coordinator.startTurn({
      sessionId: "s2",
      turnId: "t2",
      userText: "查记忆",
      mindState: mindState("s2"),
      recentHistory: [],
    });
    await vi.waitFor(() => expect(h.workers).toHaveLength(1));
    expect(h.workers[0]?.directive).toEqual({ kind: "MEMORY_RECALL", queries: ["同一查询"] });
    expect(h.gateInputs[0]?.meter.recallHopCount).toBe(0);

    const workerId = h.workers[0]!.workerId;
    h.coordinator.completeWorker({
      sessionId: "s2",
      workerId,
      mindState: mindState("s2"),
      facts: [],
    });
    await vi.waitFor(() => expect(h.settlements).toHaveLength(1));
    expect(h.gateInputs).toHaveLength(2);
    expect(h.gateInputs[1]?.meter).toMatchObject({
      recallHopCount: 1,
      maxRecallHops: 1,
      recallExhausted: true,
    });
    expect(h.gateInputs[1]?.constraints.allowedWorkKinds).not.toContain("MEMORY_RECALL");
    expect(h.workers).toHaveLength(1);
    expect(h.observations[1]?.decision.work).toEqual([]);
    expect(h.settlements[0]?.reason).toBe("COMPLETED");
    await cleanup(h.coordinator, h.parentScope);
  });

  it("Barge-in 同步 abort 旧 worker 与在途决策，旧回调和旧 LLM 写回不污染新回合", async () => {
    let releaseDecision!: () => void;
    let oldDecisionSignal: AbortSignal | undefined;
    const h = setup([
      silent([recall(["旧查询"])]),
      (input) => {
        oldDecisionSignal = input.signal;
        return new Promise<GateDecision>((resolve) => {
          releaseDecision = () => resolve(utter([]));
        });
      },
      silent(),
    ]);
    h.coordinator.startTurn({
      sessionId: "s3",
      turnId: "old",
      userText: "旧输入",
      mindState: mindState("s3"),
      recentHistory: [],
    });
    await vi.waitFor(() => expect(h.workers).toHaveLength(1));
    const oldWorker = h.workers[0]!;
    h.coordinator.emitStallPulse("s3", "old");
    await vi.waitFor(() => expect(h.gateInputs).toHaveLength(2));
    expect(oldDecisionSignal?.aborted).toBe(false);

    h.coordinator.startTurn({
      sessionId: "s3",
      turnId: "new",
      userText: "新输入",
      mindState: mindState("s3"),
      recentHistory: [],
    });
    expect(oldWorker.scope.signal.aborted).toBe(true);
    expect(oldDecisionSignal?.aborted).toBe(true);
    expect(
      h.settlements.some((item) => item.turnId === "old" && item.reason === "SUPERSEDED"),
    ).toBe(true);

    const late = h.coordinator.completeWorker({
      sessionId: "s3",
      workerId: oldWorker.workerId,
      mindState: mindState("s3", ["旧事实"]),
      facts: [fact("memory:old", "旧事实", oldWorker.workerId)],
    });
    expect(late.accepted).toBe(false);
    releaseDecision();
    await vi.waitFor(() => expect(h.settlements.some((item) => item.turnId === "new")).toBe(true));
    expect(h.speeches).toHaveLength(0);
    const current = h.settlements.find((item) => item.turnId === "new");
    expect(current?.facts).toEqual([]);
    expect(current?.mindState.verifiedFacts).toEqual([]);
    await cleanup(h.coordinator, h.parentScope);
  });

  it("worker 物理超时触发 WORKER_FAILED 后优雅 SETTLED，定时器与 scope 全部回收", async () => {
    const h = setup([silent([recall(["永不返回"])]), silent()], { workerHardTimeoutMs: 15_000 });
    h.coordinator.startTurn({
      sessionId: "s4",
      turnId: "t4",
      userText: "查记忆",
      mindState: mindState("s4"),
      recentHistory: [],
    });
    await vi.waitFor(() => expect(h.workers).toHaveLength(1));
    expect(h.timers.size()).toBe(3); // turn wall + worker hard timeout + non-preemptive stall pulse

    h.timers.fire(2);
    await vi.waitFor(() => expect(h.settlements).toHaveLength(1));
    expect(h.gateInputs[1]?.event).toMatchObject({
      type: "WORKER_FAILED",
      workerId: h.workers[0]!.workerId,
      kind: "memory_recall",
    });
    expect(h.settlements[0]?.reason).toBe("COMPLETED");
    expect(h.workers[0]?.scope.state).toBe("DISPOSED");
    expect(h.timers.size()).toBe(0);
    expect(h.parentScope.snapshot().children).toEqual([]);
    expect(h.parentScope.snapshot().activeTimers).toBe(0);
    await cleanup(h.coordinator, h.parentScope);
  });

  it("抢占先 abort 但等实际旧发言对账后才 SETTLED，退休正文不丢失", async () => {
    const h = setup([utter(["memory:n1"])]);
    h.coordinator.startTurn({
      sessionId: "retire",
      turnId: "old",
      userText: "旧问题",
      mindState: mindState("retire", ["[factId=memory:n1] 旧事实"]),
      recentHistory: [],
    });
    await vi.waitFor(() => expect(h.speeches).toHaveLength(1));
    h.coordinator.preempt("retire", "SUPERSEDED");
    expect(h.speeches[0]?.scope.signal.aborted).toBe(true);
    expect(h.settlements).toHaveLength(0);
    expect(h.coordinator.currentTurnId("retire")).toBeUndefined();
    expect(
      h.coordinator.finishSpeech({
        sessionId: "retire",
        turnId: "old",
        speechId: h.speeches[0]?.speechId,
        kind: "utter",
        text: "实际已播出的旧文本",
        spokenMindVersion: 0,
        wasInterrupted: true,
      }),
    ).toBe(true);
    expect(h.settlements).toHaveLength(1);
    expect(h.settlements[0]).toMatchObject({ reason: "SUPERSEDED", utterCount: 1 });
    expect(h.settlements[0]?.spokenInThisTurn[0]?.text).toBe("实际已播出的旧文本");
    await cleanup(h.coordinator, h.parentScope);
  });

  it("wall 对不产生终端回调的 Talker 仍强制 WALL_TIMEOUT，迟到对账不重入", async () => {
    const h = setup([utter([])], { turnWallTimeoutMs: 10 });
    h.coordinator.startTurn({
      sessionId: "wall",
      turnId: "wall-turn",
      userText: "问题",
      mindState: mindState("wall"),
      recentHistory: [],
    });
    await vi.waitFor(() => expect(h.speeches).toHaveLength(1));
    h.timers.fire(1);
    expect(h.cancelSpeech).toHaveBeenCalled();
    expect(h.settlements).toHaveLength(1);
    expect(h.settlements[0]?.reason).toBe("WALL_TIMEOUT");
    expect(h.coordinator.currentTurnId("wall")).toBeUndefined();
    expect(
      h.coordinator.finishSpeech({
        sessionId: "wall",
        turnId: "wall-turn",
        kind: "utter",
        text: "迟到文本",
        spokenMindVersion: 0,
        wasInterrupted: true,
      }),
    ).toBe(false);
    expect(h.timers.size()).toBe(0);
    await cleanup(h.coordinator, h.parentScope);
  });

  it("在途发言期间 FAILED 与 DONE 按 FIFO 分别重入，失败不被后事件覆盖", async () => {
    const first = utter(["memory:n1"]);
    first.work = [
      { kind: "SPAWN_WORKER", capability: "cap-a", input: {} },
      { kind: "SPAWN_WORKER", capability: "cap-b", input: {} },
    ];
    const h = setup([first, silent(), silent()], {
      allowedCapabilities: ["cap-a", "cap-b"],
    });
    h.coordinator.startTurn({
      sessionId: "fifo",
      turnId: "fifo-turn",
      userText: "问题",
      mindState: mindState("fifo", ["[factId=memory:n1] 旧事实"]),
      recentHistory: [],
    });
    await vi.waitFor(() => expect(h.speeches).toHaveLength(1));
    expect(h.workers).toHaveLength(2);
    const [a, b] = h.workers;
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    h.coordinator.failWorker("fifo", a!.workerId, mindState("fifo"), "A failed");
    h.coordinator.completeWorker({
      sessionId: "fifo",
      workerId: b!.workerId,
      mindState: mindState("fifo"),
      facts: [],
    });
    h.coordinator.finishSpeech({
      sessionId: "fifo",
      turnId: "fifo-turn",
      speechId: h.speeches[0]?.speechId,
      kind: "utter",
      text: "首条",
      spokenMindVersion: 0,
      wasInterrupted: false,
    });
    await vi.waitFor(() => expect(h.settlements).toHaveLength(1));
    expect(h.gateInputs.map((input) => input.event)).toEqual([
      expect.objectContaining({ type: "USER_INPUT" }),
      expect.objectContaining({ type: "WORKER_FAILED", workerId: a!.workerId }),
      expect.objectContaining({ type: "WORKER_DONE", workerId: b!.workerId }),
    ]);
    await cleanup(h.coordinator, h.parentScope);
  });

  it("纯媒体输入在 memory_recall 空命中且 Gate 返回 SILENT 时强制升级为 UTTER，绝不 utterCount=0 静默吞噬", async () => {
    const h = setup([silent([recall(["媒体图片"])]), silent()]);
    h.coordinator.startTurn({
      sessionId: "media-s1",
      turnId: "media-turn-1",
      userText: "[media:image unparsed, assetId=debug-img-1]",
      mindState: mindState("media-s1"),
      recentHistory: [],
      hasMediaInput: true,
    });

    // 第一跳先执行 memory_recall。
    await vi.waitFor(() => expect(h.workers).toHaveLength(1));
    expect(h.gateInputs[0]?.turnContext.hasMediaInput).toBe(true);

    // memory_recall 空命中后重入 Gate；即使 Gate 尝试返回 SILENT + []，确定性清洗层也必须升级为 UTTER(initial)。
    h.coordinator.completeWorker({
      sessionId: "media-s1",
      workerId: h.workers[0]!.workerId,
      mindState: mindState("media-s1"),
      facts: [],
    });
    await vi.waitFor(() => expect(h.speeches).toHaveLength(1));
    expect(h.speeches[0]?.directive).toEqual({
      kind: "UTTER",
      mode: "initial",
      requiredFactIds: [],
    });

    h.coordinator.finishSpeech({
      sessionId: "media-s1",
      turnId: "media-turn-1",
      speechId: h.speeches[0]?.speechId,
      kind: "utter",
      text: "收到这张图片了，你想让我帮你看哪一部分？",
      spokenMindVersion: 0,
      wasInterrupted: false,
    });
    await vi.waitFor(() => expect(h.settlements).toHaveLength(1));
    expect(h.settlements[0]?.utterCount).toBe(1);
    expect(h.settlements[0]?.reason).toBe("COMPLETED");
    await cleanup(h.coordinator, h.parentScope);
  });

  it("透传低权重 ambientNotes 至决策门快照与回合上下文提示", async () => {
    const h = setup([utter([])]);
    const ambientNotes = [
      "[Ambient context (low-weight, informational only): surface=bot-web; location=杭州西湖断桥 (precision=poi)]",
    ];
    h.coordinator.startTurn({
      sessionId: "loc-s1",
      turnId: "loc-turn-1",
      userText: "推荐附近步行可达的散步去处",
      mindState: mindState("loc-s1"),
      recentHistory: [{ role: "user", text: "你好" }],
      ambientNotes,
    });
    await vi.waitFor(() => expect(h.gateInputs).toHaveLength(1));
    expect(h.gateInputs[0]?.turnContext.ambientNotes).toEqual(ambientNotes);
    expect(h.coordinator.getTurnContextHints("loc-s1", "loc-turn-1")).toEqual({
      recentHistory: [{ role: "user", text: "你好" }],
      ambientNotes,
    });
    await cleanup(h.coordinator, h.parentScope);
  });
});
