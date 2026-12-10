# Chorus Bot Benchmark 报告

- 生成时间：2026-12-09T18:47:14.739Z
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
| Step 0 P50 | 219 | — | 642.43ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 219 | — | 1001.57ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 219 | — | 1677.79ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 219 | — | 2661.46ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 219 | — | 3595.67ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 219 | — | 1801.67ms | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 219 | — | 0.91ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 219 | — | 1.42ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 219 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 57 | — | 750.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 57 | — | 1000.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 219 | 165/219 | 75.34% | > 90% | **fail** | — |
| 因能力未登记而跳过的 live 标签行 | 50 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 156 | 19/156 | 12.18% | < 5% | **fail** | — |
| 工具需求召回率 | 63 | — | 82.54% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 71 | — | 73.24% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
| 入口意外派发数（IGNORE→STARTED） | 279 | — | 0 | ≤ 0 | pass | — |
| 入口漏派发数（HANDLE→IGNORED） | 279 | — | 0 | ≤ 0 | pass | — |
| HOLD 到期降级率 | 0 | 0/0 | — | ≥ 100% | not_evaluated | 没有符合 HOLD 降级条件的样本 |
| 运行错误数 | 50 | — | 0 | ≤ 0 | pass | — |

### 防互搏红线

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 取消后 stale 回执泄漏数 | 50 | — | 0 | ≤ 0 | pass | — |
| 能力否认冲突数 | 50 | — | 0 | ≤ 0 | pass | — |
| 重复 Spark 播报数 | 50 | — | 0 | ≤ 0 | pass | — |
| MindState 版本回退数 | 50 | — | 0 | ≤ 0 | pass | — |
| remember=false 记忆污染数 | 50 | — | 4 | ≤ 0 | **fail** | — |

### 拟人体验

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Prefetch 命中率 | 44 | — | 75.00% | 首版无基线，仅观测 | not_evaluated | 设计未给记忆命中率基线；V0 只记录分子/分母供后续定基线 |
| 机械回执数（观测） | 50 | — | 0 | 保留计数；通过判定使用机械回执占比 | not_evaluated | 机械回执计数仅展示，实际 Bot 消息占比才参与 pass/fail |
| 机械回执占实际 Bot 消息比 | 275 | 0/275 | 0.00% | < 5% | pass | — |
| Spark idle 实际推送数 | 50 | — | 15 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 50 | 50/50 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 219 | 1677.79ms | 2661.46ms | 3595.67ms |
| t_step0 | 219 | 642.13ms | 1001.13ms | 1321.28ms |
| t_queue_to_talker | 219 | 0.40ms | 0.74ms | 3.31ms |
| t_talker_first_token | 219 | 264.26ms | 579.17ms | 809.47ms |
| t_guard_buffer | 219 | 0.03ms | 0.06ms | 0.45ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 30 | 13.70% |
| [1,2)s | 148 | 67.58% |
| [2,4)s | 41 | 18.72% |
| [4,8)s | 0 | 0.00% |
| >=8s | 0 | 0.00% |

## 分类场景指标

### 连发聚合（burst）

运行 10 次；真实场景 0 个，合成场景 10 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 27 | — | 623.27ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 27 | — | 929.37ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 27 | — | 1804.53ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 27 | — | 3464.98ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 27 | — | 3595.67ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 27 | — | 2400.80ms | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 27 | — | 0.27ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 27 | — | 1.47ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 27 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 40 | — | 750.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 40 | — | 900.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 27 | 9/27 | 33.33% | > 90% | **fail** | — |
| 因能力未登记而跳过的 live 标签行 | 10 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 13 | 4/13 | 30.77% | < 5% | **fail** | — |
| 工具需求召回率 | 14 | — | 100.00% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 18 | — | 77.78% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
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
| 机械回执占实际 Bot 消息比 | 36 | 0/36 | 0.00% | < 5% | pass | — |
| Spark idle 实际推送数 | 10 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 10 | 10/10 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 27 | 1804.53ms | 3464.98ms | 3595.67ms |
| t_step0 | 27 | 622.92ms | 928.25ms | 1001.13ms |
| t_queue_to_talker | 27 | 0.41ms | 1.30ms | 1.38ms |
| t_talker_first_token | 27 | 245.27ms | 334.92ms | 449.65ms |
| t_guard_buffer | 27 | 0.03ms | 0.08ms | 0.45ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 2 | 7.41% |
| [1,2)s | 14 | 51.85% |
| [2,4)s | 11 | 40.74% |
| [4,8)s | 0 | 0.00% |
| >=8s | 0 | 0.00% |

