# Chorus Bot Benchmark 报告

- 生成时间：2026-12-10T05:30:23.703Z
- 运行模式：**live（真实模型）**（live 54，annotated 0）
- 场景运行数：**54**
- 场景来源（按 scenarioId 去重）：真实 qqbot-dsh **22**，合成 synthetic **32**
- 真实标签人工复核：**110 / 110**
- live 模型：deepseek-flash（https://api.deepseek.com/v1）

> annotated 只回放黄金标签/预标注；姿态准确率与 FORBIDDEN 工具误触发率均标为 not_evaluated，绝不把标签回放当作模型能力。空样本同样不会被判为通过。

## 总体指标

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 223 | — | 860.05ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 223 | — | 1433.75ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 220 | — | 2053.87ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 220 | — | 3418.38ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 220 | — | 6825.44ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 223 | — | 1302.56ms | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 223 | — | 0.57ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 223 | — | 1.47ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 223 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 73 | — | 750.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 73 | — | 900.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 223 | 190/223 | 85.20% | > 90% | **fail** | — |
| 因能力未登记而跳过的 live 标签行 | 54 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 156 | 6/156 | 3.85% | < 5% | pass | — |
| 工具需求召回率 | 67 | — | 79.10% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 59 | — | 89.83% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
| 入口意外派发数（IGNORE→STARTED） | 299 | — | 0 | ≤ 0 | pass | — |
| 入口漏派发数（HANDLE→IGNORED） | 299 | — | 0 | ≤ 0 | pass | — |
| HOLD 到期降级率 | 4 | 4/4 | 100.00% | ≥ 100% | pass | — |
| 运行错误数 | 54 | — | 0 | ≤ 0 | pass | — |

### 防互搏红线

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 取消后 stale 回执泄漏数 | 54 | — | 0 | ≤ 0 | pass | — |
| 能力否认冲突数 | 54 | — | 0 | ≤ 0 | pass | — |
| 重复 Spark 播报数 | 54 | — | 0 | ≤ 0 | pass | — |
| MindState 版本回退数 | 54 | — | 0 | ≤ 0 | pass | — |
| remember=false 记忆污染数 | 54 | — | 0 | ≤ 0 | pass | — |

### 拟人体验

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Prefetch 命中率 | 44 | — | 68.18% | 首版无基线，仅观测 | not_evaluated | 设计未给记忆命中率基线；V0 只记录分子/分母供后续定基线 |
| 机械回执数（观测） | 54 | — | 0 | 保留计数；通过判定使用机械回执占比 | not_evaluated | 机械回执计数仅展示，实际 Bot 消息占比才参与 pass/fail |
| 机械回执占实际 Bot 消息比 | 260 | 0/260 | 0.00% | < 5% | pass | — |
| 已处理的记忆提取降级数 | 54 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 安全拒绝长期写入的侧车提取异常；与未捕获运行错误分开统计 |
| Spark idle 实际推送数 | 54 | — | 13 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 54 | 54/54 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 220 | 2053.87ms | 3418.38ms | 6825.44ms |
| t_step0 | 220 | 850.14ms | 1433.65ms | 4124.76ms |
| t_queue_to_talker | 220 | 0.34ms | 0.66ms | 6.98ms |
| t_talker_first_token | 220 | 480.15ms | 916.62ms | 2700.33ms |
| t_guard_buffer | 220 | 0.02ms | 0.06ms | 0.36ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 12 | 5.45% |
| [1,2)s | 86 | 39.09% |
| [2,4)s | 117 | 53.18% |
| [4,8)s | 5 | 2.27% |
| >=8s | 0 | 0.00% |

## 分类场景指标

### 连发聚合（burst）

