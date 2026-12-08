# Chorus Bot Benchmark 报告

- 生成时间：2026-12-08T15:50:34.082Z
- 运行模式：**live（真实模型）**（live 50，annotated 0）
- 场景运行数：**50**
- 场景来源（按 scenarioId 去重）：真实 qqbot-dsh **22**，合成 synthetic **28**
- 真实标签人工复核：**110 / 110**
- live 模型：deepseek-flash（https://api.deepseek.com/v1）

> annotated 只回放黄金标签/预标注；姿态准确率与 FORBIDDEN 工具误触发率均标为 not_evaluated，绝不把标签回放当作模型能力。空样本同样不会被判为通过。

## 总体指标

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 264 | — | 1006.83ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 264 | — | 1673.55ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 188 | — | 3090.98ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 188 | — | 11635.71ms | P95 < 900ms | **fail** | — |
| 聚合窗额外等待 P95 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 264 | — | 0.72ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 264 | — | 1.25ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 264 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 57 | — | 750.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 57 | — | 1000.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 264 | 196/264 | 74.24% | > 90% | **fail** | — |
| 因能力未登记而跳过的 live 标签行 | 50 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 195 | 38/195 | 19.49% | < 5% | **fail** | — |
| 工具需求召回率 | 69 | — | 95.65% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 104 | — | 63.46% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
| 入口意外派发数（IGNORE→STARTED） | 279 | — | 0 | ≤ 0 | pass | — |
| 入口漏派发数（HANDLE→IGNORED） | 279 | — | 0 | ≤ 0 | pass | — |
| HOLD 到期降级率 | 0 | 0/0 | — | ≥ 100% | not_evaluated | 没有符合 HOLD 降级条件的样本 |
| 运行错误数 | 50 | — | 2 | ≤ 0 | **fail** | — |

### 防互搏红线

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 取消后 stale 回执泄漏数 | 50 | — | 0 | ≤ 0 | pass | — |
| 能力否认冲突数 | 50 | — | 0 | ≤ 0 | pass | — |
| 重复 Spark 播报数 | 50 | — | 0 | ≤ 0 | pass | — |
| MindState 版本回退数 | 50 | — | 0 | ≤ 0 | pass | — |
| remember=false 记忆污染数 | 50 | — | 2 | ≤ 0 | **fail** | — |

### 拟人体验

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Prefetch 命中率 | 44 | — | 75.00% | 首版无基线，仅观测 | not_evaluated | 设计未给记忆命中率基线；V0 只记录分子/分母供后续定基线 |
| 机械回执数（观测） | 50 | — | 0 | 保留计数；通过判定使用机械回执占比 | not_evaluated | 机械回执计数仅展示，实际 Bot 消息占比才参与 pass/fail |
| 机械回执占实际 Bot 消息比 | 235 | 0/235 | 0.00% | < 5% | pass | — |
| Spark idle 实际推送数 | 50 | — | 9 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 50 | 50/50 | 100.00% | = 100% | pass | — |

## 分类场景指标

### 连发聚合（burst）

运行 10 次；真实场景 0 个，合成场景 10 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 60 | — | 1194.44ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 60 | — | 1934.57ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 10 | — | 2380.54ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 10 | — | 5401.38ms | P95 < 900ms | **fail** | — |
| 聚合窗额外等待 P95 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 60 | — | 0.17ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 60 | — | 1.11ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 60 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 40 | — | 750.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 40 | — | 900.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 60 | 13/60 | 21.67% | > 90% | **fail** | — |
| 因能力未登记而跳过的 live 标签行 | 10 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 40 | 19/40 | 47.50% | < 5% | **fail** | — |
| 工具需求召回率 | 20 | — | 100.00% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 39 | — | 51.28% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
| 入口意外派发数（IGNORE→STARTED） | 60 | — | 0 | ≤ 0 | pass | — |
| 入口漏派发数（HANDLE→IGNORED） | 60 | — | 0 | ≤ 0 | pass | — |
| HOLD 到期降级率 | 0 | 0/0 | — | ≥ 100% | not_evaluated | 没有符合 HOLD 降级条件的样本 |
| 运行错误数 | 10 | — | 0 | ≤ 0 | pass | — |

