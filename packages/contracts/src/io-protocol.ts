import { z } from "zod";

/**
 * Ring 0 / Ring 2-3 公共输入、输出、失败分类、能力矩阵与强交互契约。
 * 跨边界唯一静态真相源：Ring 0 核心与所有外层扩展均须严格遵循此处 Schema。
 */

export const MessageVisibilitySchema = z.enum(["normal", "quarantined"]);
export type MessageVisibility = z.infer<typeof MessageVisibilitySchema>;

export const TextInputPartSchema = z.object({
  type: z.literal("text"),
  content: z.string(),
});
export type TextInputPart = z.infer<typeof TextInputPartSchema>;

export const MediaKindSchema = z.enum(["image", "video", "audio"]);
export type MediaKind = z.infer<typeof MediaKindSchema>;

export const MediaInputPartSchema = z.object({
  type: z.literal("media"),
  kind: MediaKindSchema,
  assetId: z.string().min(1),
  mimeType: z.string().min(1).optional(),
  durationMs: z.number().nonnegative().finite().optional(),
  fastSummary: z.string().optional(),
});
export type MediaInputPart = z.infer<typeof MediaInputPartSchema>;

export const ThreadLogMessageSchema = z.object({
  sender: z.string().min(1),
  ts: z.union([z.string().min(1), z.number().finite()]),
  text: z.string(),
});
export type ThreadLogMessage = z.infer<typeof ThreadLogMessageSchema>;

export const ThreadLogInputPartSchema = z.object({
  type: z.literal("thread_log"),
  title: z.string().optional(),
  messages: z.array(ThreadLogMessageSchema),
});
export type ThreadLogInputPart = z.infer<typeof ThreadLogInputPartSchema>;

export const InputPartSchema = z.discriminatedUnion("type", [
  TextInputPartSchema,
  MediaInputPartSchema,
  ThreadLogInputPartSchema,
]);
export type InputPart = z.infer<typeof InputPartSchema>;

export const AmbientLocationSchema = z.object({
  label: z.string().min(1),
  coords: z.tuple([z.number().finite(), z.number().finite()]).optional(),
  precision: z.enum(["city", "poi"]),
});
export type AmbientLocation = z.infer<typeof AmbientLocationSchema>;

export const InputAmbientSchema = z.object({
  location: AmbientLocationSchema.optional(),
  clientSurface: z.string().min(1),
  quotedTurnId: z.string().min(1).optional(),
});
export type InputAmbient = z.infer<typeof InputAmbientSchema>;

/** 标准化输入信封；idempotencyKey 必填用于防重放幂等去重。 */
export const InputEnvelopeSchema = z.object({
  turnId: z.string().min(1),
  sessionId: z.string().min(1),
  idempotencyKey: z.string().min(1),
  parts: z.array(InputPartSchema).min(1),
  ambient: InputAmbientSchema.optional(),
});
export type InputEnvelope = z.infer<typeof InputEnvelopeSchema>;

/** 统一失败分类枚举。 */
export const FailureTaxonomySchema = z.enum([
  "INPUT_BLOCKED",
  "OUTPUT_BLOCKED",
  "UPSTREAM_TRANSIENT",
  "TOOL_OR_SCHEMA_FAIL",
]);
export type FailureTaxonomy = z.infer<typeof FailureTaxonomySchema>;

export const FailureNoticeSchema = z.object({
  code: FailureTaxonomySchema,
  turnId: z.string().min(1),
  retryable: z.boolean(),
  userHint: z.string().min(1),
  quarantinedNodeIds: z.array(z.string().min(1)).optional(),
});
export type FailureNotice = z.infer<typeof FailureNoticeSchema>;

/** 平台能力矩阵（声明式能力描述，内核只消费能力字段，严禁分支判断具体平台名）。 */
export const MediaInboundCapabilitySchema = z.enum([
  "image",
  "audio",
  "video",
  "location",
  "thread_log",
]);
export type MediaInboundCapability = z.infer<typeof MediaInboundCapabilitySchema>;

export const ChannelCapabilitiesSchema = z.object({
  streamingEdit: z.enum(["native", "throttled_edit", "none"]),
  markdown: z.enum(["full", "subset", "plain_text"]),
  thinkingChannel: z.enum(["collapsible", "status_hint", "drop"]),
  interactionUI: z.enum(["modal_overlay", "inline_buttons", "numbered_text"]),
  maxMessageChars: z.number().int().positive(),
  mediaInbound: z.array(MediaInboundCapabilitySchema),
});
export type ChannelCapabilities = z.infer<typeof ChannelCapabilitiesSchema>;

/** 热态增量帧（不落盘）：思维链与正文严格分轨。 */
export const ThoughtDeltaFrameSchema = z.object({
  kind: z.literal("thought_delta"),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  chunkIndex: z.number().int().nonnegative(),
  delta: z.string(),
  createdAt: z.number().int().nonnegative().optional(),
});
export type ThoughtDeltaFrame = z.infer<typeof ThoughtDeltaFrameSchema>;

