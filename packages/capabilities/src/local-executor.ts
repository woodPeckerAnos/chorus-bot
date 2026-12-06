import type {
  CapabilityExecutor,
  CapabilityManifestItem,
  ToolJsonSchema,
  TransportConfig,
  WorkerStepUpdate,
} from "@chorus-bot/contracts";

export interface LocalTsHandlerInput {
  readonly actionId: string;
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
  readonly onStepClue?: (update: WorkerStepUpdate) => Promise<void>;
}

export type LocalTsHandlerResult =
  | WorkerStepUpdate
  | Omit<WorkerStepUpdate, "actionId" | "capId">;

export type LocalTsHandler = (
  input: LocalTsHandlerInput,
) => LocalTsHandlerResult | Promise<LocalTsHandlerResult>;

interface Registration {
  readonly handler: LocalTsHandler;
  readonly tools: readonly ToolJsonSchema[];
}

function localTransport(
  spec: CapabilityManifestItem,
): Extract<TransportConfig, { type: "local_ts" }> {
  if (spec.transport.type !== "local_ts") {
    throw new TypeError(`LocalTsExecutor cannot execute transport: ${spec.transport.type}`);
  }
  return spec.transport;
}

/** 基于 handlerKey 的显式本地函数注册，不使用动态 import 或 eval。 */
export class LocalTsExecutor implements CapabilityExecutor {
  readonly #registrations = new Map<string, Registration>();

  public register(
    handlerKey: string,
    handler: LocalTsHandler,
    tools: readonly ToolJsonSchema[] = [],
  ): void {
    if (handlerKey.length === 0) {
      throw new TypeError("handlerKey must not be empty");
    }
    if (this.#registrations.has(handlerKey)) {
      throw new Error(`Duplicate local_ts handlerKey: ${handlerKey}`);
    }
    this.#registrations.set(handlerKey, {
      handler,
      tools: tools.map((tool) => ({ ...tool, inputSchema: structuredClone(tool.inputSchema) })),
    });
  }

  public unregister(handlerKey: string): boolean {
    return this.#registrations.delete(handlerKey);
  }

  public listToolSchemas(
    spec: CapabilityManifestItem,
    signal?: AbortSignal,
  ): Promise<readonly ToolJsonSchema[]> {
    const transport = localTransport(spec);
    signal?.throwIfAborted();
    const registration = this.#registrations.get(transport.handlerKey);
    if (!registration) {
      return Promise.reject(new Error(`No local_ts handler registered: ${transport.handlerKey}`));
    }

    const allowed = new Set(transport.allowedTools);
    const registeredTools = registration.tools.filter((tool) => allowed.has(tool.name));
    // 简单本地函数可以只声明 allowedTools；为其提供最小的 object schema，
    // 但绝不因此暴露 allowedTools 之外的已注册工具。
    const tools =
      registeredTools.length > 0
        ? registeredTools
        : transport.allowedTools.map((name) => ({
            name,
            description: `Local tool ${name}`,
            inputSchema: { type: "object" },
          }));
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
    const transport = localTransport(input.spec);
    input.signal.throwIfAborted();
    if (!transport.allowedTools.includes(input.toolName)) {
      throw new Error(`Tool ${input.toolName} is not in allowedTools`);
    }
    const registration = this.#registrations.get(transport.handlerKey);
    if (!registration) {
      throw new Error(`No local_ts handler registered: ${transport.handlerKey}`);
    }

    const capId = input.spec.capId;
    const onStepClue = input.onStepClue
      ? async (update: WorkerStepUpdate): Promise<void> => {
          await input.onStepClue?.({
            ...update,
            actionId: input.actionId,
            capId,
            status: "STEP_CLUE",
          });
        }
      : undefined;

    const result = await registration.handler({
      actionId: input.actionId,
      toolName: input.toolName,
      args: input.args,
      signal: input.signal,
      ...(onStepClue ? { onStepClue } : {}),
    });

    // 无论 handler 是否返回了自带 id，都由适配边界按完整 spec 统一校正，
    // 防止进度被路由到另一个 capability/action。
    return { ...result, actionId: input.actionId, capId };
  }
}