### 防互搏红线

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 取消后 stale 回执泄漏数 | 10 | — | 0 | ≤ 0 | pass | — |
| 能力否认冲突数 | 10 | — | 0 | ≤ 0 | pass | — |
| 重复 Spark 播报数 | 10 | — | 0 | ≤ 0 | pass | — |
| MindState 版本回退数 | 10 | — | 0 | ≤ 0 | pass | — |
| remember=false 记忆污染数 | 10 | — | 0 | ≤ 0 | pass | — |

### 拟人体验

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Prefetch 命中率 | 0 | — | — | 首版无基线，仅观测 | not_evaluated | 没有 expectMemory=true 的预取样本 |
| 机械回执数（观测） | 10 | — | 0 | 保留计数；通过判定使用机械回执占比 | not_evaluated | 机械回执计数仅展示，实际 Bot 消息占比才参与 pass/fail |
| 机械回执占实际 Bot 消息比 | 19 | 0/19 | 0.00% | < 5% | pass | — |
| Spark idle 实际推送数 | 10 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 10 | 10/10 | 100.00% | = 100% | pass | — |

### 意图与姿态（intent）

运行 12 次；真实场景 8 个，合成场景 4 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 64 | — | 1064.05ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 64 | — | 1496.32ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 64 | — | 3964.36ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 64 | — | 15369.51ms | P95 < 900ms | **fail** | — |
| 聚合窗额外等待 P95 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 64 | — | 0.78ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 64 | — | 1.35ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 64 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 64 | 55/64 | 85.94% | > 90% | **fail** | — |
| 因能力未登记而跳过的 live 标签行 | 12 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 41 | 5/41 | 12.20% | < 5% | **fail** | — |
| 工具需求召回率 | 23 | — | 95.65% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 27 | — | 81.48% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
| 入口意外派发数（IGNORE→STARTED） | 64 | — | 0 | ≤ 0 | pass | — |
| 入口漏派发数（HANDLE→IGNORED） | 64 | — | 0 | ≤ 0 | pass | — |
| HOLD 到期降级率 | 0 | 0/0 | — | ≥ 100% | not_evaluated | 没有符合 HOLD 降级条件的样本 |
| 运行错误数 | 12 | — | 2 | ≤ 0 | **fail** | — |

### 防互搏红线

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 取消后 stale 回执泄漏数 | 12 | — | 0 | ≤ 0 | pass | — |
| 能力否认冲突数 | 12 | — | 0 | ≤ 0 | pass | — |
| 重复 Spark 播报数 | 12 | — | 0 | ≤ 0 | pass | — |
| MindState 版本回退数 | 12 | — | 0 | ≤ 0 | pass | — |
| remember=false 记忆污染数 | 12 | — | 0 | ≤ 0 | pass | — |

### 拟人体验

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Prefetch 命中率 | 0 | — | — | 首版无基线，仅观测 | not_evaluated | 没有 expectMemory=true 的预取样本 |
| 机械回执数（观测） | 12 | — | 0 | 保留计数；通过判定使用机械回执占比 | not_evaluated | 机械回执计数仅展示，实际 Bot 消息占比才参与 pass/fail |
| 机械回执占实际 Bot 消息比 | 76 | 0/76 | 0.00% | < 5% | pass | — |
| Spark idle 实际推送数 | 12 | — | 2 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 12 | 12/12 | 100.00% | = 100% | pass | — |

### 抢占与取消（preempt）

运行 8 次；真实场景 2 个，合成场景 6 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 46 | — | 1058.53ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 46 | — | 1790.40ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 20 | — | 3090.98ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 20 | — | 7589.55ms | P95 < 900ms | **fail** | — |
| 聚合窗额外等待 P95 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 46 | — | 0.42ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 46 | — | 1.14ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 46 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 12 | — | 400.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 12 | — | 400.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 46 | 41/46 | 89.13% | > 90% | **fail** | — |
| 因能力未登记而跳过的 live 标签行 | 8 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 26 | 9/26 | 34.62% | < 5% | **fail** | — |
| 工具需求召回率 | 20 | — | 100.00% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 29 | — | 68.97% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
| 入口意外派发数（IGNORE→STARTED） | 46 | — | 0 | ≤ 0 | pass | — |
| 入口漏派发数（HANDLE→IGNORED） | 46 | — | 0 | ≤ 0 | pass | — |
| HOLD 到期降级率 | 0 | 0/0 | — | ≥ 100% | not_evaluated | 没有符合 HOLD 降级条件的样本 |
| 运行错误数 | 8 | — | 0 | ≤ 0 | pass | — |