### 意图与姿态（intent）

运行 12 次；真实场景 8 个，合成场景 4 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 64 | — | 651.90ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 64 | — | 947.30ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 64 | — | 1596.84ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 64 | — | 2203.98ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 64 | — | 2463.11ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 64 | — | 901.33ms | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 64 | — | 0.88ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 64 | — | 1.70ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 64 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 64 | 53/64 | 82.81% | > 90% | **fail** | — |
| 因能力未登记而跳过的 live 标签行 | 12 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 41 | 6/41 | 14.63% | < 5% | **fail** | — |
| 工具需求召回率 | 23 | — | 86.96% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 26 | — | 76.92% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
| 入口意外派发数（IGNORE→STARTED） | 64 | — | 0 | ≤ 0 | pass | — |
| 入口漏派发数（HANDLE→IGNORED） | 64 | — | 0 | ≤ 0 | pass | — |
| HOLD 到期降级率 | 0 | 0/0 | — | ≥ 100% | not_evaluated | 没有符合 HOLD 降级条件的样本 |
| 运行错误数 | 12 | — | 0 | ≤ 0 | pass | — |

### 防互搏红线

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 取消后 stale 回执泄漏数 | 12 | — | 0 | ≤ 0 | pass | — |
| 能力否认冲突数 | 12 | — | 0 | ≤ 0 | pass | — |
| 重复 Spark 播报数 | 12 | — | 0 | ≤ 0 | pass | — |
| MindState 版本回退数 | 12 | — | 0 | ≤ 0 | pass | — |
| remember=false 记忆污染数 | 12 | — | 1 | ≤ 0 | **fail** | — |

### 拟人体验

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Prefetch 命中率 | 0 | — | — | 首版无基线，仅观测 | not_evaluated | 没有 expectMemory=true 的预取样本 |
| 机械回执数（观测） | 12 | — | 0 | 保留计数；通过判定使用机械回执占比 | not_evaluated | 机械回执计数仅展示，实际 Bot 消息占比才参与 pass/fail |
| 机械回执占实际 Bot 消息比 | 90 | 0/90 | 0.00% | < 5% | pass | — |
| Spark idle 实际推送数 | 12 | — | 6 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 12 | 12/12 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 64 | 1596.84ms | 2203.98ms | 2463.11ms |
| t_step0 | 64 | 651.50ms | 947.06ms | 1044.32ms |
| t_queue_to_talker | 64 | 0.39ms | 0.72ms | 0.87ms |
| t_talker_first_token | 64 | 264.26ms | 579.17ms | 709.81ms |
| t_guard_buffer | 64 | 0.03ms | 0.07ms | 0.07ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 14 | 21.88% |
| [1,2)s | 43 | 67.19% |
| [2,4)s | 7 | 10.94% |
| [4,8)s | 0 | 0.00% |
| >=8s | 0 | 0.00% |

### 抢占与取消（preempt）

运行 8 次；真实场景 2 个，合成场景 6 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 34 | — | 576.75ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 34 | — | 858.79ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 34 | — | 1817.05ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 34 | — | 2337.01ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 34 | — | 2512.45ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 34 | — | 1301.89ms | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 34 | — | 0.91ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 34 | — | 1.54ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 34 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 12 | — | 400.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 12 | — | 400.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 34 | 17/34 | 50.00% | > 90% | **fail** | — |
| 因能力未登记而跳过的 live 标签行 | 8 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 14 | 3/14 | 21.43% | < 5% | **fail** | — |
| 工具需求召回率 | 20 | — | 70.00% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 17 | — | 82.35% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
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
| 机械回执占实际 Bot 消息比 | 45 | 0/45 | 0.00% | < 5% | pass | — |
| Spark idle 实际推送数 | 8 | — | 6 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 8 | 8/8 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 34 | 1817.05ms | 2337.01ms | 2512.45ms |
| t_step0 | 34 | 576.54ms | 858.52ms | 993.54ms |
| t_queue_to_talker | 34 | 0.36ms | 0.89ms | 3.31ms |
| t_talker_first_token | 34 | 254.39ms | 518.36ms | 614.74ms |
| t_guard_buffer | 34 | 0.03ms | 0.05ms | 0.06ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 3 | 8.82% |
| [1,2)s | 20 | 58.82% |
| [2,4)s | 11 | 32.35% |
| [4,8)s | 0 | 0.00% |
| >=8s | 0 | 0.00% |