运行 10 次；真实场景 0 个，合成场景 10 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 27 | — | 735.60ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 27 | — | 1129.59ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 24 | — | 2314.90ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 24 | — | 3177.33ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 24 | — | 3531.46ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 27 | — | 2400.41ms | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 27 | — | 0.19ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 27 | — | 1.37ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 27 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 40 | — | 750.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 40 | — | 900.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 27 | 23/27 | 85.19% | > 90% | **fail** | — |
| 因能力未登记而跳过的 live 标签行 | 10 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 13 | 0/13 | 0.00% | < 5% | pass | — |
| 工具需求召回率 | 14 | — | 92.86% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 13 | — | 100.00% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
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
| 机械回执占实际 Bot 消息比 | 24 | 0/24 | 0.00% | < 5% | pass | — |
| 已处理的记忆提取降级数 | 10 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 安全拒绝长期写入的侧车提取异常；与未捕获运行错误分开统计 |
| Spark idle 实际推送数 | 10 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 10 | 10/10 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 24 | 2314.90ms | 3177.33ms | 3531.46ms |
| t_step0 | 24 | 653.48ms | 1129.37ms | 1503.77ms |
| t_queue_to_talker | 24 | 0.40ms | 1.28ms | 6.98ms |
| t_talker_first_token | 24 | 604.00ms | 736.44ms | 741.60ms |
| t_guard_buffer | 24 | 0.03ms | 0.07ms | 0.36ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 0 | 0.00% |
| [1,2)s | 9 | 37.50% |
| [2,4)s | 15 | 62.50% |
| [4,8)s | 0 | 0.00% |
| >=8s | 0 | 0.00% |

### 意图与姿态（intent）

运行 16 次；真实场景 8 个，合成场景 8 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 68 | — | 972.25ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 68 | — | 1295.20ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 68 | — | 1959.99ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 68 | — | 3710.49ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 68 | — | 4362.69ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 68 | — | 902.29ms | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 68 | — | 0.71ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 68 | — | 1.54ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 68 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 16 | — | 150.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 16 | — | 150.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 68 | 58/68 | 85.29% | > 90% | **fail** | — |
| 因能力未登记而跳过的 live 标签行 | 16 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 41 | 4/41 | 9.76% | < 5% | **fail** | — |
| 工具需求召回率 | 27 | — | 85.19% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 27 | — | 85.19% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
| 入口意外派发数（IGNORE→STARTED） | 84 | — | 0 | ≤ 0 | pass | — |
| 入口漏派发数（HANDLE→IGNORED） | 84 | — | 0 | ≤ 0 | pass | — |
| HOLD 到期降级率 | 4 | 4/4 | 100.00% | ≥ 100% | pass | — |
| 运行错误数 | 16 | — | 0 | ≤ 0 | pass | — |

### 防互搏红线

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 取消后 stale 回执泄漏数 | 16 | — | 0 | ≤ 0 | pass | — |
| 能力否认冲突数 | 16 | — | 0 | ≤ 0 | pass | — |
| 重复 Spark 播报数 | 16 | — | 0 | ≤ 0 | pass | — |
| MindState 版本回退数 | 16 | — | 0 | ≤ 0 | pass | — |
| remember=false 记忆污染数 | 16 | — | 0 | ≤ 0 | pass | — |

### 拟人体验

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Prefetch 命中率 | 0 | — | — | 首版无基线，仅观测 | not_evaluated | 没有 expectMemory=true 的预取样本 |
| 机械回执数（观测） | 16 | — | 0 | 保留计数；通过判定使用机械回执占比 | not_evaluated | 机械回执计数仅展示，实际 Bot 消息占比才参与 pass/fail |
| 机械回执占实际 Bot 消息比 | 95 | 0/95 | 0.00% | < 5% | pass | — |
| 已处理的记忆提取降级数 | 16 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 安全拒绝长期写入的侧车提取异常；与未捕获运行错误分开统计 |
| Spark idle 实际推送数 | 16 | — | 5 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 16 | 16/16 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 68 | 1959.99ms | 3710.49ms | 4362.69ms |
| t_step0 | 68 | 972.00ms | 1294.98ms | 1554.29ms |
| t_queue_to_talker | 68 | 0.37ms | 0.65ms | 1.28ms |
| t_talker_first_token | 68 | 441.20ms | 792.35ms | 997.20ms |
| t_guard_buffer | 68 | 0.02ms | 0.06ms | 0.10ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 4 | 5.88% |
| [1,2)s | 32 | 47.06% |
| [2,4)s | 29 | 42.65% |
| [4,8)s | 3 | 4.41% |
| >=8s | 0 | 0.00% |

### 抢占与取消（preempt）

运行 8 次；真实场景 2 个，合成场景 6 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 34 | — | 817.79ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 34 | — | 1281.99ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 34 | — | 2300.69ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 34 | — | 2995.67ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 34 | — | 3430.68ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 34 | — | 1301.99ms | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 34 | — | 0.39ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 34 | — | 1.47ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 34 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 12 | — | 400.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 12 | — | 400.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 34 | 18/34 | 52.94% | > 90% | **fail** | — |
| 因能力未登记而跳过的 live 标签行 | 8 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 14 | 2/14 | 14.29% | < 5% | **fail** | — |
| 工具需求召回率 | 20 | — | 70.00% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 16 | — | 87.50% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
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
| remember=false 记忆污染数 | 8 | — | 0 | ≤ 0 | pass | — |