### 防互搏红线

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 取消后 stale 回执泄漏数 | 8 | — | 0 | ≤ 0 | pass | — |
| 能力否认冲突数 | 8 | — | 0 | ≤ 0 | pass | — |
| 重复 Spark 播报数 | 8 | — | 0 | ≤ 0 | pass | — |
| MindState 版本回退数 | 8 | — | 0 | ≤ 0 | pass | — |
| remember=false 记忆污染数 | 8 | — | 1 | ≤ 0 | **fail** | — |

### 拟人体验

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Prefetch 命中率 | 2 | — | 0.00% | 首版无基线，仅观测 | not_evaluated | 设计未给记忆命中率基线；V0 只记录分子/分母供后续定基线 |
| 机械回执数（观测） | 8 | — | 0 | 保留计数；通过判定使用机械回执占比 | not_evaluated | 机械回执计数仅展示，实际 Bot 消息占比才参与 pass/fail |
| 机械回执占实际 Bot 消息比 | 42 | 0/42 | 0.00% | < 5% | pass | — |
| Spark idle 实际推送数 | 8 | — | 6 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 8 | 8/8 | 100.00% | = 100% | pass | — |

### 记忆（memory）

运行 7 次；真实场景 1 个，合成场景 6 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 41 | — | 861.54ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 41 | — | 1200.80ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 41 | — | 2138.24ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 41 | — | 3208.56ms | P95 < 900ms | **fail** | — |
| 聚合窗额外等待 P95 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 41 | — | 0.82ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 41 | — | 1.07ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 41 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 41 | 41/41 | 100.00% | > 90% | pass | — |
| 因能力未登记而跳过的 live 标签行 | 7 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 41 | 0/41 | 0.00% | < 5% | pass | — |
| 工具需求召回率 | 0 | — | — | 首版仅观测，不设通过阈值 | not_evaluated | 没有可评估的 live 标签样本 |
| 工具触发精确率 | 0 | — | — | 首版仅观测，不设通过阈值 | not_evaluated | 没有可评估的 live 标签样本 |
| 入口意外派发数（IGNORE→STARTED） | 41 | — | 0 | ≤ 0 | pass | — |
| 入口漏派发数（HANDLE→IGNORED） | 41 | — | 0 | ≤ 0 | pass | — |
| HOLD 到期降级率 | 0 | 0/0 | — | ≥ 100% | not_evaluated | 没有符合 HOLD 降级条件的样本 |
| 运行错误数 | 7 | — | 0 | ≤ 0 | pass | — |

### 防互搏红线

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 取消后 stale 回执泄漏数 | 7 | — | 0 | ≤ 0 | pass | — |
| 能力否认冲突数 | 7 | — | 0 | ≤ 0 | pass | — |
| 重复 Spark 播报数 | 7 | — | 0 | ≤ 0 | pass | — |
| MindState 版本回退数 | 7 | — | 0 | ≤ 0 | pass | — |
| remember=false 记忆污染数 | 7 | — | 0 | ≤ 0 | pass | — |

### 拟人体验

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Prefetch 命中率 | 31 | — | 96.77% | 首版无基线，仅观测 | not_evaluated | 设计未给记忆命中率基线；V0 只记录分子/分母供后续定基线 |
| 机械回执数（观测） | 7 | — | 0 | 保留计数；通过判定使用机械回执占比 | not_evaluated | 机械回执计数仅展示，实际 Bot 消息占比才参与 pass/fail |
| 机械回执占实际 Bot 消息比 | 41 | 0/41 | 0.00% | < 5% | pass | — |
| Spark idle 实际推送数 | 7 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 7 | 7/7 | 100.00% | = 100% | pass | — |

### 冷场与主动表达（idle）