export const SpeechDeltaFrameSchema = z.object({
  kind: z.literal("speech_delta"),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  chunkIndex: z.number().int().nonnegative(),
  delta: z.string(),
  utteranceId: z.string().min(1).optional(),
  createdAt: z.number().int().nonnegative().optional(),
});
export type SpeechDeltaFrame = z.infer<typeof SpeechDeltaFrameSchema>;

export const HotEgressFrameSchema = z.discriminatedUnion("kind", [
  ThoughtDeltaFrameSchema,
  SpeechDeltaFrameSchema,
]);
export type HotEgressFrame = z.infer<typeof HotEgressFrameSchema>;

/** 强交互契约与状态枚举。 */
export const InteractionKindSchema = z.enum(["confirm", "select", "form"]);
export type InteractionKind = z.infer<typeof InteractionKindSchema>;

export const PendingInteractionStatusSchema = z.enum([
  "pending",
  "resolved",
  "expired",
  "cancelled",
]);
export type PendingInteractionStatus = z.infer<typeof PendingInteractionStatusSchema>;

export const InteractionOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
});
export type InteractionOption = z.infer<typeof InteractionOptionSchema>;

export const InteractionRequestedPayloadSchema = z.object({
  interactionId: z.string().min(1),
  kind: InteractionKindSchema,
  title: z.string().min(1),
  prompt: z.string().min(1),
  options: z.array(InteractionOptionSchema).optional(),
  schema: z.record(z.string(), z.unknown()).optional(),
  expiresAt: z.number().int().nonnegative(),
});
export type InteractionRequestedPayload = z.infer<typeof InteractionRequestedPayloadSchema>;

export const InteractionResolvedPayloadSchema = z.object({
  interactionId: z.string().min(1),
  status: z.enum(["resolved", "expired", "cancelled"]),
  response: z.unknown().optional(),
  resolvedAt: z.number().int().nonnegative(),
});
export type InteractionResolvedPayload = z.infer<typeof InteractionResolvedPayloadSchema>;

export const SpeechCommitPayloadSchema = z.object({
  text: z.string(),
  segments: z.array(z.string()).optional(),
  utteranceId: z.string().min(1).optional(),
  wasInterrupted: z.boolean().optional(),
  artifactUrls: z.array(z.string()).optional(),
  speechKind: z.enum(["ack", "utter"]).optional(),
});
export type SpeechCommitPayload = z.infer<typeof SpeechCommitPayloadSchema>;

export const TurnClosedPayloadSchema = z.object({
  reason: z.string().min(1),
  mindVersion: z.number().int().nonnegative().optional(),
});
export type TurnClosedPayload = z.infer<typeof TurnClosedPayloadSchema>;

export const SteadyEgressKindSchema = z.enum([
  "speech_commit",
  "interaction_requested",
  "interaction_resolved",
  "failure_notice",
  "turn_closed",
]);
export type SteadyEgressKind = z.infer<typeof SteadyEgressKindSchema>;

const SteadyEgressBase = {
  seq: z.number().int().positive(),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  expiresAt: z.number().int().nonnegative().nullable().optional(),
  createdAt: z.number().int().nonnegative(),
};

/** 稳态里程碑事件（落盘且带单调 seq）。 */
export const SteadyEgressEventSchema = z.discriminatedUnion("kind", [
  z.object({
    ...SteadyEgressBase,
    kind: z.literal("speech_commit"),
    payload: SpeechCommitPayloadSchema,
  }),
  z.object({
    ...SteadyEgressBase,
    kind: z.literal("interaction_requested"),
    payload: InteractionRequestedPayloadSchema,
  }),
  z.object({
    ...SteadyEgressBase,
    kind: z.literal("interaction_resolved"),
    payload: InteractionResolvedPayloadSchema,
  }),
  z.object({
    ...SteadyEgressBase,
    kind: z.literal("failure_notice"),
    payload: FailureNoticeSchema,
  }),
  z.object({
    ...SteadyEgressBase,
    kind: z.literal("turn_closed"),
    payload: TurnClosedPayloadSchema,
  }),
]);
export type SteadyEgressEvent = z.infer<typeof SteadyEgressEventSchema>;

/** 持久化的挂起强交互记录。 */
export const PendingInteractionRecordSchema = z.object({
  interactionId: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  status: PendingInteractionStatusSchema,
  payload: InteractionRequestedPayloadSchema,
  resolution: z.unknown().optional(),
  expiresAt: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type PendingInteractionRecord = z.infer<typeof PendingInteractionRecordSchema>;

export const ConsumerCursorRecordSchema = z.object({
  consumerId: z.string().min(1),
  lastAckedSeq: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type ConsumerCursorRecord = z.infer<typeof ConsumerCursorRecordSchema>;

/** 风控隔离节点的标准安全墓碑文案，供 ContextCompiler 统一替换毒丸原文。 */
export const SAFETY_QUARANTINE_TOMBSTONE =
  "[System note: previous item withheld due to upstream safety policy]";
