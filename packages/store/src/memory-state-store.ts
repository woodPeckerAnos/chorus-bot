import type { MindState } from "@chorus-bot/contracts";

import type { MindStateStore, MindStateUpdater } from "./interfaces.js";

export class ConcurrencyError extends Error {
  public readonly sessionId: string;
  public readonly expectedVersion: number;
  public readonly actualVersion: number;

  public constructor(
    sessionId: string,
    expectedVersion: number,
    actualVersion: number,
  ) {
    super(
      `MindState concurrency conflict for session "${sessionId}": `
        + `expected stateVersion ${expectedVersion}, actual ${actualVersion}`,
    );
    this.name = "ConcurrencyError";
    this.sessionId = sessionId;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * 新会话的空白 MindState。
 *
 * 导出给持久化实现复用：内存版与 SQLite 版必须给出完全一致的初始状态，
 * 否则同一个会话从内存切到持久化（或反过来）时，状态字段会凭空多出或少掉。
 */
export function createInitialMindState(sessionId: string): MindState {
  return {
    sessionId,
    stateVersion: 0,
    updatedAt: new Date().toISOString(),
    emotionalState: {},
    recalledMemories: [],
    priorityDirectives: [],
    pragmaticTelemetry: [],
    verifiedFacts: [],
    pendingSparks: [],
    passthroughSlots: {},
  };
}

/** 进程内 MindState 快照存储。 */
export class MemoryStateStore implements MindStateStore {
  readonly #states = new Map<string, MindState>();
  readonly #initialState: MindState | undefined;

  /** 可注入初始模板；sessionId 会按 get/update 的键重新绑定。 */
  public constructor(initialState?: MindState) {
    this.#initialState = initialState === undefined ? undefined : clone(initialState);
  }

  #getOrCreate(sessionId: string): MindState {
    const existing = this.#states.get(sessionId);
    if (existing !== undefined) {
      return existing;
    }

    const template = this.#initialState === undefined
      ? createInitialMindState(sessionId)
      : clone(this.#initialState);
    const initial = { ...template, sessionId };
    this.#states.set(sessionId, initial);
    return initial;
  }

  public async get(sessionId: string): Promise<MindState> {
    // 不允许调用方通过修改 get 的返回值绕过 CAS，直接篡改 Map 中的快照。
    return clone(this.#getOrCreate(sessionId));
  }

  public async update(
    sessionId: string,
    updater: MindStateUpdater,
    expectedVersion?: number,
  ): Promise<MindState> {
    const current = this.#getOrCreate(sessionId);
    const actualVersion = current.stateVersion;

    // updater 是同步函数，且此方法在检查、替换之间没有任何 await；因此单个
    // Node.js 线程内检查与提交不可交错。expectedVersion 是必须匹配的写入
    // 栅栏，而不是提示：不匹配时绝不执行 updater，也不修改状态或时间戳。
    if (expectedVersion !== undefined && expectedVersion !== actualVersion) {
      throw new ConcurrencyError(sessionId, expectedVersion, actualVersion);
    }

    // updater 只能看到私有副本；即使它保留引用或稍后修改 draft，也不会
    // 污染已提交状态。返回结果同样再次拷贝，切断反向篡改路径。
    const draft = clone(current);
    const update = clone(updater(draft));
    const committed: MindState = {
      ...update,
      sessionId,
      stateVersion: actualVersion + 1,
      updatedAt: new Date().toISOString(),
    };
    this.#states.set(sessionId, committed);
    return clone(committed);
  }
}

export { MemoryStateStore as MemoryMindStateStore };
