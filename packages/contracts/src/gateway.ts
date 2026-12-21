/** 向具体渠道输出的一段增量文本。 */
export interface OutboundSpeechChunk {
  utteranceId: string;
  turnId: string;
  deltaText: string;
  isFinal: boolean;
}

/** 热态思维链增量（不落盘、不经过 OutputGuard）。 */
export interface OutboundThoughtChunk {
  utteranceId: string;
  turnId: string;
  deltaText: string;
  chunkIndex: number;
}

/** 以渠道实际交付为准的结果，而非模型原本打算说的完整文本。 */
export interface SpeechDeliveryResult {
  utteranceId: string;
  turnId: string;
  actualSpokenText: string;
  wasInterrupted: boolean;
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
  beginUtterance(utteranceId: string, turnId: string): Promise<void>;
  pushChunk(chunk: OutboundSpeechChunk): Promise<void>;
  /** 可选热态思维链分轨通道；未实现时静默丢弃。 */
  pushThoughtChunk?(chunk: OutboundThoughtChunk): Promise<void>;
  abortUtterance(utteranceId: string, reason: string): Promise<SpeechDeliveryResult>;
  finishUtterance(utteranceId: string): Promise<SpeechDeliveryResult>;
}
