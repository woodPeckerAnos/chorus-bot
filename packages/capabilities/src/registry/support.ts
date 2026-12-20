import {
  CapabilityManifestItemSchema,
  type CapabilitiesStatusSummary,
  type CapabilityExecutor,
  type CapabilityHealthSnapshot,
  type CapabilityHealthState,
  type CapabilityManifestItem,
  type CognitiveSidecar,
  type EffectScope,
  type ResultProjector,
  type Tier1RouterCard,
  type WorkerStepUpdate,
} from "@chorus-bot/contracts";
import { z } from "zod";

import { redactSecrets, type EnvSource } from "../env-placeholder.js";

export interface CapabilityRegistry {
  loadManifestFromYaml(yamlPath: string): Promise<void>;
  registerExecutor(
    transportType: CapabilityManifestItem["transport"]["type"],
    executor: CapabilityExecutor,
  ): void;
  registerProjector(capId: string, projector: ResultProjector): void;
  registerSidecar(sidecar: CognitiveSidecar): void;
  /** Tier 1 名片：只包含 HEALTHY 能力，DEGRADED / DISABLED 自动剔除。 */
  listRouterCards(): readonly Tier1RouterCard[];
  /** DEGRADED / DISABLED 能力返回 false，调用方不得向其派发必败任务。 */
  hasCapability(capId: string): boolean;
  getSpec(capId: string): CapabilityManifestItem;
  getExecutor(capId: string): CapabilityExecutor;
  getProjector(capId: string): ResultProjector;
  listSidecars(): readonly CognitiveSidecar[];
  /**
   * 当前已登记但不可用的能力名片（探活失败 / 缺密钥 / 已禁用）。
   * Step 0 据此把“用户要的能力暂时挂了”转成 missingCapabilities，而不是盲目派发。
   */
  listUnavailableCards?(): readonly Tier1RouterCard[];
}

export interface SubmitActionInput {
  readonly sessionId: string;
  readonly actionId: string;
  readonly capId: string;
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  /** 可选逻辑回合作用域；缺省仍归属长驻 worker-pool，兼容既有直接调用。 */
  readonly parentScope?: import("@chorus-bot/contracts").EffectScope;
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

export type CapabilityReloadOutcome =
  { readonly ok: true; readonly changed: boolean } | { readonly ok: false; readonly error: string };

/** 可按 capId 关闭常驻连接的执行器（目前只有 McpClientPool）。 */
export interface ClosableExecutor {
  close(capId: string): Promise<void>;
  closeAll(): Promise<void>;
}

/** 带 fail-soft 探活与热重载的注册表；组合根只依赖它，不依赖具体实现。 */
export interface ProbingCapabilityRegistry extends CapabilityRegistry {
  probeAll(): Promise<CapabilitiesStatusSummary>;
  status(): CapabilitiesStatusSummary;
  reloadFromYaml(yamlPath: string): Promise<CapabilityReloadOutcome>;
  markDegraded(capId: string, reason: string): void;
  close(): Promise<void>;
}

export interface CapabilityRegistryOptions {
  /** `${ENV_VAR}` 解析用的环境；默认 process.env。 */
  readonly env?: EnvSource;
  readonly now?: () => Date;
  /** manifest 未声明 probeTimeoutMs 时使用的兜底限时；缺省按传输类型取默认档。 */
  readonly probeTimeoutMs?: number;
  readonly onHealthChanged?: (snapshot: CapabilityHealthSnapshot) => void;
  /** 父作用域；缺省时自建独立作用域，既有调用方无需改动。 */
  readonly parentScope?: EffectScope;
}

/** 对整个 YAML 文档验证，而不是逐条 parse 后接受一个部分有效的 manifest。 */
export const CapabilityManifestSchema = z
  .object({
    capabilities: z.array(CapabilityManifestItemSchema),
  })
  .strict();

export interface ResolvedEntry {
  /** 已完成 `${ENV_VAR}` 解析的 spec；只供 Tier 2 执行层读取。 */
  readonly spec: CapabilityManifestItem;
  readonly signature: string;
  readonly requiredEnvVars: readonly string[];
  readonly missingEnvVars: readonly string[];
}

export interface SnapshotInput {
  readonly capId: string;
  readonly domain: string;
  readonly transportType: string;
  readonly enabled: boolean;
  readonly requiredEnvVars: readonly string[];
  readonly missingEnvVars: readonly string[];
  readonly state: CapabilityHealthState;
  readonly lastCheckedAt: string;
  readonly exposedTools?: readonly string[];
  readonly latencyMs?: number;
  readonly error?: string;
}

export function clone<T>(value: T): T {
  return structuredClone(value);
}

export function routerCard(spec: CapabilityManifestItem): Tier1RouterCard {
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

/** 健康快照只允许出现变量名；错误摘要统一脱敏并限长。 */
export function healthSnapshot(input: SnapshotInput): CapabilityHealthSnapshot {
  return Object.freeze({
    capId: input.capId,
    domain: input.domain,
    transportType: input.transportType,
    state: input.state,
    enabled: input.enabled,
    requiredEnvVars: Object.freeze([...input.requiredEnvVars]),
    missingEnvVars: Object.freeze([...input.missingEnvVars]),
    exposedTools: Object.freeze([...(input.exposedTools ?? [])]),
    ...(input.latencyMs === undefined ? {} : { latencyMs: Math.round(input.latencyMs) }),
    lastCheckedAt: input.lastCheckedAt,
    ...(input.error === undefined ? {} : { error: redactSecrets(input.error) }),
  });
}

export function conciseError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 240 ? `${message.slice(0, 240)}…` : message;
}

export function isClosableExecutor(
  value: CapabilityExecutor,
): value is CapabilityExecutor & ClosableExecutor {
  const candidate = value as Partial<ClosableExecutor>;
  return typeof candidate.close === "function" && typeof candidate.closeAll === "function";
}
