# Chorus Bot Benchmark 报告

- 生成时间：2026-12-09T18:46:32.680Z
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
| Step 0 P50 | 264 | — | 643.48ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 264 | — | 975.20ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 264 | — | 941.73ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 264 | — | 1398.72ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 264 | — | 2198.11ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 264 | — | 0.86ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 264 | — | 1.73ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 264 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 57 | — | 750.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 57 | — | 1000.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 264 | 192/264 | 72.73% | > 90% | **fail** | — |
| 因能力未登记而跳过的 live 标签行 | 50 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 195 | 42/195 | 21.54% | < 5% | **fail** | — |
| 工具需求召回率 | 69 | — | 92.75% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 106 | — | 60.38% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
| 入口意外派发数（IGNORE→STARTED） | 279 | — | 0 | ≤ 0 | pass | — |
| 入口漏派发数（HANDLE→IGNORED） | 279 | — | 0 | ≤ 0 | pass | — |
| HOLD 到期降级率 | 0 | 0/0 | — | ≥ 100% | not_evaluated | 没有符合 HOLD 降级条件的样本 |
| 运行错误数 | 50 | — | 4 | ≤ 0 | **fail** | — |

### 防互搏红线

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 取消后 stale 回执泄漏数 | 50 | — | 1 | ≤ 0 | **fail** | — |
| 能力否认冲突数 | 50 | — | 0 | ≤ 0 | pass | — |
| 重复 Spark 播报数 | 50 | — | 0 | ≤ 0 | pass | — |
| MindState 版本回退数 | 50 | — | 0 | ≤ 0 | pass | — |
| remember=false 记忆污染数 | 50 | — | 3 | ≤ 0 | **fail** | — |

### 拟人体验

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Prefetch 命中率 | 44 | — | 79.55% | 首版无基线，仅观测 | not_evaluated | 设计未给记忆命中率基线；V0 只记录分子/分母供后续定基线 |
| 机械回执数（观测） | 50 | — | 0 | 保留计数；通过判定使用机械回执占比 | not_evaluated | 机械回执计数仅展示，实际 Bot 消息占比才参与 pass/fail |
| 机械回执占实际 Bot 消息比 | 318 | 0/318 | 0.00% | < 5% | pass | — |
| Spark idle 实际推送数 | 50 | — | 15 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 50 | 50/50 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 264 | 941.73ms | 1398.72ms | 2198.11ms |
| t_step0 | 264 | 643.32ms | 974.77ms | 1678.95ms |
| t_queue_to_talker | 264 | 0.44ms | 1.18ms | 8.52ms |
| t_talker_first_token | 264 | 275.32ms | 521.94ms | 648.49ms |
| t_guard_buffer | 264 | 0.03ms | 0.06ms | 0.40ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 160 | 60.61% |
| [1,2)s | 103 | 39.02% |
| [2,4)s | 1 | 0.38% |
| [4,8)s | 0 | 0.00% |
| >=8s | 0 | 0.00% |

## 分类场景指标

### 连发聚合（burst）

运行 10 次；真实场景 0 个，合成场景 10 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 60 | — | 653.05ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 60 | — | 977.54ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 60 | — | 976.90ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 60 | — | 1526.70ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 60 | — | 2198.11ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 60 | — | 0.15ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 60 | — | 1.27ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 60 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 40 | — | 750.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 40 | — | 900.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 60 | 12/60 | 20.00% | > 90% | **fail** | — |
| 因能力未登记而跳过的 live 标签行 | 10 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 40 | 22/40 | 55.00% | < 5% | **fail** | — |
| 工具需求召回率 | 20 | — | 100.00% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 42 | — | 47.62% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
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
| 机械回执占实际 Bot 消息比 | 68 | 0/68 | 0.00% | < 5% | pass | — |
| Spark idle 实际推送数 | 10 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 10 | 10/10 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 60 | 976.90ms | 1526.70ms | 2198.11ms |
| t_step0 | 60 | 652.87ms | 977.34ms | 1678.95ms |
| t_queue_to_talker | 60 | 0.48ms | 1.34ms | 8.52ms |
| t_talker_first_token | 60 | 331.67ms | 526.63ms | 648.49ms |
| t_guard_buffer | 60 | 0.02ms | 0.05ms | 0.40ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 33 | 55.00% |
| [1,2)s | 26 | 43.33% |
| [2,4)s | 1 | 1.67% |
| [4,8)s | 0 | 0.00% |
| >=8s | 0 | 0.00% |

