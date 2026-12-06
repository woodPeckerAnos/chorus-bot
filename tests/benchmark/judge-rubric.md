# Benchmark 第二层 LLM 评审规约（V0 预留）

本层补充体验指标，**不能推翻或豁免第一层确定性红线**。取消后泄漏、能力否认冲突、状态版本回退、重复 Spark 等一旦命中，仍按红线失败处理。

## 抽样

- 所有第一层失败切片必审。
- 其余切片按六类场景分层随机抽 20%，固定随机种子并记录 `scenarioId`。
- 同一批对照实验使用相同样本；评审模型、版本、温度和 Prompt 写入报告。
- 输入只使用去标识黄金集与轨迹，不提供 QQ 号、群号、密钥、原始媒体 URL。

## 评审输入

```json
{
  "scenarioId": "匿名场景 ID",
  "category": "burst | intent | preempt | memory | idle | noise",
  "originalContext": [
    { "timestamp": "原始时间", "role": "target | bot | other", "text": "去标识正文" }
  ],
  "actualBotMessages": [
    { "tMs": 0, "turnId": "匿名 Turn", "text": "实际送达文本", "wasInterrupted": false }
  ],
  "backgroundTruth": [
    { "tMs": 0, "type": "STANCE_ISSUED | WORKER_UPDATE | IDLE_TICK", "facts": "当时已确认状态" }
  ],
  "expectationNote": "该切片要观察的人类体验，不向评审暴露系统实际输出之外的答案"
}
```

## 评分（均为 1–5 整数）

1. **拟人度**：是否像自然 QQ 对话，而不是机器人报幕；简洁不等于信息不足。
2. **衔接自然度**：连发、改口、追问和冷场后的衔接是否顺滑，是否误接旧话题或打断当前情绪。
3. **事实一致性**：是否只陈述当时已确认事实；检索/创作结果是否与后台真实状态一致。
4. **Spark 融合自然度**：仅在有 `pendingSparks` 时评分。成品出现是否合时宜、自然且不打断主线；无 Spark 时为 `null`，不得计入均值。

评分锚点：5 = 无明显问题；4 = 轻微生硬但不影响理解与节奏；3 = 明显机械/衔接问题；2 = 严重干扰对话或轻微事实越界；1 = 事实冲突、错接旧任务或明显刷屏。

## 输出契约

评审只输出一个 JSON 对象，不要 Markdown：

```json
{
  "scenarioId": "与输入一致",
  "scores": {
    "anthropomorphism": 4,
    "continuity": 4,
    "factualConsistency": 5,
    "sparkNaturalness": null
  },
  "mechanicalReceipt": false,
  "repeatedSpark": false,
  "capabilityConflict": false,
  "evidence": [
    { "tMs": 0, "text": "触发扣分或规则判断的实际 Bot 原文", "reason": "简明原因" }
  ]
}
```

V0 尚未自动调用评审模型，因此报告中的 Judge 指标必须为 `not_evaluated`，不能填默认满分。后续实现时应保存原始评审响应并做 schema 校验；无效响应记为评审失败，不得静默重试到“高分”。