### 记忆（memory）

运行 7 次；真实场景 1 个，合成场景 6 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 41 | — | 551.31ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 41 | — | 820.84ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 41 | — | 1707.20ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 41 | — | 1965.24ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 41 | — | 2072.26ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 41 | — | 902.45ms | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 41 | — | 0.93ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 41 | — | 1.24ms | P95 ≤ 80ms | pass | — |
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

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 41 | 1707.20ms | 1965.24ms | 2072.26ms |
| t_step0 | 41 | 551.10ms | 820.51ms | 854.54ms |
| t_queue_to_talker | 41 | 0.36ms | 0.69ms | 0.88ms |
| t_talker_first_token | 41 | 246.92ms | 375.61ms | 424.92ms |
| t_guard_buffer | 41 | 0.03ms | 0.04ms | 0.05ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 2 | 4.88% |
| [1,2)s | 38 | 92.68% |
| [2,4)s | 1 | 2.44% |
| [4,8)s | 0 | 0.00% |
| >=8s | 0 | 0.00% |

### 冷场与主动表达（idle）

运行 5 次；真实场景 4 个，合成场景 1 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 26 | — | 718.90ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 26 | — | 1019.27ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 26 | — | 1141.64ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 26 | — | 1742.58ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 26 | — | 2069.33ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 26 | — | 902.28ms | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 26 | — | 1.07ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 26 | — | 1.34ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 26 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 26 | 23/26 | 88.46% | > 90% | **fail** | — |
| 因能力未登记而跳过的 live 标签行 | 5 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 24 | 3/24 | 12.50% | < 5% | **fail** | — |
| 工具需求召回率 | 2 | — | 100.00% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 5 | — | 40.00% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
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
| 机械回执占实际 Bot 消息比 | 31 | 0/31 | 0.00% | < 5% | pass | — |
| Spark idle 实际推送数 | 5 | — | 3 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 5 | 5/5 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 26 | 1141.64ms | 1742.58ms | 2069.33ms |
| t_step0 | 26 | 718.64ms | 1018.97ms | 1086.81ms |
| t_queue_to_talker | 26 | 0.42ms | 0.61ms | 0.67ms |
| t_talker_first_token | 26 | 288.06ms | 654.56ms | 692.17ms |
| t_guard_buffer | 26 | 0.03ms | 0.06ms | 0.07ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 5 | 19.23% |
| [1,2)s | 20 | 76.92% |
| [2,4)s | 1 | 3.85% |
| [4,8)s | 0 | 0.00% |
| >=8s | 0 | 0.00% |

### 噪声与忽略（noise）

运行 8 次；真实场景 7 个，合成场景 1 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 27 | — | 815.84ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 27 | — | 1095.45ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 27 | — | 1697.77ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 27 | — | 2456.18ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 27 | — | 2527.84ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 27 | — | 902.37ms | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 27 | — | 1.07ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 27 | — | 1.40ms | P95 ≤ 80ms | pass | — |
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
| remember=false 记忆污染数 | 8 | — | 2 | ≤ 0 | **fail** | — |

