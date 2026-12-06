import { z } from "zod";

import type { SparkItem } from "./mind-state.js";
import { LatencyTierSchema, PostureSchema } from "./mind-state.js";

/**
 * 能力执行所需的传输配置。
 * allowedTools 至少包含一项，避免 manifest 意外暴露 MCP 服务端的全部工具。
 */
export const TransportConfigSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("mcp_stdio"),
    command: z.string(),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).optional(),
    allowedTools: z.array(z.string()).min(1),
  }),
  z.object({
    type: z.literal("mcp_streamable_http"),
    endpoint: z.string().url(),
    headers: z.record(z.string(), z.string()).optional(),
    allowedTools: z.array(z.string()).min(1),
  }),
  z.object({
    type: z.literal("mcp_sse"),
    endpoint: z.string().url(),
    headers: z.record(z.string(), z.string()).optional(),
    allowedTools: z.array(z.string()).min(1),
  }),
  z.object({
    type: z.literal("local_ts"),
    handlerKey: z.string(),
    allowedTools: z.array(z.string()).min(1),
  }),
]);
export type TransportConfig = z.infer<typeof TransportConfigSchema>;

/**
 * 注册表中的完整能力描述。
 *
 * Tier 隔离体现在消费边界：Tier 1 路由只拿到 Tier1RouterCard 中的稳定摘要，
 * 完整 transport、执行策略和投影规则留在能力执行层，避免把密钥、工具细节
 * 或原始产物扩散到提示词及其他 Tier。
 */
export const CapabilityManifestItemSchema = z.object({
  capId: z.string().min(1),
  domain: z.string().min(1),
  summaryForRouter: z.string().min(1),
  latencyTier: LatencyTierSchema,
  defaultPosture: PostureSchema,
  holdFallbackMs: z.number().int().nonnegative().default(1800),
  transport: TransportConfigSchema,
  executionPolicy: z.object({
    timeoutMs: z.number().positive(),
    cancellable: z.boolean().default(true),
    maxRetries: z.number().nonnegative().default(0),
    stepCheckpoint: z.boolean().default(false),
  }),
  projectionRule: z.object({
    targetSlot: z.enum(["verified_facts", "pending_sparks"]),
    maxSummaryTokens: z.number().positive().default(150),
    storeArtifact: z.boolean().default(false),
    passthroughFields: z.array(z.string()).default([]),
  }),
});
export type CapabilityManifestItem = z.infer<typeof CapabilityManifestItemSchema>;

/** 提供给 Tier 1 路由的只读摘要，刻意排除 transport 与执行内部信息。 */
export interface Tier1RouterCard {
  readonly capId: string;
  readonly domain: string;
  readonly summaryForRouter: string;
  readonly latencyTier: z.infer<typeof LatencyTierSchema>;
  readonly defaultPosture: z.infer<typeof PostureSchema>;
  readonly holdFallbackMs: number;
}

/** Worker 的统一进度/结果结构；原始数据只能经显式投影进入认知状态。 */
export interface WorkerStepUpdate {
  readonly actionId: string;
  readonly capId: string;
  readonly status: "STEP_CLUE" | "DONE" | "FAILED" | "CANCELLED";
  readonly summary: string;
  readonly rawPayload?: Readonly<Record<string, unknown>>;
  readonly artifact?: {
    readonly bytes: Uint8Array;
    readonly mimeType: string;
    readonly filenameHint?: string;
  };
  readonly errorCode?: string;
}

export interface ToolJsonSchema {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

/** MCP 与本地工具共用的执行边界；完整 spec 仅供 Tier 2 慢核与 WorkerPool 使用。 */
export interface CapabilityExecutor {
  listToolSchemas(
    spec: CapabilityManifestItem,
    signal?: AbortSignal,
  ): Promise<readonly ToolJsonSchema[]>;
  execute(input: {
    readonly actionId: string;
    readonly spec: CapabilityManifestItem;
    readonly toolName: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly signal: AbortSignal;
    readonly onStepClue?: (update: WorkerStepUpdate) => Promise<void>;
  }): Promise<WorkerStepUpdate>;
}

/**
 * 把 Worker 输出转换为 MindState 的只读投影。
 * projectToFacts 不得顺手改写 update；projectToSpark 无法安全投影时返回 null。
 */
export interface ResultProjector {
  projectToFacts(update: WorkerStepUpdate): {
    facts: readonly string[];
    passthroughSlots: Readonly<Record<string, string>>;
  };
  projectToSpark(update: WorkerStepUpdate, artifactUrl?: string): SparkItem | null;
}

/** 认知侧车只通过显式输入/输出协作，不直接持有或修改 MindState。 */
export interface CognitiveSidecar {
  sidecarId: string;
  prefetch(input: {
    sessionId: string;
    userText: string;
    signal: AbortSignal;
  }): Promise<readonly string[]>;
  onTurnCommitted(input: {
    sessionId: string;
    userText: string;
    actualBotSpokenText: string;
  }): Promise<Readonly<Record<string, unknown>>>;
}