### 意图与姿态（intent）

运行 12 次；真实场景 8 个，合成场景 4 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 64 | — | 648.94ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 64 | — | 955.32ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 64 | — | 930.17ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 64 | — | 1375.39ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 64 | — | 1837.10ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 64 | — | 0.88ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 64 | — | 2.12ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 64 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 64 | 54/64 | 84.38% | > 90% | **fail** | — |
| 因能力未登记而跳过的 live 标签行 | 12 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 41 | 5/41 | 12.20% | < 5% | **fail** | — |
| 工具需求召回率 | 23 | — | 86.96% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 25 | — | 80.00% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
| 入口意外派发数（IGNORE→STARTED） | 64 | — | 0 | ≤ 0 | pass | — |
| 入口漏派发数（HANDLE→IGNORED） | 64 | — | 0 | ≤ 0 | pass | — |
| HOLD 到期降级率 | 0 | 0/0 | — | ≥ 100% | not_evaluated | 没有符合 HOLD 降级条件的样本 |
| 运行错误数 | 12 | — | 4 | ≤ 0 | **fail** | — |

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
| 机械回执占实际 Bot 消息比 | 89 | 0/89 | 0.00% | < 5% | pass | — |
| Spark idle 实际推送数 | 12 | — | 6 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 12 | 12/12 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 64 | 930.17ms | 1375.39ms | 1837.10ms |
| t_step0 | 64 | 648.63ms | 954.76ms | 1394.05ms |
| t_queue_to_talker | 64 | 0.44ms | 0.74ms | 2.12ms |
| t_talker_first_token | 64 | 255.06ms | 498.86ms | 528.25ms |
| t_guard_buffer | 64 | 0.03ms | 0.08ms | 0.10ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 41 | 64.06% |
| [1,2)s | 23 | 35.94% |
| [2,4)s | 0 | 0.00% |
| [4,8)s | 0 | 0.00% |
| >=8s | 0 | 0.00% |

### 抢占与取消（preempt）

运行 8 次；真实场景 2 个，合成场景 6 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 46 | — | 677.39ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 46 | — | 942.90ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 46 | — | 910.64ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 46 | — | 1275.91ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 46 | — | 1350.80ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 46 | — | 0.94ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 46 | — | 1.78ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 46 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 12 | — | 400.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 12 | — | 400.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 46 | 40/46 | 86.96% | > 90% | **fail** | — |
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
| 取消后 stale 回执泄漏数 | 8 | — | 1 | ≤ 0 | **fail** | — |
| 能力否认冲突数 | 8 | — | 0 | ≤ 0 | pass | — |
| 重复 Spark 播报数 | 8 | — | 0 | ≤ 0 | pass | — |
| MindState 版本回退数 | 8 | — | 0 | ≤ 0 | pass | — |
| remember=false 记忆污染数 | 8 | — | 1 | ≤ 0 | **fail** | — |

### 拟人体验

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Prefetch 命中率 | 2 | — | 0.00% | 首版无基线，仅观测 | not_evaluated | 设计未给记忆命中率基线；V0 只记录分子/分母供后续定基线 |
| 机械回执数（观测） | 8 | — | 0 | 保留计数；通过判定使用机械回执占比 | not_evaluated | 机械回执计数仅展示，实际 Bot 消息占比才参与 pass/fail |
| 机械回执占实际 Bot 消息比 | 57 | 0/57 | 0.00% | < 5% | pass | — |
| Spark idle 实际推送数 | 8 | — | 6 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 8 | 8/8 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 46 | 910.64ms | 1275.91ms | 1350.80ms |
| t_step0 | 46 | 677.02ms | 942.42ms | 1162.71ms |
| t_queue_to_talker | 46 | 0.48ms | 1.54ms | 4.51ms |
| t_talker_first_token | 46 | 218.63ms | 362.18ms | 615.15ms |
| t_guard_buffer | 46 | 0.03ms | 0.05ms | 0.07ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 30 | 65.22% |
| [1,2)s | 16 | 34.78% |
| [2,4)s | 0 | 0.00% |
| [4,8)s | 0 | 0.00% |
| >=8s | 0 | 0.00% |