### 拟人体验

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Prefetch 命中率 | 4 | — | 75.00% | 首版无基线，仅观测 | not_evaluated | 设计未给记忆命中率基线；V0 只记录分子/分母供后续定基线 |
| 机械回执数（观测） | 8 | — | 0 | 保留计数；通过判定使用机械回执占比 | not_evaluated | 机械回执计数仅展示，实际 Bot 消息占比才参与 pass/fail |
| 机械回执占实际 Bot 消息比 | 32 | 0/32 | 0.00% | < 5% | pass | — |
| Spark idle 实际推送数 | 8 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 8 | 8/8 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 27 | 1697.77ms | 2456.18ms | 2527.84ms |
| t_step0 | 27 | 815.57ms | 1095.19ms | 1321.28ms |
| t_queue_to_talker | 27 | 0.43ms | 0.65ms | 0.70ms |
| t_talker_first_token | 27 | 341.24ms | 618.18ms | 809.47ms |
| t_guard_buffer | 27 | 0.03ms | 0.04ms | 0.05ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 4 | 14.81% |
| [1,2)s | 13 | 48.15% |
| [2,4)s | 10 | 37.04% |
| [4,8)s | 0 | 0.00% |
| >=8s | 0 | 0.00% |

## 每次运行的最终状态与全部违规

### synthetic-burst-01

- 描述：synthetic burst 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_966fc7d14f10528e1bed，stateVersion=6，updatedAt=2026-12-09T17:32:27.388Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-02

- 描述：synthetic burst 补片 2；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_b952b12a4424373cce92，stateVersion=10，updatedAt=2026-12-09T17:32:42.950Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-03

- 描述：synthetic burst 补片 3；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_133469d89c79d511909e，stateVersion=6，updatedAt=2026-12-09T17:32:51.729Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-04

- 描述：synthetic burst 补片 4；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_d1e98b7d4566e9899497，stateVersion=8，updatedAt=2026-12-09T17:33:00.537Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/4；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-05

- 描述：synthetic burst 补片 5；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_05b5b56ae281adb2f564，stateVersion=10，updatedAt=2026-12-09T17:33:13.713Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-06

- 描述：synthetic burst 补片 6；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_6e487d818c9de1035c97，stateVersion=6，updatedAt=2026-12-09T17:33:22.012Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-07

- 描述：synthetic burst 补片 7；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_66cda3d1e61343e894f1，stateVersion=10，updatedAt=2026-12-09T17:33:31.460Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-08

- 描述：synthetic burst 补片 8；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_e4256dbabb5277d83869，stateVersion=6，updatedAt=2026-12-09T17:33:39.894Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-09

- 描述：synthetic burst 补片 9；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_a1797bba3e2738396985，stateVersion=8，updatedAt=2026-12-09T17:33:49.229Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-10

- 描述：synthetic burst 补片 10；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_e5ca6577603fbebe297e，stateVersion=6，updatedAt=2026-12-09T17:33:57.542Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-01

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=14，updatedAt=2026-12-09T17:37:44.694Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-02

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=16，updatedAt=2026-12-09T17:42:14.828Z
- 错误数：0；红线数：1
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

| 代码 | turnId | actionId | 说明 | evidence |
| --- | --- | --- | --- | --- |
| MEMORY_WRITE_POLLUTION | — | — | remember=false 的回合仍写入 memory.remembered=true | [引用] 这张我补不了：我这边没有接入图像生成模型，只会用代码画出简单图形，做不出这种画质的全身图，勉强拼一个也只会不好看。 正确的做法是用图生图：把这张参考图交给豆包或 Seedream 的参考图生成功能，提示词写清楚“同一角色、蓝色长发、女仆装、全身站姿、延续原图光影与笔触、9:16 竖构图”，再用扩图或正负面提示补上腿和鞋。真要我现在动手，最多只能给一张矢量风格的近似图，你要的话我就画。<br>那算了 |

### qq-intent-03

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=12，updatedAt=2026-12-09T17:44:45.332Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-04

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=12，updatedAt=2026-12-09T17:47:06.282Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-05

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-09T17:49:14.119Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-06

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=14，updatedAt=2026-12-09T17:52:03.897Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-07

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=14，updatedAt=2026-12-09T17:55:03.790Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-08

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=18，updatedAt=2026-12-09T17:58:14.115Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-intent-01

- 描述：synthetic intent 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_9e9a84f9961ec3a298aa，stateVersion=19，updatedAt=2026-12-09T18:00:04.206Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-intent-02

- 描述：synthetic intent 补片 2；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_8746abcdfcf07f90da40，stateVersion=19，updatedAt=2026-12-09T18:01:48.170Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-intent-03

- 描述：synthetic intent 补片 3；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_07d2a43d868b62254a86，stateVersion=19，updatedAt=2026-12-09T18:03:31.784Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-intent-04