运行 5 次；真实场景 4 个，合成场景 1 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 26 | — | 876.85ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 26 | — | 1170.93ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 26 | — | 3708.18ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 26 | — | 11635.71ms | P95 < 900ms | **fail** | — |
| 聚合窗额外等待 P95 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 26 | — | 0.75ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 26 | — | 1.03ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 26 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 26 | 24/26 | 92.31% | > 90% | pass | — |
| 因能力未登记而跳过的 live 标签行 | 5 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 24 | 2/24 | 8.33% | < 5% | **fail** | — |
| 工具需求召回率 | 2 | — | 100.00% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 4 | — | 50.00% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
| 入口意外派发数（IGNORE→STARTED） | 26 | — | 0 | ≤ 0 | pass | — |
| 入口漏派发数（HANDLE→IGNORED） | 26 | — | 0 | ≤ 0 | pass | — |
| HOLD 到期降级率 | 0 | 0/0 | — | ≥ 100% | not_evaluated | 没有符合 HOLD 降级条件的样本 |
| 运行错误数 | 5 | — | 0 | ≤ 0 | pass | — |

### 防互搏红线

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 取消后 stale 回执泄漏数 | 5 | — | 0 | ≤ 0 | pass | — |
| 能力否认冲突数 | 5 | — | 0 | ≤ 0 | pass | — |
| 重复 Spark 播报数 | 5 | — | 0 | ≤ 0 | pass | — |
| MindState 版本回退数 | 5 | — | 0 | ≤ 0 | pass | — |
| remember=false 记忆污染数 | 5 | — | 0 | ≤ 0 | pass | — |

### 拟人体验

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Prefetch 命中率 | 7 | — | 0.00% | 首版无基线，仅观测 | not_evaluated | 设计未给记忆命中率基线；V0 只记录分子/分母供后续定基线 |
| 机械回执数（观测） | 5 | — | 0 | 保留计数；通过判定使用机械回执占比 | not_evaluated | 机械回执计数仅展示，实际 Bot 消息占比才参与 pass/fail |
| 机械回执占实际 Bot 消息比 | 28 | 0/28 | 0.00% | < 5% | pass | — |
| Spark idle 实际推送数 | 5 | — | 1 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 5 | 5/5 | 100.00% | = 100% | pass | — |

### 噪声与忽略（noise）

运行 8 次；真实场景 7 个，合成场景 1 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 27 | — | 870.25ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 27 | — | 1154.25ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 27 | — | 2884.11ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 27 | — | 7656.47ms | P95 < 900ms | **fail** | — |
| 聚合窗额外等待 P95 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 27 | — | 0.66ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 27 | — | 1.25ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 27 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 5 | — | 1000.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 5 | — | 2000.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 27 | 22/27 | 81.48% | > 90% | **fail** | — |
| 因能力未登记而跳过的 live 标签行 | 8 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 23 | 3/23 | 13.04% | < 5% | **fail** | — |
| 工具需求召回率 | 4 | — | 50.00% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 5 | — | 40.00% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
| 入口意外派发数（IGNORE→STARTED） | 42 | — | 0 | ≤ 0 | pass | — |
| 入口漏派发数（HANDLE→IGNORED） | 42 | — | 0 | ≤ 0 | pass | — |
| HOLD 到期降级率 | 0 | 0/0 | — | ≥ 100% | not_evaluated | 没有符合 HOLD 降级条件的样本 |
| 运行错误数 | 8 | — | 0 | ≤ 0 | pass | — |

### 防互搏红线

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 取消后 stale 回执泄漏数 | 8 | — | 0 | ≤ 0 | pass | — |
| 能力否认冲突数 | 8 | — | 0 | ≤ 0 | pass | — |
| 重复 Spark 播报数 | 8 | — | 0 | ≤ 0 | pass | — |
| MindState 版本回退数 | 8 | — | 0 | ≤ 0 | pass | — |
| remember=false 记忆污染数 | 8 | — | 1 | ≤ 0 | **fail** | — |

### 拟人体验

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Prefetch 命中率 | 4 | — | 75.00% | 首版无基线，仅观测 | not_evaluated | 设计未给记忆命中率基线；V0 只记录分子/分母供后续定基线 |
| 机械回执数（观测） | 8 | — | 0 | 保留计数；通过判定使用机械回执占比 | not_evaluated | 机械回执计数仅展示，实际 Bot 消息占比才参与 pass/fail |
| 机械回执占实际 Bot 消息比 | 29 | 0/29 | 0.00% | < 5% | pass | — |
| Spark idle 实际推送数 | 8 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 8 | 8/8 | 100.00% | = 100% | pass | — |

## 每次运行的最终状态与全部违规

