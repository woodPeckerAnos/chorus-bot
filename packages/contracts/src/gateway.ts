/** 向具体渠道输出的一段增量文本。 */
export interface OutboundSpeechChunk {
  utteranceId: string;
  turnId: string;
  deltaText: string;
  isFinal: boolean;
  /** 可选临时关联键：漏收 utterance.begin 时，后续正文仍可幂等接管对应 step 占位气泡。 */
  stepId?: string;
}

/** 热态思维链增量（不落盘、不经过 OutputGuard）。 */
export interface OutboundThoughtChunk {
  utteranceId: string;
  turnId: string;
  deltaText: string;
  chunkIndex: number;
  /** 可选临时关联键（如 stepId）：当思考流早于 utterance.begin 启动时用于精确绑定到目标气泡。 */
  stepId?: string;
  /** 同一 step 内模型重试的 attempt ID；变化时以新 attempt 替换旧思考。 */
  attemptId?: string;
}

/** 开启单条发声气泡时的可选上下文元数据。 */
export interface UtteranceBeginOptions {
  /** 可选临时关联键（如 stepId）：用于将前置暂存思考流原子交接至本次 utteranceId。 */
  readonly stepId?: string;
}

/** 以渠道实际交付为准的结果，而非模型原本打算说的完整文本。 */
export interface SpeechDeliveryResult {
  utteranceId: string;
  turnId: string;
  actualSpokenText: string;
  wasInterrupted: boolean;
  /** 可选临时关联键：finish/abort 与 begin 一样支持 step 占位气泡的幂等交接。 */
  stepId?: string;
}

/**
 * 渠道适配边界。
 *
 * 上层只通过该接口控制 utterance 生命周期，不依赖某个渠道的流式协议；
 * abort/finish 返回的实际表达结果应再写入事件与 MindState 投影。
 */
export interface ChannelGateway {
  channelId: string;
  modality: "text" | "voice";
  idlePushThresholdMs: number;
  beginUtterance(
    utteranceId: string,
    turnId: string,
    options?: UtteranceBeginOptions,
  ): Promise<void>;
  pushChunk(chunk: OutboundSpeechChunk): Promise<void>;
  /** 可选热态思维链分轨通道；未实现时静默丢弃。 */
  pushThoughtChunk?(chunk: OutboundThoughtChunk): Promise<void>;
  abortUtterance(utteranceId: string, reason: string): Promise<SpeechDeliveryResult>;
  finishUtterance(utteranceId: string): Promise<SpeechDeliveryResult>;
}
