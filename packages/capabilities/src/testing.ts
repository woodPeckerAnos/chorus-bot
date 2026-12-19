import type {
  CapabilityExecutor,
  CapabilityManifestItem,
  ToolJsonSchema,
  WorkerStepUpdate,
} from "@chorus-bot/contracts";

export type SleepMockReceipt = Partial<WorkerStepUpdate>;

export interface SleepMockExecutorOptions {
  readonly delayMs?: number;
  readonly tools?: readonly ToolJsonSchema[];
  readonly receipt?:
    | SleepMockReceipt
    | ((
        input: Parameters<CapabilityExecutor["execute"]>[0],
      ) => SleepMockReceipt | Promise<SleepMockReceipt>);
  readonly onAbort?: (actionId: string) => void;
}

const DEFAULT_TOOLS: readonly ToolJsonSchema[] = [
  {
    name: "sleep",
    description: "Wait for a configurable interval",
    inputSchema: {
      type: "object",
      properties: { delayMs: { type: "number", minimum: 0 } },
    },
  },
];

function abortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

/**
 * E2E 使用的可控执行器：默认在延迟后 DONE；abort 时立即 reject，且公开实际
 * 收到的 signal。测试不必依赖任意 sleep 来猜测取消是否传到 worker。
 */
export class SleepMockExecutor implements CapabilityExecutor {
  readonly #options: SleepMockExecutorOptions;
  readonly #signals = new Map<string, AbortSignal[]>();
  readonly #abortedActionIds = new Set<string>();

  public constructor(options: SleepMockExecutorOptions = {}) {
    const delayMs = options.delayMs ?? 10;
    if (!Number.isFinite(delayMs) || delayMs < 0) {
      throw new TypeError("SleepMockExecutor delayMs must be a finite non-negative number");
    }
    this.#options = { ...options, delayMs };
  }

  public signalsFor(actionId: string): readonly AbortSignal[] {
    return Object.freeze([...(this.#signals.get(actionId) ?? [])]);
  }

  public lastSignalFor(actionId: string): AbortSignal | undefined {
    return this.#signals.get(actionId)?.at(-1);
  }

  public hasObservedAbort(actionId: string): boolean {
    return this.#abortedActionIds.has(actionId);
  }

  public listToolSchemas(
    spec: CapabilityManifestItem,
    signal?: AbortSignal,
  ): Promise<readonly ToolJsonSchema[]> {
    signal?.throwIfAborted();
    const allowed = new Set(spec.transport.allowedTools);
    const tools = (this.#options.tools ?? DEFAULT_TOOLS).filter((tool) => allowed.has(tool.name));
    return Promise.resolve(structuredClone(tools));
  }

  public async execute(input: {
    actionId: string;
    spec: CapabilityManifestItem;
    toolName: string;
    args: Readonly<Record<string, unknown>>;
    signal: AbortSignal;
    onStepClue?: (update: WorkerStepUpdate) => Promise<void>;
  }): Promise<WorkerStepUpdate> {
    if (!input.spec.transport.allowedTools.includes(input.toolName)) {
      throw new Error(`Tool ${input.toolName} is not in allowedTools`);
    }

    const signals = this.#signals.get(input.actionId) ?? [];
    signals.push(input.signal);
    this.#signals.set(input.actionId, signals);

    const delayValue = input.args["delayMs"];
    const delayMs = typeof delayValue === "number" ? delayValue : (this.#options.delayMs ?? 10);
    if (!Number.isFinite(delayMs) || delayMs < 0) {
      throw new TypeError("delayMs must be a finite non-negative number");
    }

    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        this.#abortedActionIds.add(input.actionId);
        this.#options.onAbort?.(input.actionId);
        reject(abortError());
      };
      const timer = setTimeout(() => {
        input.signal.removeEventListener("abort", onAbort);
        resolve();
      }, delayMs);

      if (input.signal.aborted) {
        onAbort();
      } else {
        input.signal.addEventListener("abort", onAbort, { once: true });
      }
    });

    const configured =
      typeof this.#options.receipt === "function"
        ? await this.#options.receipt(input)
        : (this.#options.receipt ?? {});
    return {
      status: "DONE",
      summary: "Sleep completed",
      ...configured,
      actionId: input.actionId,
      capId: input.spec.capId,
    };
  }
}