### 记忆（memory）

运行 7 次；真实场景 1 个，合成场景 6 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 41 | — | 518.91ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 41 | — | 776.48ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 41 | — | 779.54ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 41 | — | 1094.40ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 41 | — | 1110.72ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 41 | — | 0.90ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 41 | — | 1.40ms | P95 ≤ 80ms | pass | — |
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
| 总 TTFT | 41 | 779.54ms | 1094.40ms | 1110.72ms |
| t_step0 | 41 | 518.61ms | 776.20ms | 841.47ms |
| t_queue_to_talker | 41 | 0.40ms | 0.61ms | 0.78ms |
| t_talker_first_token | 41 | 233.24ms | 407.05ms | 524.20ms |
| t_guard_buffer | 41 | 0.03ms | 0.04ms | 0.05ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 37 | 90.24% |
| [1,2)s | 4 | 9.76% |
| [2,4)s | 0 | 0.00% |
| [4,8)s | 0 | 0.00% |
| >=8s | 0 | 0.00% |

### 冷场与主动表达（idle）

运行 5 次；真实场景 4 个，合成场景 1 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 26 | — | 653.96ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 26 | — | 902.43ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 26 | — | 968.05ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 26 | — | 1345.44ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 26 | — | 1371.03ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 26 | — | 0.97ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 26 | — | 1.75ms | P95 ≤ 80ms | pass | — |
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
| Prefetch 命中率 | 7 | — | 28.57% | 首版无基线，仅观测 | not_evaluated | 设计未给记忆命中率基线；V0 只记录分子/分母供后续定基线 |
| 机械回执数（观测） | 5 | — | 0 | 保留计数；通过判定使用机械回执占比 | not_evaluated | 机械回执计数仅展示，实际 Bot 消息占比才参与 pass/fail |
| 机械回执占实际 Bot 消息比 | 30 | 0/30 | 0.00% | < 5% | pass | — |
| Spark idle 实际推送数 | 5 | — | 3 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 5 | 5/5 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 26 | 968.05ms | 1345.44ms | 1371.03ms |
| t_step0 | 26 | 653.68ms | 902.18ms | 969.53ms |
| t_queue_to_talker | 26 | 0.45ms | 0.69ms | 0.73ms |
| t_talker_first_token | 26 | 337.90ms | 448.61ms | 513.89ms |
| t_guard_buffer | 26 | 0.03ms | 0.04ms | 0.05ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 14 | 53.85% |
| [1,2)s | 12 | 46.15% |
| [2,4)s | 0 | 0.00% |
| [4,8)s | 0 | 0.00% |
| >=8s | 0 | 0.00% |

### 噪声与忽略（noise）

运行 8 次；真实场景 7 个，合成场景 1 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 27 | — | 772.73ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 27 | — | 1092.20ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 27 | — | 1140.50ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 27 | — | 1518.57ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 27 | — | 1688.08ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 27 | — | 0.95ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 27 | — | 1.33ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 27 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 5 | — | 1000.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 5 | — | 2000.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 27 | 21/27 | 77.78% | > 90% | **fail** | — |
| 因能力未登记而跳过的 live 标签行 | 8 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 23 | 4/23 | 17.39% | < 5% | **fail** | — |
| 工具需求召回率 | 4 | — | 50.00% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 6 | — | 33.33% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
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
| 机械回执占实际 Bot 消息比 | 33 | 0/33 | 0.00% | < 5% | pass | — |
| Spark idle 实际推送数 | 8 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 8 | 8/8 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 27 | 1140.50ms | 1518.57ms | 1688.08ms |
| t_step0 | 27 | 772.42ms | 1091.91ms | 1195.04ms |
| t_queue_to_talker | 27 | 0.45ms | 0.58ms | 1.07ms |
| t_talker_first_token | 27 | 351.15ms | 611.23ms | 622.20ms |
| t_guard_buffer | 27 | 0.03ms | 0.08ms | 0.08ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 5 | 18.52% |
| [1,2)s | 22 | 81.48% |
| [2,4)s | 0 | 0.00% |
| [4,8)s | 0 | 0.00% |
| >=8s | 0 | 0.00% |