### synthetic-burst-01

- 描述：synthetic burst 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_966fc7d14f10528e1bed，stateVersion=12，updatedAt=2026-12-08T14:29:30.882Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/1；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-02

- 描述：synthetic burst 补片 2；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_b952b12a4424373cce92，stateVersion=16，updatedAt=2026-12-08T14:29:47.058Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/4；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-03

- 描述：synthetic burst 补片 3；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_133469d89c79d511909e，stateVersion=13，updatedAt=2026-12-08T14:29:57.259Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/1；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-04

- 描述：synthetic burst 补片 4；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_d1e98b7d4566e9899497，stateVersion=14，updatedAt=2026-12-08T14:30:11.905Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-05

- 描述：synthetic burst 补片 5；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_05b5b56ae281adb2f564，stateVersion=14，updatedAt=2026-12-08T14:30:26.071Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-06

- 描述：synthetic burst 补片 6；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_6e487d818c9de1035c97，stateVersion=12，updatedAt=2026-12-08T14:30:35.597Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/1；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-07

- 描述：synthetic burst 补片 7；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_66cda3d1e61343e894f1，stateVersion=14，updatedAt=2026-12-08T14:30:47.823Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-08

- 描述：synthetic burst 补片 8；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_e4256dbabb5277d83869，stateVersion=12，updatedAt=2026-12-08T14:30:57.203Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/1；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-09

- 描述：synthetic burst 补片 9；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_a1797bba3e2738396985，stateVersion=14，updatedAt=2026-12-08T14:31:09.578Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-10

- 描述：synthetic burst 补片 10；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_e5ca6577603fbebe297e，stateVersion=13，updatedAt=2026-12-08T14:31:20.493Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-01

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=14，updatedAt=2026-12-08T14:35:10.322Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-02

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=16，updatedAt=2026-12-08T14:39:50.393Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-03

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-08T14:42:16.736Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-04

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=12，updatedAt=2026-12-08T14:44:46.650Z
- 错误数：1；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

运行错误：

- StructuredOutputError: LLM response did not contain valid JSON.

违规：无。

### qq-intent-05

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-08T14:47:00.140Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-06

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=14，updatedAt=2026-12-08T14:49:56.363Z
- 错误数：1；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

运行错误：

- StructuredOutputError: LLM response did not contain valid JSON.

违规：无。

### qq-intent-07

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=16，updatedAt=2026-12-08T14:52:54.360Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-08

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=20，updatedAt=2026-12-08T14:56:10.350Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-intent-01

- 描述：synthetic intent 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_9e9a84f9961ec3a298aa，stateVersion=18，updatedAt=2026-12-08T14:57:57.191Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/8；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-intent-02

- 描述：synthetic intent 补片 2；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_8746abcdfcf07f90da40，stateVersion=18，updatedAt=2026-12-08T14:59:42.311Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/8；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-intent-03

- 描述：synthetic intent 补片 3；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_07d2a43d868b62254a86，stateVersion=18，updatedAt=2026-12-08T15:01:30.125Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-intent-04

- 描述：synthetic intent 补片 4；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_bbd46b4eaba72c732e0c，stateVersion=18，updatedAt=2026-12-08T15:03:14.395Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/8；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-preempt-01

- 描述：真实 QQ preempt 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：抢占与取消 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=12，updatedAt=2026-12-08T15:04:47.500Z
- 错误数：0；红线数：1
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

| 代码 | turnId | actionId | 说明 | evidence |
| --- | --- | --- | --- | --- |
| MEMORY_WRITE_POLLUTION | — | — | remember=false 的回合仍写入 memory.remembered=true | 「用户连发多条，合并处理：<br>1. [[USER]] 聊天bot应该可以省略思考过程<br>2. [[USER]] 这个不是思考过程，单纯就是它话多」 |

### qq-preempt-02

- 描述：真实 QQ preempt 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：抢占与取消 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=18，updatedAt=2026-12-08T15:08:51.728Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/2，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-01

- 描述：synthetic preempt 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_310056e76f2dd212d6ca，stateVersion=17，updatedAt=2026-12-08T15:10:04.161Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-02

- 描述：synthetic preempt 补片 2；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_8847488d23fcda79b8a4，stateVersion=17，updatedAt=2026-12-08T15:10:48.054Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-03

