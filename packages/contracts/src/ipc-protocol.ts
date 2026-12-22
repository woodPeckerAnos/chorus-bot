import { z } from "zod";
import {
  ChannelCapabilitiesSchema,
  InputEnvelopeSchema,
  SteadyEgressEventSchema,
  SteadyEgressKindSchema,
} from "./io-protocol.js";

/**
 * 跨进程 NDJSON IPC 契约（v1）。
 * 覆盖生命周期、上行提交、强交互解析、游标消费与同步外挂钩子。
 */

export const IPC_PROTOCOL_VERSION = 1 as const;

export const ExtensionHookNameSchema = z.enum([
  "hook.preprocess_input",
  "hook.decorate_prompt",
  "hook.render_egress",
]);
export type ExtensionHookName = z.infer<typeof ExtensionHookNameSchema>;

export const IpcMethodSchema = z.enum([
  "sys.hello",
  "sys.ping",
  "sys.drain",
  "ingress.submit",
  "interaction.resolve",
  "stream.pull",
  "stream.ack",
  "stream.hint",
  "hook.preprocess_input",
  "hook.decorate_prompt",
  "hook.render_egress",
  "card.list",
  "card.activate",
]);
export type IpcMethod = z.infer<typeof IpcMethodSchema>;

export const ExtensionLimitsSchema = z.object({
  maxRssBytes: z.number().int().positive().optional(),
  defaultTimeoutMs: z.number().int().positive().optional(),
  maxConcurrency: z.number().int().positive().optional(),
});
export type ExtensionLimits = z.infer<typeof ExtensionLimitsSchema>;

export const ExtensionChannelDescriptorSchema = z.object({
  channelId: z.string().min(1),
  capabilities: ChannelCapabilitiesSchema,
});
export type ExtensionChannelDescriptor = z.infer<typeof ExtensionChannelDescriptorSchema>;

export const ExtensionManifestSchema = z.object({
  extensionId: z.string().min(1),
  buildRef: z.string().min(1),
  hooks: z.array(ExtensionHookNameSchema),
  channel: ExtensionChannelDescriptorSchema.optional(),
  limits: ExtensionLimitsSchema.default({}),
});
export type ExtensionManifest = z.infer<typeof ExtensionManifestSchema>;

export const SysPingResultSchema = z.object({
  rssBytes: z.number().int().nonnegative(),
  pendingCount: z.number().int().nonnegative(),
  uptimeMs: z.number().nonnegative().optional(),
});
export type SysPingResult = z.infer<typeof SysPingResultSchema>;

export const SysDrainResultSchema = z.object({
  drained: z.boolean(),
  remainingPending: z.number().int().nonnegative(),
});
export type SysDrainResult = z.infer<typeof SysDrainResultSchema>;

export const IpcErrorPayloadSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  retryable: z.boolean().optional(),
  details: z.unknown().optional(),
});
export type IpcErrorPayload = z.infer<typeof IpcErrorPayloadSchema>;

/** req 强制带 reqId、traceId、method、deadlineAt。 */
export const IpcRequestFrameSchema = z.object({
  v: z.literal(IPC_PROTOCOL_VERSION),
  kind: z.literal("req"),
  reqId: z.string().min(1),
  traceId: z.string().min(1),
  method: IpcMethodSchema,
  deadlineAt: z.number().int().nonnegative(),
  params: z.unknown().optional(),
});
export type IpcRequestFrame = z.infer<typeof IpcRequestFrameSchema>;

export const IpcResponseFrameSchema = z.object({
  v: z.literal(IPC_PROTOCOL_VERSION),
  kind: z.literal("res"),
  reqId: z.string().min(1),
  traceId: z.string().min(1).optional(),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: IpcErrorPayloadSchema.optional(),
});
export type IpcResponseFrame = z.infer<typeof IpcResponseFrameSchema>;

export const IpcNotifyFrameSchema = z.object({
  v: z.literal(IPC_PROTOCOL_VERSION),
  kind: z.literal("notify"),
  traceId: z.string().min(1).optional(),
  method: IpcMethodSchema,
  params: z.unknown().optional(),
});
export type IpcNotifyFrame = z.infer<typeof IpcNotifyFrameSchema>;

export const IpcFrameSchema = z.discriminatedUnion("kind", [
  IpcRequestFrameSchema,
  IpcResponseFrameSchema,
  IpcNotifyFrameSchema,
]);
export type IpcFrame = z.infer<typeof IpcFrameSchema>;

/** 同步外挂与网关方法的严格入参/出参 Schema。 */
export const IngressSubmitParamsSchema = z.object({
  envelope: InputEnvelopeSchema,
  capabilities: ChannelCapabilitiesSchema.optional(),
});
export type IngressSubmitParams = z.infer<typeof IngressSubmitParamsSchema>;

export const InteractionResolveParamsSchema = z.object({
  interactionId: z.string().min(1),
  sessionId: z.string().min(1),
  response: z.unknown(),
  actorId: z.string().min(1).optional(),
});
export type InteractionResolveParams = z.infer<typeof InteractionResolveParamsSchema>;