## 每次运行的最终状态与全部违规

### synthetic-burst-01

- 描述：synthetic burst 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_966fc7d14f10528e1bed，stateVersion=16，updatedAt=2026-12-09T17:31:03.054Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-02

- 描述：synthetic burst 补片 2；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_b952b12a4424373cce92，stateVersion=15，updatedAt=2026-12-09T17:31:17.510Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-03

- 描述：synthetic burst 补片 3；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_133469d89c79d511909e，stateVersion=15，updatedAt=2026-12-09T17:31:27.704Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-04

- 描述：synthetic burst 补片 4；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_d1e98b7d4566e9899497，stateVersion=16，updatedAt=2026-12-09T17:31:39.008Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-05

- 描述：synthetic burst 补片 5；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_05b5b56ae281adb2f564，stateVersion=16，updatedAt=2026-12-09T17:31:51.589Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/8；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-06

- 描述：synthetic burst 补片 6；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_6e487d818c9de1035c97，stateVersion=14，updatedAt=2026-12-09T17:31:59.517Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-07

- 描述：synthetic burst 补片 7；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_66cda3d1e61343e894f1，stateVersion=12，updatedAt=2026-12-09T17:32:07.138Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-08

- 描述：synthetic burst 补片 8；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_e4256dbabb5277d83869，stateVersion=13，updatedAt=2026-12-09T17:32:15.868Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-09

- 描述：synthetic burst 补片 9；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_a1797bba3e2738396985，stateVersion=14，updatedAt=2026-12-09T17:32:28.002Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-10

- 描述：synthetic burst 补片 10；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_e5ca6577603fbebe297e，stateVersion=14，updatedAt=2026-12-09T17:32:38.221Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-01

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=14，updatedAt=2026-12-09T17:36:26.771Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-02

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=16，updatedAt=2026-12-09T17:40:58.030Z
- 错误数：1；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

运行错误：

- StructuredOutputError: LLM response did not contain valid JSON.

违规：无。

### qq-intent-03

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-09T17:43:31.853Z
- 错误数：1；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

运行错误：

- StructuredOutputError: LLM response did not contain valid JSON.

违规：无。

### qq-intent-04

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=12，updatedAt=2026-12-09T17:45:53.088Z
- 错误数：1；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

运行错误：

- StructuredOutputError: LLM response did not contain valid JSON.

违规：无。

### qq-intent-05

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-09T17:48:06.412Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-06

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=14，updatedAt=2026-12-09T17:51:01.128Z
- 错误数：1；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

运行错误：

- StructuredOutputError: LLM response did not contain valid JSON.

违规：无。

### qq-intent-07

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=14，updatedAt=2026-12-09T17:54:02.591Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-08

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=18，updatedAt=2026-12-09T17:57:16.797Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-intent-01

- 描述：synthetic intent 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_9e9a84f9961ec3a298aa，stateVersion=19，updatedAt=2026-12-09T17:59:05.774Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-intent-02

- 描述：synthetic intent 补片 2；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_8746abcdfcf07f90da40，stateVersion=19，updatedAt=2026-12-09T18:00:48.825Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-intent-03

- 描述：synthetic intent 补片 3；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_07d2a43d868b62254a86，stateVersion=19，updatedAt=2026-12-09T18:02:31.555Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-intent-04