### 拟人体验

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Prefetch 命中率 | 2 | — | 0.00% | 首版无基线，仅观测 | not_evaluated | 设计未给记忆命中率基线；V0 只记录分子/分母供后续定基线 |
| 机械回执数（观测） | 8 | — | 0 | 保留计数；通过判定使用机械回执占比 | not_evaluated | 机械回执计数仅展示，实际 Bot 消息占比才参与 pass/fail |
| 机械回执占实际 Bot 消息比 | 44 | 0/44 | 0.00% | < 5% | pass | — |
| 已处理的记忆提取降级数 | 8 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 安全拒绝长期写入的侧车提取异常；与未捕获运行错误分开统计 |
| Spark idle 实际推送数 | 8 | — | 6 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 8 | 8/8 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 34 | 2300.69ms | 2995.67ms | 3430.68ms |
| t_step0 | 34 | 817.06ms | 1281.50ms | 1396.86ms |
| t_queue_to_talker | 34 | 0.27ms | 0.78ms | 0.81ms |
| t_talker_first_token | 34 | 515.97ms | 911.89ms | 916.62ms |
| t_guard_buffer | 34 | 0.02ms | 0.13ms | 0.14ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 0 | 0.00% |
| [1,2)s | 7 | 20.59% |
| [2,4)s | 27 | 79.41% |
| [4,8)s | 0 | 0.00% |
| >=8s | 0 | 0.00% |

### 记忆（memory）

运行 7 次；真实场景 1 个，合成场景 6 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 41 | — | 762.88ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 41 | — | 1142.48ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 41 | — | 2143.41ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 41 | — | 2985.48ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 41 | — | 3523.32ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 41 | — | 902.27ms | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 41 | — | 0.53ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 41 | — | 0.97ms | P95 ≤ 80ms | pass | — |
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
| 已处理的记忆提取降级数 | 7 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 安全拒绝长期写入的侧车提取异常；与未捕获运行错误分开统计 |
| Spark idle 实际推送数 | 7 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 7 | 7/7 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 41 | 2143.41ms | 2985.48ms | 3523.32ms |
| t_step0 | 41 | 762.79ms | 1142.32ms | 1530.75ms |
| t_queue_to_talker | 41 | 0.24ms | 0.58ms | 2.28ms |
| t_talker_first_token | 41 | 433.39ms | 1069.15ms | 1092.98ms |
| t_guard_buffer | 41 | 0.02ms | 0.04ms | 0.11ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 2 | 4.88% |
| [1,2)s | 12 | 29.27% |
| [2,4)s | 27 | 65.85% |
| [4,8)s | 0 | 0.00% |
| >=8s | 0 | 0.00% |

### 冷场与主动表达（idle）

运行 5 次；真实场景 4 个，合成场景 1 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 26 | — | 1019.17ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 26 | — | 2149.39ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 26 | — | 1582.57ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 26 | — | 4888.52ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 26 | — | 6825.44ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 26 | — | 901.00ms | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 26 | — | 0.85ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 26 | — | 1.40ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 26 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 26 | 26/26 | 100.00% | > 90% | pass | — |
| 因能力未登记而跳过的 live 标签行 | 5 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 24 | 0/24 | 0.00% | < 5% | pass | — |
| 工具需求召回率 | 2 | — | 100.00% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 2 | — | 100.00% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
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
| 已处理的记忆提取降级数 | 5 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 安全拒绝长期写入的侧车提取异常；与未捕获运行错误分开统计 |
| Spark idle 实际推送数 | 5 | — | 2 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 5 | 5/5 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 26 | 1582.57ms | 4888.52ms | 6825.44ms |
| t_step0 | 26 | 1018.94ms | 2149.23ms | 4124.76ms |
| t_queue_to_talker | 26 | 0.35ms | 0.65ms | 0.65ms |
| t_talker_first_token | 26 | 533.35ms | 1995.13ms | 2700.33ms |
| t_guard_buffer | 26 | 0.03ms | 0.05ms | 0.07ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 3 | 11.54% |
| [1,2)s | 12 | 46.15% |
| [2,4)s | 9 | 34.62% |
| [4,8)s | 2 | 7.69% |
| >=8s | 0 | 0.00% |

### 噪声与忽略（noise）

