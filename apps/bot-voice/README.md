# bot-voice（阶段三预留）

语音端只实现 `@chorus-bot/contracts` 的 `ChannelGateway`，并复用 `@chorus-bot/speech`：

1. ASR 终稿调用 `SilentKernel.handleUserInput({ modality: "voice" })`。
2. `pushChunk` 按标点切句送入流式 TTS，并精确累计真正播出的文本。
3. VAD/Barge-in 调用 `SpeechGate.onUserBargeIn()`；`abortUtterance` 返回截断文本。
4. `idlePushThresholdMs` 建议为 3000，冷场时由 `SpeechGate.onIdleTick()` 分享 Spark。

推荐接入 LiveKit 或 Pipecat。当前里程碑刻意不包含厂商绑定，避免语音 SDK 反向污染核心包。