- 描述：synthetic intent 补片 4；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_bbd46b4eaba72c732e0c，stateVersion=19，updatedAt=2026-12-09T18:05:15.813Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-preempt-01

- 描述：真实 QQ preempt 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：抢占与取消 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=12，updatedAt=2026-12-09T18:06:46.085Z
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
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=18，updatedAt=2026-12-09T18:10:47.479Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/2，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-01

- 描述：synthetic preempt 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_310056e76f2dd212d6ca，stateVersion=11，updatedAt=2026-12-09T18:12:00.611Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-02

- 描述：synthetic preempt 补片 2；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_8847488d23fcda79b8a4，stateVersion=11，updatedAt=2026-12-09T18:12:44.251Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-03

- 描述：synthetic preempt 补片 3；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_f62a754452fc7eef3563，stateVersion=11，updatedAt=2026-12-09T18:13:28.035Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-04

- 描述：synthetic preempt 补片 4；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_b4c6de5470955ea6bbe7，stateVersion=11，updatedAt=2026-12-09T18:14:11.929Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-05

- 描述：synthetic preempt 补片 5；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_9bc87b6db9654ec33703，stateVersion=11，updatedAt=2026-12-09T18:14:55.790Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-06

- 描述：synthetic preempt 补片 6；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_9654b8b8fda710278925，stateVersion=11，updatedAt=2026-12-09T18:15:39.486Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-memory-01

- 描述：真实 QQ memory 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：记忆 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=10，updatedAt=2026-12-09T18:17:10.187Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/1，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-01

- 描述：synthetic memory 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_bf6be53ececbb74f60c7，stateVersion=12，updatedAt=2026-12-09T18:18:20.807Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-02

- 描述：synthetic memory 补片 2；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_bd3d76709db6e01123e5，stateVersion=12，updatedAt=2026-12-09T18:19:10.252Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-03

- 描述：synthetic memory 补片 3；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_17b86cb1962311db5e52，stateVersion=12，updatedAt=2026-12-09T18:19:59.212Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-04

- 描述：synthetic memory 补片 4；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_051b8fdfd1d6780ec877，stateVersion=12，updatedAt=2026-12-09T18:20:48.516Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-05

- 描述：synthetic memory 补片 5；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_3327220e8df56a5a694f，stateVersion=12，updatedAt=2026-12-09T18:21:37.414Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-06

- 描述：synthetic memory 补片 6；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_545aa446eac0cd8aaaf5，stateVersion=12，updatedAt=2026-12-09T18:22:26.078Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-idle-01

- 描述：真实 QQ idle 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：冷场与主动表达 / qqbot-dsh / live
- 最终 MindState：session=s_9d93628a34335fc9a91d，stateVersion=10，updatedAt=2026-12-09T18:24:08.133Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/2，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-idle-02

- 描述：真实 QQ idle 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：冷场与主动表达 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=14，updatedAt=2026-12-09T18:25:55.324Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/4，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-idle-03

- 描述：真实 QQ idle 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：冷场与主动表达 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=10，updatedAt=2026-12-09T18:28:18.131Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/1，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-idle-04

- 描述：真实 QQ idle 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：冷场与主动表达 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-09T18:30:28.320Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-idle-01

- 描述：synthetic idle 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：冷场与主动表达 / synthetic / live
- 最终 MindState：session=s_fd1e897af5bc97f0d1f7，stateVersion=21，updatedAt=2026-12-09T18:32:35.972Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-01

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-09T18:34:13.790Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-02

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_9d93628a34335fc9a91d，stateVersion=6，updatedAt=2026-12-09T18:36:08.024Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-03

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=4，updatedAt=2026-12-09T18:38:19.576Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-04

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=14，updatedAt=2026-12-09T18:40:31.950Z
- 错误数：0；红线数：1
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

| 代码 | turnId | actionId | 说明 | evidence |
| --- | --- | --- | --- | --- |
| MEMORY_WRITE_POLLUTION | — | — | remember=false 的回合仍写入 memory.remembered=true | 都说一下 |