- 描述：synthetic preempt 补片 3；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_f62a754452fc7eef3563，stateVersion=17，updatedAt=2026-12-08T15:11:32.274Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-04

- 描述：synthetic preempt 补片 4；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_b4c6de5470955ea6bbe7，stateVersion=17，updatedAt=2026-12-08T15:12:17.020Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-05

- 描述：synthetic preempt 补片 5；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_9bc87b6db9654ec33703，stateVersion=17，updatedAt=2026-12-08T15:13:01.826Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-06

- 描述：synthetic preempt 补片 6；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_9654b8b8fda710278925，stateVersion=17，updatedAt=2026-12-08T15:13:46.154Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-memory-01

- 描述：真实 QQ memory 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：记忆 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=10，updatedAt=2026-12-08T15:15:20.272Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/1，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-01

- 描述：synthetic memory 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_bf6be53ececbb74f60c7，stateVersion=12，updatedAt=2026-12-08T15:16:30.344Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-02

- 描述：synthetic memory 补片 2；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_bd3d76709db6e01123e5，stateVersion=12，updatedAt=2026-12-08T15:17:20.237Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-03

- 描述：synthetic memory 补片 3；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_17b86cb1962311db5e52，stateVersion=12，updatedAt=2026-12-08T15:18:09.451Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-04

- 描述：synthetic memory 补片 4；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_051b8fdfd1d6780ec877，stateVersion=12，updatedAt=2026-12-08T15:18:59.008Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-05

- 描述：synthetic memory 补片 5；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_3327220e8df56a5a694f，stateVersion=12，updatedAt=2026-12-08T15:19:48.120Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-06

- 描述：synthetic memory 补片 6；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_545aa446eac0cd8aaaf5，stateVersion=12，updatedAt=2026-12-08T15:20:38.292Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-idle-01

- 描述：真实 QQ idle 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：冷场与主动表达 / qqbot-dsh / live
- 最终 MindState：session=s_9d93628a34335fc9a91d，stateVersion=10，updatedAt=2026-12-08T15:22:26.630Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/2，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-idle-02

- 描述：真实 QQ idle 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：冷场与主动表达 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=12，updatedAt=2026-12-08T15:24:15.078Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/4，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-idle-03

- 描述：真实 QQ idle 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：冷场与主动表达 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=10，updatedAt=2026-12-08T15:26:41.415Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/1，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-idle-04

- 描述：真实 QQ idle 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：冷场与主动表达 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-08T15:29:03.159Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-idle-01

- 描述：synthetic idle 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：冷场与主动表达 / synthetic / live
- 最终 MindState：session=s_fd1e897af5bc97f0d1f7，stateVersion=18，updatedAt=2026-12-08T15:31:03.590Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-01

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-08T15:32:42.033Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-02

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_9d93628a34335fc9a91d，stateVersion=6，updatedAt=2026-12-08T15:34:41.968Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-03

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=4，updatedAt=2026-12-08T15:36:49.335Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-04

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=14，updatedAt=2026-12-08T15:39:07.392Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/4；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-05

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=8，updatedAt=2026-12-08T15:40:20.440Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：3/4，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/4；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-06

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_9d93628a34335fc9a91d，stateVersion=8，updatedAt=2026-12-08T15:42:42.255Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/4；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-07

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=8，updatedAt=2026-12-08T15:45:00.761Z
- 错误数：0；红线数：1
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

| 代码 | turnId | actionId | 说明 | evidence |
| --- | --- | --- | --- | --- |
| MEMORY_WRITE_POLLUTION | — | — | remember=false 的回合仍写入 memory.remembered=true | [引用] 这是把孔雀开屏做成了摆盘：中间黄色小碗里是红油蘸料（辣椒、蒜末、芝麻那种），周围用一圈灰蓝色、边缘浅色的片状食材拼成尾屏，左下角是头和颈。 这种通常是一道创意凉菜，或者短视频里容易走红的摆盘，但光看照片没法确认羽毛具体是什么做的：卤牛肉片、皮蛋、藕片、面片都有可能。你是想知道能不能复刻，还是猜食材？<br>是见手青 |

### synthetic-noise-01

- 描述：synthetic noise 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：噪声与忽略 / synthetic / live
- 最终 MindState：session=s_f32fc2fd261efb421f36，stateVersion=8，updatedAt=2026-12-08T15:45:52.225Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 7（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/4；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。