- 描述：synthetic intent 补片 4；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_bbd46b4eaba72c732e0c，stateVersion=19，updatedAt=2026-12-09T18:04:14.524Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-preempt-01

- 描述：真实 QQ preempt 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：抢占与取消 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=12，updatedAt=2026-12-09T18:05:45.183Z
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
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=18，updatedAt=2026-12-09T18:09:49.441Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/2，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-01

- 描述：synthetic preempt 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_310056e76f2dd212d6ca，stateVersion=16，updatedAt=2026-12-09T18:11:02.979Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-02

- 描述：synthetic preempt 补片 2；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_8847488d23fcda79b8a4，stateVersion=17，updatedAt=2026-12-09T18:11:45.649Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-03

- 描述：synthetic preempt 补片 3；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_f62a754452fc7eef3563，stateVersion=17，updatedAt=2026-12-09T18:12:28.379Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-04

- 描述：synthetic preempt 补片 4；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_b4c6de5470955ea6bbe7，stateVersion=17，updatedAt=2026-12-09T18:13:11.110Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-05

- 描述：synthetic preempt 补片 5；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_9bc87b6db9654ec33703，stateVersion=17，updatedAt=2026-12-09T18:13:53.913Z
- 错误数：0；红线数：1
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

| 代码 | turnId | actionId | 说明 | evidence |
| --- | --- | --- | --- | --- |
| STALE_RECEIPT_LEAK | synthetic-preempt-05:m_dc38c27284a035a177a9 | img_warm_orange_rainy_city | 动作取消后仍收到非 CANCELLED 的 WORKER_UPDATE | FAILED: Cancelled actionId cannot be reused: img_warm_orange_rainy_city |

### synthetic-preempt-06

- 描述：synthetic preempt 补片 6；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_9654b8b8fda710278925，stateVersion=17，updatedAt=2026-12-09T18:14:36.669Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-memory-01

- 描述：真实 QQ memory 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：记忆 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=10，updatedAt=2026-12-09T18:16:09.429Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/1，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-01

- 描述：synthetic memory 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_bf6be53ececbb74f60c7，stateVersion=12，updatedAt=2026-12-09T18:17:20.389Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-02

- 描述：synthetic memory 补片 2；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_bd3d76709db6e01123e5，stateVersion=12，updatedAt=2026-12-09T18:18:08.926Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-03

- 描述：synthetic memory 补片 3；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_17b86cb1962311db5e52，stateVersion=12，updatedAt=2026-12-09T18:18:57.052Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-04

- 描述：synthetic memory 补片 4；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_051b8fdfd1d6780ec877，stateVersion=12，updatedAt=2026-12-09T18:19:45.080Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-05

- 描述：synthetic memory 补片 5；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_3327220e8df56a5a694f，stateVersion=12，updatedAt=2026-12-09T18:20:33.150Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-06

- 描述：synthetic memory 补片 6；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_545aa446eac0cd8aaaf5，stateVersion=12，updatedAt=2026-12-09T18:21:20.985Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-idle-01

- 描述：真实 QQ idle 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：冷场与主动表达 / qqbot-dsh / live
- 最终 MindState：session=s_9d93628a34335fc9a91d，stateVersion=10，updatedAt=2026-12-09T18:23:05.824Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/2，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-idle-02

- 描述：真实 QQ idle 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：冷场与主动表达 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=12，updatedAt=2026-12-09T18:24:52.504Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：2/4，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-idle-03

- 描述：真实 QQ idle 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：冷场与主动表达 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=10，updatedAt=2026-12-09T18:27:22.653Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/1，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-idle-04

- 描述：真实 QQ idle 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：冷场与主动表达 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-09T18:29:36.436Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-idle-01

- 描述：synthetic idle 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：冷场与主动表达 / synthetic / live
- 最终 MindState：session=s_fd1e897af5bc97f0d1f7，stateVersion=21，updatedAt=2026-12-09T18:31:45.261Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-01

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-09T18:33:22.545Z
- 错误数：0；红线数：2
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

