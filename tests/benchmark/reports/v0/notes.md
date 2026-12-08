# V0 基线观察（人工复核后）

- 运行命令：`pnpm benchmark:replay -- --concurrency 8 --report-dir tests/benchmark/reports/v0`
- 模式：**annotated**（真实内核/路由/表达/记忆/门控 + 标签驱动的 LLM 桩 + 受控 Worker），`coalesceMs=0`
- 规模：50 段（真实 22 / 合成 28）、264 个用户回合、279 次入口决策、298 条实际送达的 Bot 消息
- 标签：本次基线运行时真实场景 **109/110 条已人工复核**；随后 qq-preempt-01 #5 已确认，当前 `reviewed.jsonl` 为 **110/110**
- 结果：**0 运行错误、0 红线违规**；完整数据见 [report.md](report.md) / [report.json](report.json)

## 指标快照

| 指标 | 数值 | 状态 |
| --- | --- | --- |
| Step 0 P50 / P95 | 0.63ms / 1.18ms | pass（仅代表本地管线） |
| 首 chunk TTFT P50 / P95 | 182.0ms / 332.7ms | P95 pass（桩流式 + 门控 lookahead） |
| HOLD 到期降级 | 1 / 1 | pass |
| 过期回执泄漏 / 能力否认 / 重复 Spark / 版本回退 / 记忆污染 | 0 / 0 / 0 / 0 / 0 | pass |
| 入口协议清洗（IGNORE/HANDLE 与标签一致） | 279 / 279 | pass |
| 机械回执占实际 Bot 消息 | 0 / 298 | pass（桩不会生成报幕语） |
| Prefetch 命中率 / >80ms | 37 / 44、0 次 | 仅观测 |
| Spark 冷场推送 | 13 次 | 仅观测 |
| 姿态准确率 / 吐槽误触发率 | — | not_evaluated（需 `--llm live`） |
| Judge 各项 | — | not_evaluated（V0 未接入） |

## 回放轨迹暴露的问题

1. **连发时的错接回复**（`synthetic-burst-01`）：0.52s 的“今天上海的天气”与 1.02s 的“再看看明天”各自进入 HOLD，第二条姿态直接清掉第一条的 HOLD 定时器；1.42s 第一条结果回来时，门控把它当作第二条的完成事件，于是用“今天”的结果回答了“明天”的追问。
2. **后台失败静默**（`synthetic-burst-01`）：第二条动作在 7.02s 失败（受控注入超时），此时最新姿态已是 DIRECT 且没有活跃表达，`SpeechGate` 不会补发，用户收不到任何说明。
3. **首 chunk 取决于第二个句界**：`SpeechGate` 为保证 `isFinal` 只标在最后一片，会把已经检查过的最后一句留作 lookahead，因此第一句要等第二句句界出现才送出。桩按 30ms/字流式时，BRIDGE 的首 chunk 约 330ms。
4. **定时器精度**：`setTimeout` 相对 `performance.now()` 可能提前约 1ms 触发（实测 BRIDGE 比 `STANCE_READY + 1800ms` 早 0.1ms）。裁判对 HOLD 降级加了 2ms 容差，并把迟到超过 500ms 判为缺失。

## 符合预期的路径

- **在途改口**：6 段合成 preempt 中，改口在 0.4s 到达，旧 Worker 与未说完的 utterance 同毫秒级被 abort；17 次 utterance abort 中 14 次带已送达的半句文本并完成截断对账；无迟到回执进入 `MindState`。
- **HOLD 到期**：`synthetic-burst-02` 在 1.8s 降级为 BRIDGE 并实际送达文本，3.5s 完成后补发一次带新事实的 DIRECT。
- **Spark**：13 次冷场推送均发生在静默 ≥15s 的 tick，送达后从 `pendingSparks` 清除，无重复播报。
- **记忆写入**：`remember=false` 的噪音回合没有写入长期记忆。

## 记忆命中率怎么读

- 合成记忆段有明确 `memorySeed`，30/30 命中。
- 真实段为 7/14：真实切片没有预置跨会话长期记忆，只有切片内已经提交过的轮次可被召回。7 个未命中回合包括切片第一条、引用上下文回忆和偏好回忆，不能直接当作侧车故障。
- 因此该指标 V0 只观测、不设通过阈值。要评真实长期记忆，需要把历史记忆按会话预置进独立数据库，或在 live 模式中跑跨切片连续会话。

## 这份基线不能说明什么

- 路由与工具触发精度：annotated 用标签驱动模型输出，必须在 `--llm live` 下评测。现在真实标签已有 109/110 人工复核，可以作为路由对照；剩 1 行未确认。
- 真实连发：数据源里没有 ≤3s 的真实连发，10 段 burst 全是合成；防抖窗对照只能用合成模板。
- 拟人体验：Judge 未接入；桩文本不产生机械回执，也不代表真实 Talker 的表达质量。
- 性能数字：Step 0/TTFT 是本地管线耗时，不含真实模型 API 延迟；并发 8 也会略微抬高时延。
