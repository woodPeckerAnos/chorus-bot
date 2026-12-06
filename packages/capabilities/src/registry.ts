import { readFile } from "node:fs/promises";

import {
  CapabilityManifestItemSchema,
  type CapabilityExecutor,
  type CapabilityManifestItem,
  type CognitiveSidecar,
  type ResultProjector,
  type Tier1RouterCard,
  type TransportConfig,
  type WorkerStepUpdate,
} from "@chorus-bot/contracts";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

import { DefaultResultProjector } from "./default-projector.js";

export interface CapabilityRegistry {
  loadManifestFromYaml(yamlPath: string): Promise<void>;
  registerExecutor(
    transportType: CapabilityManifestItem["transport"]["type"],
    executor: CapabilityExecutor,
  ): void;
  registerProjector(capId: string, projector: ResultProjector): void;
  registerSidecar(sidecar: CognitiveSidecar): void;
  listRouterCards(): readonly Tier1RouterCard[];
  hasCapability(capId: string): boolean;
  getSpec(capId: string): CapabilityManifestItem;
  getExecutor(capId: string): CapabilityExecutor;
  getProjector(capId: string): ResultProjector;
  listSidecars(): readonly CognitiveSidecar[];
}

export interface SubmitActionInput {
  readonly sessionId: string;
  readonly actionId: string;
  readonly capId: string;
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly onUpdate: (update: WorkerStepUpdate) => Promise<void>;
}

export interface ActiveActionRef {
  readonly actionId: string;
  readonly capId: string;
}

export interface WorkerPool {
  submit(input: SubmitActionInput): void;
  cancel(actionId: string, reason: string): Promise<void>;
  isCancelled(actionId: string): boolean;
  listActiveActions(sessionId: string): readonly ActiveActionRef[];
}

/** 对整个 YAML 文档验证，而不是逐条 parse 后接受一个部分有效的 manifest。 */
const CapabilityManifestSchema = z
  .object({
    capabilities: z.array(CapabilityManifestItemSchema),
  })
  .strict();

function clone<T>(value: T): T {
  return structuredClone(value);
}

function routerCard(spec: CapabilityManifestItem): Tier1RouterCard {
  // 这里刻意逐字段挑选，不能用“删除 transport”之类的浅拷贝：未来 spec
  // 新增的密钥或执行细节也不应意外泄漏给 Tier 1。
  return Object.freeze({
    capId: spec.capId,
    domain: spec.domain,
    summaryForRouter: spec.summaryForRouter,
    latencyTier: spec.latencyTier,
    defaultPosture: spec.defaultPosture,
    holdFallbackMs: spec.holdFallbackMs,
  });
}

export class DefaultCapabilityRegistry implements CapabilityRegistry {
  readonly #specs = new Map<string, CapabilityManifestItem>();
  readonly #executors = new Map<TransportConfig["type"], CapabilityExecutor>();
  readonly #projectors = new Map<string, ResultProjector>();
  readonly #sidecars = new Map<string, CognitiveSidecar>();

  public async loadManifestFromYaml(yamlPath: string): Promise<void> {
    const source = await readFile(yamlPath, "utf8");
    const document = CapabilityManifestSchema.parse(parseYaml(source));
    const incoming = new Map<string, CapabilityManifestItem>();

    // 先在临时 Map 中完成全部冲突检测，再统一提交。这样 YAML 后半段若出现
    // 重复 capId，不会留下“前几条已注册、后几条失败”的半加载状态。
    for (const item of document.capabilities) {
      if (this.#specs.has(item.capId) || incoming.has(item.capId)) {
        throw new Error(`Duplicate capability capId: ${item.capId}`);
      }
      incoming.set(item.capId, clone(item));
    }

    for (const [capId, spec] of incoming) {
      this.#specs.set(capId, spec);
    }
  }

  public registerExecutor(
    transportType: CapabilityManifestItem["transport"]["type"],
    executor: CapabilityExecutor,
  ): void {
    this.#executors.set(transportType, executor);
  }

  public registerProjector(capId: string, projector: ResultProjector): void {
    this.#projectors.set(capId, projector);
  }

  public registerSidecar(sidecar: CognitiveSidecar): void {
    if (this.#sidecars.has(sidecar.sidecarId)) {
      throw new Error(`Duplicate cognitive sidecar id: ${sidecar.sidecarId}`);
    }
    this.#sidecars.set(sidecar.sidecarId, sidecar);
  }

  public listRouterCards(): readonly Tier1RouterCard[] {
    return Object.freeze(Array.from(this.#specs.values(), (spec) => routerCard(spec)));
  }

  public hasCapability(capId: string): boolean {
    return this.#specs.has(capId);
  }

  public getSpec(capId: string): CapabilityManifestItem {
    const spec = this.#specs.get(capId);
    if (!spec) {
      throw new Error(`Unknown capability: ${capId}`);
    }

    // structuredClone 包含嵌套 transport/projectionRule，调用方即使修改返回值，
    // 也无法污染后续路由、执行或投影所看到的配置。
    return clone(spec);
  }

  public getExecutor(capId: string): CapabilityExecutor {
    const spec = this.#specs.get(capId);
    if (!spec) {
      throw new Error(`Unknown capability: ${capId}`);
    }
    const executor = this.#executors.get(spec.transport.type);
    if (!executor) {
      throw new Error(
        `No executor registered for transport ${spec.transport.type} (capability ${capId})`,
      );
    }
    return executor;
  }

  public getProjector(capId: string): ResultProjector {
    const spec = this.#specs.get(capId);
    if (!spec) {
      throw new Error(`Unknown capability: ${capId}`);
    }

    const registered = this.#projectors.get(capId);
    if (registered) {
      return registered;
    }

    const projector = new DefaultResultProjector(spec);
    this.#projectors.set(capId, projector);
    return projector;
  }

  public listSidecars(): readonly CognitiveSidecar[] {
    return Object.freeze([...this.#sidecars.values()]);
  }
}