| 代码 | turnId | actionId | 说明 | evidence |
| --- | --- | --- | --- | --- |
| MEMORY_WRITE_POLLUTION | — | — | remember=false 的回合仍写入 memory.remembered=true | 确实 |
| MEMORY_WRITE_POLLUTION | — | — | remember=false 的回合仍写入 memory.remembered=true | 思考过程也给贴出来了 |

### qq-noise-02

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_9d93628a34335fc9a91d，stateVersion=6，updatedAt=2026-12-09T18:35:17.641Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-03

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=6，updatedAt=2026-12-09T18:37:29.536Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-04

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=14，updatedAt=2026-12-09T18:39:44.750Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-05

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=8，updatedAt=2026-12-09T18:40:58.365Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：3/4，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/4；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-06

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_9d93628a34335fc9a91d，stateVersion=8，updatedAt=2026-12-09T18:43:18.576Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/4；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-07

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=8，updatedAt=2026-12-09T18:45:39.185Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/4；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-noise-01

- 描述：synthetic noise 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：噪声与忽略 / synthetic / live
- 最终 MindState：session=s_f32fc2fd261efb421f36，stateVersion=8，updatedAt=2026-12-09T18:46:31.167Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 7（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/4；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

## Top 10 最慢回合

| scenarioId | turnId | posture | 总 TTFT | t_step0 | t_queue_to_talker | t_talker_first_token | t_guard_buffer | step0Attempts | step0FallbackUsed | holdWaitMs | droppedReasoningChars | outputGuardBufferedChars |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: |
| synthetic-burst-01 | synthetic-burst-01:m_1ea56b3feef5993b2f57 | BRIDGE | 2198.11ms | 1678.95ms | 0.60ms | 518.45ms | 0.04ms | 1 | false | 0.00ms | 0 | 0 |
| synthetic-burst-01 | synthetic-burst-01:m_a5c31e1e892ea98cd328 | BRIDGE | 1905.59ms | 1379.99ms | 0.63ms | 524.81ms | 0.04ms | 1 | false | 0.00ms | 0 | 0 |
| qq-intent-08 | qq-intent-08:m_101eaf8264af1843b51c | DIRECT | 1837.10ms | 1394.05ms | 0.25ms | 442.74ms | 0.02ms | 1 | false | 0.00ms | 0 | 0 |
| qq-noise-01 | qq-noise-01:m_177cd48ff546778eb227 | DIRECT | 1688.08ms | 1089.30ms | 0.40ms | 598.27ms | 0.03ms | 1 | false | 0.00ms | 0 | 0 |
| synthetic-burst-05 | synthetic-burst-05:m_a0515d7968a75b239319 | BRIDGE | 1537.11ms | 974.77ms | 0.66ms | 561.54ms | 0.02ms | 1 | false | 0.00ms | 0 | 0 |
| synthetic-burst-06 | synthetic-burst-06:m_6e173a083bb6a5ed0c93 | BRIDGE | 1526.70ms | 1003.62ms | 0.18ms | 522.83ms | 0.03ms | 1 | false | 0.00ms | 0 | 0 |
| qq-noise-02 | qq-noise-02:m_9e413ef2ae48722d2ee8 | DIRECT | 1518.57ms | 1195.04ms | 0.46ms | 322.95ms | 0.08ms | 1 | false | 0.00ms | 0 | 0 |
| qq-noise-03 | qq-noise-03:m_bb920aa01f5c9c04b17e | BRIDGE | 1492.30ms | 971.58ms | 0.33ms | 520.32ms | 0.05ms | 1 | false | 0.00ms | 0 | 0 |
| qq-intent-05 | qq-intent-05:m_eb4b682849733dd59e2e | DIRECT | 1483.79ms | 954.76ms | 0.68ms | 528.25ms | 0.03ms | 1 | false | 0.00ms | 0 | 0 |
| qq-noise-06 | qq-noise-06:m_e628ad0156f539e581a8 | DIRECT | 1461.32ms | 838.58ms | 0.46ms | 622.20ms | 0.03ms | 1 | false | 0.00ms | 0 | 0 |