运行 8 次；真实场景 7 个，合成场景 1 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 27 | — | 843.19ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 27 | — | 1219.70ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 27 | — | 1647.61ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 27 | — | 2705.56ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 27 | — | 3395.41ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 27 | — | 902.28ms | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 27 | — | 0.57ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 27 | — | 1.81ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 27 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 5 | — | 1000.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 5 | — | 2000.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 27 | 24/27 | 88.89% | > 90% | **fail** | — |
| 因能力未登记而跳过的 live 标签行 | 8 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 23 | 0/23 | 0.00% | < 5% | pass | — |
| 工具需求召回率 | 4 | — | 25.00% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 1 | — | 100.00% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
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
| remember=false 记忆污染数 | 8 | — | 0 | ≤ 0 | pass | — |

### 拟人体验

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Prefetch 命中率 | 4 | — | 0.00% | 首版无基线，仅观测 | not_evaluated | 设计未给记忆命中率基线；V0 只记录分子/分母供后续定基线 |
| 机械回执数（观测） | 8 | — | 0 | 保留计数；通过判定使用机械回执占比 | not_evaluated | 机械回执计数仅展示，实际 Bot 消息占比才参与 pass/fail |
| 机械回执占实际 Bot 消息比 | 28 | 0/28 | 0.00% | < 5% | pass | — |
| 已处理的记忆提取降级数 | 8 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 安全拒绝长期写入的侧车提取异常；与未捕获运行错误分开统计 |
| Spark idle 实际推送数 | 8 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 8 | 8/8 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 27 | 1647.61ms | 2705.56ms | 3395.41ms |
| t_step0 | 27 | 842.88ms | 1219.39ms | 2188.17ms |
| t_queue_to_talker | 27 | 0.24ms | 0.55ms | 0.64ms |
| t_talker_first_token | 27 | 458.77ms | 844.47ms | 910.18ms |
| t_guard_buffer | 27 | 0.02ms | 0.06ms | 0.12ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 3 | 11.11% |
| [1,2)s | 14 | 51.85% |
| [2,4)s | 10 | 37.04% |
| [4,8)s | 0 | 0.00% |
| >=8s | 0 | 0.00% |

## 每次运行的最终状态与全部违规

### synthetic-burst-01

- 描述：synthetic burst 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_966fc7d14f10528e1bed，stateVersion=5，updatedAt=2026-12-10T04:10:36.036Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-02

- 描述：synthetic burst 补片 2；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_b952b12a4424373cce92，stateVersion=8，updatedAt=2026-12-10T04:10:49.376Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-03

- 描述：synthetic burst 补片 3；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_133469d89c79d511909e，stateVersion=5，updatedAt=2026-12-10T04:10:57.488Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-04

- 描述：synthetic burst 补片 4；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_d1e98b7d4566e9899497，stateVersion=7，updatedAt=2026-12-10T04:11:06.208Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-05

- 描述：synthetic burst 补片 5；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_05b5b56ae281adb2f564，stateVersion=9，updatedAt=2026-12-10T04:11:16.096Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-06

- 描述：synthetic burst 补片 6；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_6e487d818c9de1035c97，stateVersion=5，updatedAt=2026-12-10T04:11:24.369Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-07

- 描述：synthetic burst 补片 7；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_66cda3d1e61343e894f1，stateVersion=8，updatedAt=2026-12-10T04:11:33.077Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-08

- 描述：synthetic burst 补片 8；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_e4256dbabb5277d83869，stateVersion=5，updatedAt=2026-12-10T04:11:41.212Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-09

- 描述：synthetic burst 补片 9；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_a1797bba3e2738396985，stateVersion=7，updatedAt=2026-12-10T04:11:51.021Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-10

- 描述：synthetic burst 补片 10；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_e5ca6577603fbebe297e，stateVersion=5，updatedAt=2026-12-10T04:11:59.274Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-01

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=14，updatedAt=2026-12-10T04:15:46.553Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-02

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=13，updatedAt=2026-12-10T04:20:17.890Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-03

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-10T04:22:46.876Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-04

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=10，updatedAt=2026-12-10T04:25:06.880Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-05

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-10T04:27:15.054Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-06

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=14，updatedAt=2026-12-10T04:30:06.052Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-07

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=14，updatedAt=2026-12-10T04:33:05.702Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-08

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=18，updatedAt=2026-12-10T04:36:16.031Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-intent-01

- 描述：synthetic intent 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_9e9a84f9961ec3a298aa，stateVersion=19，updatedAt=2026-12-10T04:38:05.886Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-intent-02