export const StreamPullParamsSchema = z.object({
  consumerId: z.string().min(1),
  sessionId: z.string().min(1).optional(),
  afterSeq: z.number().int().nonnegative(),
  limit: z.number().int().positive().max(500).optional(),
});
export type StreamPullParams = z.infer<typeof StreamPullParamsSchema>;

export const StreamPullResultSchema = z.object({
  events: z.array(SteadyEgressEventSchema),
  prunedInteractionIds: z.array(z.string()),
  lastSeq: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});
export type StreamPullResult = z.infer<typeof StreamPullResultSchema>;

export const StreamAckParamsSchema = z.object({
  consumerId: z.string().min(1),
  seq: z.number().int().nonnegative(),
});
export type StreamAckParams = z.infer<typeof StreamAckParamsSchema>;

export const StreamHintParamsSchema = z.object({
  sessionId: z.string().min(1),
  latestSeq: z.number().int().positive(),
  turnId: z.string().min(1).optional(),
  kind: SteadyEgressKindSchema.optional(),
});
export type StreamHintParams = z.infer<typeof StreamHintParamsSchema>;

export const PreprocessInputParamsSchema = z.object({
  envelope: InputEnvelopeSchema,
  capabilities: ChannelCapabilitiesSchema.optional(),
});
export type PreprocessInputParams = z.infer<typeof PreprocessInputParamsSchema>;

export const PreprocessInputResultSchema = z.object({
  envelope: InputEnvelopeSchema,
  annotations: z.record(z.string(), z.unknown()).optional(),
});
export type PreprocessInputResult = z.infer<typeof PreprocessInputResultSchema>;

export const PromptFewShotSchema = z.object({
  user: z.string().min(1),
  assistant: z.string().min(1),
});
export type PromptFewShot = z.infer<typeof PromptFewShotSchema>;

