import { resolve } from "node:path";
import type {
  ConsumerCursorDiagnostic,
  EffectScope,
  ExtensionFaultSnapshot,
  ExtensionRuntimeSnapshot,
} from "@chorus-bot/contracts";
import {
  EgressEventStream,
  ExtensionSupervisor,
  InteractionManager,
  Ring0Gateway,
  type ExtensionProcessSpec,
} from "@chorus-bot/kernel";
import {
  SqliteEgressEventStore,
  SqliteIngressDedupStore,
  SqlitePendingInteractionStore,
  type EventLogStore,
  type SqliteDatabase,
} from "@chorus-bot/store";

export interface ExtensionsDebugPayload {
  readonly extensions: readonly ExtensionRuntimeSnapshot[];
  readonly cursors: readonly ConsumerCursorDiagnostic[];
  readonly faultSnapshots: readonly ExtensionFaultSnapshot[];
}

export interface WebGatewayRuntime {
  readonly egressStream: EgressEventStream;
  readonly interactions: InteractionManager;
  readonly extensions: ExtensionSupervisor;
  readonly gateway: Ring0Gateway;
  readonly debugSnapshot: () => ExtensionsDebugPayload;
}

export interface CreateWebGatewayRuntimeOptions {
  readonly database: SqliteDatabase;
  readonly eventLog: EventLogStore;
  readonly rootScope: EffectScope;
  readonly dataDirectory: string;
  readonly extensionSpecs?: readonly ExtensionProcessSpec[];
  readonly onError: (error: unknown) => void;
}

/**
 * 组装 Web 服务端对应的 Ring 0 隔离 I/O 运行时（游标事件流、强交互状态机、外层子进程托管器）。
 * 全部子进程与定时器均挂载在 rootScope 树下，保证停机时随主作用域一致回收。
 */
export async function createWebGatewayRuntime(
  options: CreateWebGatewayRuntimeOptions,
): Promise<WebGatewayRuntime> {
  const egressStore = new SqliteEgressEventStore(options.database);
  const interactionStore = new SqlitePendingInteractionStore(options.database);
  const dedupStore = new SqliteIngressDedupStore(options.database);

  const egressStream = new EgressEventStream(egressStore);
  const interactions = new InteractionManager({
    store: interactionStore,
    egressStream,
    onResumeError: options.onError,
  });

  const extensions = new ExtensionSupervisor({
    parentScope: options.rootScope,
    faultSnapshotDir: resolve(options.dataDirectory, "extension-faults"),
    onDiagnosticError: options.onError,
  });

  if (options.extensionSpecs !== undefined && options.extensionSpecs.length > 0) {
    for (const spec of options.extensionSpecs) {
      try {
        await extensions.register(spec);
      } catch (error: unknown) {
        // 单个外层扩展启动失败不影响核心 Web 进程存活（Fail-Open）。
        options.onError(error);
      }
    }
  }

  const gateway = new Ring0Gateway({
    eventLog: options.eventLog,
    dedupStore,
    egressStream,
    interactions,
    extensions,
  });

  return {
    egressStream,
    interactions,
    extensions,
    gateway,
    debugSnapshot: () => ({
      extensions: extensions.snapshots(),
      cursors: egressStream.listConsumerDiagnostics(),
      faultSnapshots: extensions.faultSnapshots(),
    }),
  };
}