- 描述：synthetic intent 补片 2；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_8746abcdfcf07f90da40，stateVersion=19，updatedAt=2026-12-10T04:39:50.530Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-intent-03

- 描述：synthetic intent 补片 3；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_07d2a43d868b62254a86，stateVersion=19，updatedAt=2026-12-10T04:41:34.937Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-intent-04

- 描述：synthetic intent 补片 4；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_bbd46b4eaba72c732e0c，stateVersion=19，updatedAt=2026-12-10T04:43:19.067Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-preempt-01

- 描述：真实 QQ preempt 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：抢占与取消 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-10T04:44:45.467Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-preempt-02

- 描述：真实 QQ preempt 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：抢占与取消 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=18，updatedAt=2026-12-10T04:48:50.915Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/2，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-01

- 描述：synthetic preempt 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_310056e76f2dd212d6ca，stateVersion=11，updatedAt=2026-12-10T04:50:04.450Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-02

- 描述：synthetic preempt 补片 2；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_8847488d23fcda79b8a4，stateVersion=11，updatedAt=2026-12-10T04:50:48.722Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-03

- 描述：synthetic preempt 补片 3；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_f62a754452fc7eef3563，stateVersion=11，updatedAt=2026-12-10T04:51:32.245Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-04

- 描述：synthetic preempt 补片 4；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_b4c6de5470955ea6bbe7，stateVersion=11，updatedAt=2026-12-10T04:52:16.140Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-05

- 描述：synthetic preempt 补片 5；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_9bc87b6db9654ec33703，stateVersion=11，updatedAt=2026-12-10T04:53:00.159Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-06

- 描述：synthetic preempt 补片 6；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_9654b8b8fda710278925，stateVersion=11，updatedAt=2026-12-10T04:53:44.520Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-memory-01

- 描述：真实 QQ memory 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：记忆 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=10，updatedAt=2026-12-10T04:55:16.400Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/1，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-01

- 描述：synthetic memory 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_bf6be53ececbb74f60c7，stateVersion=12，updatedAt=2026-12-10T04:56:26.282Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-02

- 描述：synthetic memory 补片 2；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_bd3d76709db6e01123e5，stateVersion=12，updatedAt=2026-12-10T04:57:15.851Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-03

- 描述：synthetic memory 补片 3；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_17b86cb1962311db5e52，stateVersion=12，updatedAt=2026-12-10T04:58:05.717Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-04

- 描述：synthetic memory 补片 4；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_051b8fdfd1d6780ec877，stateVersion=12，updatedAt=2026-12-10T04:58:55.890Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-05

- 描述：synthetic memory 补片 5；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_3327220e8df56a5a694f，stateVersion=12，updatedAt=2026-12-10T04:59:45.100Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-06

- 描述：synthetic memory 补片 6；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_545aa446eac0cd8aaaf5，stateVersion=12，updatedAt=2026-12-10T05:00:35.684Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-idle-01

- 描述：真实 QQ idle 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：冷场与主动表达 / qqbot-dsh / live
- 最终 MindState：session=s_9d93628a34335fc9a91d，stateVersion=10，updatedAt=2026-12-10T05:02:20.256Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/2，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-idle-02

- 描述：真实 QQ idle 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：冷场与主动表达 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-10T05:04:02.574Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/4，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-idle-03

- 描述：真实 QQ idle 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：冷场与主动表达 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=10，updatedAt=2026-12-10T05:06:27.431Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/1，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-idle-04

- 描述：真实 QQ idle 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：冷场与主动表达 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-10T05:08:38.254Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-idle-01

- 描述：synthetic idle 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：冷场与主动表达 / synthetic / live
- 最终 MindState：session=s_fd1e897af5bc97f0d1f7，stateVersion=18，updatedAt=2026-12-10T05:10:44.754Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/8；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-01

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-10T05:12:23.247Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-02

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_9d93628a34335fc9a91d，stateVersion=6，updatedAt=2026-12-10T05:14:17.922Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-03

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=4，updatedAt=2026-12-10T05:16:28.625Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-04

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=8，updatedAt=2026-12-10T05:18:40.959Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/4；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-05

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=8，updatedAt=2026-12-10T05:19:52.097Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/4，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/4；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-06

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_9d93628a34335fc9a91d，stateVersion=6，updatedAt=2026-12-10T05:22:10.911Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-07

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=6，updatedAt=2026-12-10T05:24:26.222Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-noise-01