export const DecoratePromptParamsSchema = z.object({
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  baseSystemPrompt: z.string(),
  capabilities: ChannelCapabilitiesSchema,
  locale: z.string().min(1).optional(),
  /** 宿主透传的当前激活角色卡 ID；子进程重启或金丝雀回滚后据此恢复目标卡片而非退回默认卡。 */
  activeCardId: z.string().min(1).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
/** 与外部文档命名对齐的别名。 */
export const DecoratePromptInputSchema = DecoratePromptParamsSchema;
export type DecoratePromptParams = z.infer<typeof DecoratePromptParamsSchema>;
export type DecoratePromptInput = DecoratePromptParams;

export const DecoratePromptResultSchema = z.object({
  systemPrompt: z.string().min(1),
  styleDirectives: z.array(z.string()).optional(),
  fewShots: z.array(PromptFewShotSchema).optional(),
  /** 关键词/正则动态触发的世界书条目（constant=false），独立输出供尾部动态注入，绝不污染稳态 System Prompt 头部前缀缓存。 */
  dynamicLorebookBlocks: z.array(z.string()).optional(),
  /** 独立输出的高权重尾部指令（如 SillyTavern post_history_instructions），紧贴对话历史底部注入。 */
  postHistoryInstructions: z.string().optional(),
  /** 生效角色卡名称（供可观测调试展示）。 */
  cardName: z.string().optional(),
  /** 本轮命中的动态世界书条目名/ID（供调试排查）。 */
  matchedLorebookEntries: z.array(z.string()).optional(),
});
export type DecoratePromptResult = z.infer<typeof DecoratePromptResultSchema>;

export const RenderEgressParamsSchema = z.object({
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  text: z.string(),
  capabilities: ChannelCapabilitiesSchema,
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type RenderEgressParams = z.infer<typeof RenderEgressParamsSchema>;

export const RenderEgressResultSchema = z.object({
  text: z.string(),
  segments: z.array(z.string()).min(1),
  format: z.enum(["full", "subset", "plain_text"]),
});
export type RenderEgressResult = z.infer<typeof RenderEgressResultSchema>;

/** 角色卡管理子进程 IPC 契约（card.list / card.activate）：宿主不直接解析或引用外层卡片模块。 */
export const CharacterCardMetadataSchema = z.object({
  name: z.string().min(1),
  spec: z.enum(["chara_card_v2", "chara_card_v3", "legacy_yaml"]),
  specVersion: z.string().min(1),
  sourceFormat: z.enum(["json", "png", "yaml"]),
  description: z.string(),
  tags: z.array(z.string()),
  creator: z.string(),
  hasLorebook: z.boolean(),
  lorebookEntryCount: z.number().int().nonnegative(),
  hasPostHistoryInstructions: z.boolean(),
});
export type CharacterCardMetadata = z.infer<typeof CharacterCardMetadataSchema>;

export const ManagedCharacterCardItemSchema = z.object({
  id: z.string().min(1),
  filename: z.string().min(1),
  source: z.enum(["builtin", "uploaded"]),
  active: z.boolean(),
  name: z.string().min(1),
  format: z.enum(["json", "png", "yaml"]),
  tags: z.array(z.string()),
  metadata: CharacterCardMetadataSchema,
});
export type ManagedCharacterCardItem = z.infer<typeof ManagedCharacterCardItemSchema>;

export const CardListParamsSchema = z.object({
  activeCardId: z.string().min(1).optional(),
});
export type CardListParams = z.infer<typeof CardListParamsSchema>;

export const CardListResultSchema = z.object({
  activeCardId: z.string().min(1).nullable(),
  activeCard: ManagedCharacterCardItemSchema.nullable(),
  cards: z.array(ManagedCharacterCardItemSchema),
});
export type CardListResult = z.infer<typeof CardListResultSchema>;

export const CardActivateParamsSchema = z.union([
  z.object({
    cardId: z.string().min(1),
  }),
  z.object({
    filename: z.string().min(1),
    contentBase64: z.string().min(1),
  }),
]);
export type CardActivateParams = z.infer<typeof CardActivateParamsSchema>;

export const CardActivateResultSchema = z.object({
  activeCardId: z.string().min(1),
  activeCard: ManagedCharacterCardItemSchema,
  cards: z.array(ManagedCharacterCardItemSchema),
});
export type CardActivateResult = z.infer<typeof CardActivateResultSchema>;

/** 四态熔断机与诊断快照契约。 */
export const CircuitBreakerStateSchema = z.enum(["CLOSED", "OPEN", "HALF_OPEN", "ROLLBACK"]);
export type CircuitBreakerState = z.infer<typeof CircuitBreakerStateSchema>;

export const ExtensionFaultSnapshotSchema = z.object({
  snapshotId: z.string().min(1),
  extensionId: z.string().min(1),
  buildRef: z.string().min(1),
  rollbackToRef: z.string().min(1).optional(),
  reason: z.string().min(1),
  circuitState: CircuitBreakerStateSchema,
  failedAt: z.string().datetime(),
  inputSummary: z.string(),
  stderrTail: z.array(z.string()),
  failureCount: z.number().int().nonnegative(),
  failureRate: z.number().min(0).max(1),
});
export type ExtensionFaultSnapshot = z.infer<typeof ExtensionFaultSnapshotSchema>;

export const ExtensionRuntimeSnapshotSchema = z.object({
  extensionId: z.string().min(1),
  buildRef: z.string().min(1),
  lastKnownGoodRef: z.string().min(1).optional(),
  bannedBuildRefs: z.array(z.string()),
  state: CircuitBreakerStateSchema,
  /** 子进程实时存活布尔态；意外退出后立即置 false，避免与熔断器 CLOSED 混淆。 */
  alive: z.boolean(),
  pid: z.number().int().positive().nullable(),
  rssBytes: z.number().int().nonnegative(),
  pendingCount: z.number().int().nonnegative(),
  failureCount: z.number().int().nonnegative(),
  /** 近 60s 滑动窗口内调用数（用于计算窗口失败率）。 */
  totalCalls: z.number().int().nonnegative(),
  /** 槽位生命周期累计总调用数（不随 60s 滑动窗归零）。 */
  lifetimeCalls: z.number().int().nonnegative(),
  /** 最近一次调用耗时（毫秒）；尚未被调用时为 null。 */
  lastLatencyMs: z.number().nonnegative().nullable(),
  /** 意外崩溃退出累计次数（含空闲态被 kill -9）。 */
  crashCount: z.number().int().nonnegative(),
  /** 自愈重建（respawn）成功累计次数。 */
  restartCount: z.number().int().nonnegative(),
  failureRate: z.number().min(0).max(1),
  consecutiveFailures: z.number().int().nonnegative(),
  consecutiveTimeouts: z.number().int().nonnegative(),
  inCanary: z.boolean(),
  canaryStartedAt: z.number().int().nonnegative().optional(),
  openUntil: z.number().int().nonnegative().optional(),
  lastError: z.string().optional(),
  hooks: z.array(ExtensionHookNameSchema),
});
export type ExtensionRuntimeSnapshot = z.infer<typeof ExtensionRuntimeSnapshotSchema>;

export const ConsumerCursorDiagnosticSchema = z.object({
  consumerId: z.string().min(1),
  lastAckedSeq: z.number().int().nonnegative(),
  latestSeq: z.number().int().nonnegative(),
  unackedCount: z.number().int().nonnegative(),
  lagging: z.boolean(),
  updatedAt: z.number().int().nonnegative(),
});
export type ConsumerCursorDiagnostic = z.infer<typeof ConsumerCursorDiagnosticSchema>;

/** 严格编码 NDJSON 单帧（不含内嵌换行）。 */
export function encodeIpcFrame(frame: IpcFrame): string {
  const validated = IpcFrameSchema.parse(frame);
  return `${JSON.stringify(validated)}\n`;
}

/** 严格解析并校验单行 NDJSON 帧。 */
export function parseIpcFrame(line: string): IpcFrame {
  const raw: unknown = JSON.parse(line);
  return IpcFrameSchema.parse(raw);
}