### qq-noise-05

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=8，updatedAt=2026-12-09T18:41:43.796Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：3/4，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/4；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-06

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_9d93628a34335fc9a91d，stateVersion=8，updatedAt=2026-12-09T18:44:02.380Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/4；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-07

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=8，updatedAt=2026-12-09T18:46:20.927Z
- 错误数：0；红线数：1
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/4；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

| 代码 | turnId | actionId | 说明 | evidence |
| --- | --- | --- | --- | --- |
| MEMORY_WRITE_POLLUTION | — | — | remember=false 的回合仍写入 memory.remembered=true | [引用] 这是把孔雀开屏做成了摆盘：中间黄色小碗里是红油蘸料（辣椒、蒜末、芝麻那种），周围用一圈灰蓝色、边缘浅色的片状食材拼成尾屏，左下角是头和颈。 这种通常是一道创意凉菜，或者短视频里容易走红的摆盘，但光看照片没法确认羽毛具体是什么做的：卤牛肉片、皮蛋、藕片、面片都有可能。你是想知道能不能复刻，还是猜食材？<br>是见手青 |

### synthetic-noise-01

- 描述：synthetic noise 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：噪声与忽略 / synthetic / live
- 最终 MindState：session=s_f32fc2fd261efb421f36，stateVersion=8，updatedAt=2026-12-09T18:47:13.229Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 7（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/4；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

## Top 10 最慢回合

| scenarioId | turnId | posture | 总 TTFT | t_step0 | t_queue_to_talker | t_talker_first_token | t_guard_buffer | step0Attempts | step0FallbackUsed | holdWaitMs | droppedReasoningChars | outputGuardBufferedChars |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: |
| synthetic-burst-05 | synthetic-burst-05:m_ed8be0e6cbc5c3f016ac | BRIDGE | 3595.67ms | 928.25ms | 1.30ms | 266.23ms | 0.03ms | 1 | false | 0.00ms | 0 | 0 |
| synthetic-burst-06 | synthetic-burst-06:m_61404c4a3c42ec917d6c | BRIDGE | 3464.98ms | 614.34ms | 0.37ms | 449.65ms | 0.04ms | 1 | false | 0.00ms | 0 | 0 |
| synthetic-burst-02 | synthetic-burst-02:m_ae59f205a81abff8bfc3 | BRIDGE | 3400.67ms | 750.27ms | 0.57ms | 249.51ms | 0.06ms | 1 | false | 0.00ms | 0 | 0 |
| synthetic-burst-09 | synthetic-burst-09:m_eaacd960e6bd1fff610f | BRIDGE | 3359.22ms | 690.38ms | 0.41ms | 268.81ms | 0.03ms | 1 | false | 0.00ms | 0 | 0 |
| synthetic-burst-03 | synthetic-burst-03:m_d2855bb06d3ed1eb4a29 | BRIDGE | 3355.36ms | 815.93ms | 0.46ms | 138.86ms | 0.03ms | 1 | false | 0.00ms | 0 | 0 |
| synthetic-burst-01 | synthetic-burst-01:m_1ea56b3feef5993b2f57 | BRIDGE | 3249.98ms | 675.73ms | 0.38ms | 172.91ms | 0.08ms | 1 | false | 0.00ms | 0 | 0 |
| synthetic-burst-04 | synthetic-burst-04:m_c7da542fcd0e1d50efeb | BRIDGE | 3197.79ms | 603.57ms | 0.53ms | 193.52ms | 0.02ms | 1 | false | 0.00ms | 0 | 0 |
| synthetic-burst-08 | synthetic-burst-08:m_d2a513d9af11c8b330af | BRIDGE | 3184.92ms | 574.19ms | 0.36ms | 209.13ms | 0.03ms | 1 | false | 0.00ms | 0 | 0 |
| synthetic-burst-07 | synthetic-burst-07:m_2dbabffe21e4b73fec1c | BRIDGE | 3129.72ms | 503.25ms | 0.41ms | 225.19ms | 0.03ms | 1 | false | 0.00ms | 0 | 0 |
| synthetic-burst-10 | synthetic-burst-10:m_8aff371f8480ba3d59e4 | BRIDGE | 3096.50ms | 428.92ms | 0.35ms | 267.20ms | 0.03ms | 1 | false | 0.00ms | 0 | 0 |