- 描述：synthetic noise 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：噪声与忽略 / synthetic / live
- 最终 MindState：session=s_f32fc2fd261efb421f36，stateVersion=8，updatedAt=2026-12-10T05:25:22.744Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 7（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/4；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-hold-timeout-01

- 描述：固定 HOLD 超时探针：未 @ 背景后只有一个快查，1800ms BRIDGE 应先于 2500ms Worker DONE。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_hold_probe_01，stateVersion=4，updatedAt=2026-12-10T05:25:31.450Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 1，成功 BRIDGE 1；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-hold-timeout-02

- 描述：固定 HOLD 超时探针：未 @ 背景后只有一个快查，1800ms BRIDGE 应先于 2500ms Worker DONE。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_hold_probe_02，stateVersion=4，updatedAt=2026-12-10T05:25:38.619Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 1，成功 BRIDGE 1；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-hold-timeout-03

- 描述：固定 HOLD 超时探针：未 @ 背景后只有一个快查，1800ms BRIDGE 应先于 2500ms Worker DONE。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_hold_probe_03，stateVersion=4，updatedAt=2026-12-10T05:25:46.173Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 1，成功 BRIDGE 1；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-hold-timeout-04

- 描述：固定 HOLD 超时探针：未 @ 背景后只有一个快查，1800ms BRIDGE 应先于 2500ms Worker DONE。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_hold_probe_04，stateVersion=4，updatedAt=2026-12-10T05:25:54.340Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 1，成功 BRIDGE 1；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

## Top 10 最慢回合

| scenarioId | turnId | posture | 总 TTFT | t_step0 | t_queue_to_talker | t_talker_first_token | t_guard_buffer | step0Attempts | step0FallbackUsed | holdWaitMs | droppedReasoningChars | outputGuardBufferedChars |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: |
| qq-idle-01 | qq-idle-01:m_8cbcfe424b3aefcd5388 | DIRECT | 6825.44ms | 4124.76ms | 0.30ms | 2700.33ms | 0.01ms | 1 | false | 0.00ms | 0 | 0 |
| qq-idle-02 | qq-idle-02:m_05c13dcfc90cc0f6e854 | DIRECT | 4888.52ms | 2149.23ms | 0.21ms | 1838.70ms | 0.02ms | 1 | false | 0.00ms | 0 | 0 |
| synthetic-hold-timeout-02 | synthetic-hold-timeout-02:m_hold_probe_02_5 | HOLD | 4362.69ms | 1032.80ms | 0.25ms | 628.50ms | 0.02ms | 1 | false | 1800.77ms | 0 | 0 |
| synthetic-hold-timeout-04 | synthetic-hold-timeout-04:m_hold_probe_04_5 | HOLD | 4296.87ms | 1245.53ms | 0.56ms | 349.71ms | 0.03ms | 1 | false | 1800.74ms | 0 | 0 |
| synthetic-hold-timeout-01 | synthetic-hold-timeout-01:m_hold_probe_01_5 | HOLD | 4170.52ms | 936.44ms | 0.66ms | 531.62ms | 0.02ms | 1 | false | 1802.04ms | 0 | 0 |
| qq-idle-01 | qq-idle-01:m_88646e8db7f3fb6bf32b | DIRECT | 3769.82ms | 1948.09ms | 0.31ms | 920.39ms | 0.01ms | 1 | false | 0.00ms | 0 | 0 |
| synthetic-hold-timeout-03 | synthetic-hold-timeout-03:m_hold_probe_03_5 | HOLD | 3710.49ms | 729.15ms | 0.37ms | 279.82ms | 0.03ms | 1 | false | 1800.84ms | 0 | 0 |
| qq-idle-01 | qq-idle-01:m_44d224d41d02758d186f | DIRECT | 3593.38ms | 1597.83ms | 0.28ms | 1995.13ms | 0.02ms | 1 | false | 0.00ms | 0 | 0 |
| synthetic-burst-02 | synthetic-burst-02:m_ae59f205a81abff8bfc3 | DIRECT | 3531.46ms | 920.44ms | 0.47ms | 210.13ms | 0.06ms | 1 | false | 0.00ms | 0 | 0 |
| synthetic-memory-06 | synthetic-memory-06:m_03170eee0575117d0dbf | DIRECT | 3523.32ms | 1530.75ms | 0.34ms | 1092.98ms | 0.02ms | 1 | false | 0.00ms | 0 | 0 |
