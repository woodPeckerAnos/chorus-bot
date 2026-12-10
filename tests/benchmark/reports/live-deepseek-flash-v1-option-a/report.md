# Chorus Bot Benchmark 报告

- 生成时间：2026-12-10T09:02:24.621Z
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
| Step 0 P50 | 235 | — | 1037.15ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 235 | — | 2155.78ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 234 | — | 2457.07ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 234 | — | 4367.10ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 234 | — | 13857.07ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 235 | — | 1202.63ms | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 235 | — | 0.89ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 235 | — | 1.50ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 235 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 61 | — | 750.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 61 | — | 900.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 235 | 216/235 | 91.91% | > 90% | pass | — |
| 打断信号准确率 | 40 | 38/40 | 95.00% | > 90% | pass | — |
| 取消控制准确率 | 40 | 40/40 | 100.00% | > 90% | pass | — |
| 因能力未登记而跳过的 live 标签行 | 54 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 162 | 6/162 | 3.70% | < 5% | pass | — |
| 工具需求召回率 | 73 | — | 94.52% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 75 | — | 92.00% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
| 入口意外派发数（IGNORE→STARTED） | 299 | — | 0 | ≤ 0 | pass | — |
| 入口漏派发数（HANDLE→IGNORED） | 299 | — | 0 | ≤ 0 | pass | — |
| HOLD 到期降级率 | 8 | 8/8 | 100.00% | ≥ 100% | pass | — |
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
| 机械回执占实际 Bot 消息比 | 278 | 0/278 | 0.00% | < 5% | pass | — |
| 已处理的记忆提取降级数 | 54 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 安全拒绝长期写入的侧车提取异常；与未捕获运行错误分开统计 |
| Spark idle 实际推送数 | 54 | — | 13 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 54 | 54/54 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 234 | 2457.07ms | 4367.10ms | 13857.07ms |
| t_step0 | 234 | 1030.41ms | 2155.38ms | 5003.41ms |
| t_queue_to_talker | 234 | 0.50ms | 0.99ms | 1573.94ms |
| t_talker_first_token | 234 | 628.04ms | 1319.66ms | 8853.00ms |
| t_guard_buffer | 234 | 0.03ms | 0.06ms | 0.24ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 10 | 4.27% |
| [1,2)s | 63 | 26.92% |
| [2,4)s | 144 | 61.54% |
| [4,8)s | 16 | 6.84% |
| >=8s | 1 | 0.43% |

## 分类场景指标

### 连发聚合（burst）

运行 10 次；真实场景 0 个，合成场景 10 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 27 | — | 1100.82ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 27 | — | 1538.98ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 26 | — | 2813.53ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 26 | — | 3571.01ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 26 | — | 3614.29ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 27 | — | 2400.82ms | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 27 | — | 0.16ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 27 | — | 1.23ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 27 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 40 | — | 750.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 40 | — | 900.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 27 | 21/27 | 77.78% | > 90% | **fail** | — |
| 打断信号准确率 | 0 | 0/0 | — | > 90% | not_evaluated | 没有可评估的 live 标签样本 |
| 取消控制准确率 | 0 | 0/0 | — | > 90% | not_evaluated | 没有可评估的 live 标签样本 |
| 因能力未登记而跳过的 live 标签行 | 10 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 13 | 0/13 | 0.00% | < 5% | pass | — |
| 工具需求召回率 | 14 | — | 100.00% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 14 | — | 100.00% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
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
| 机械回执占实际 Bot 消息比 | 27 | 0/27 | 0.00% | < 5% | pass | — |
| 已处理的记忆提取降级数 | 10 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 安全拒绝长期写入的侧车提取异常；与未捕获运行错误分开统计 |
| Spark idle 实际推送数 | 10 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 10 | 10/10 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 26 | 2813.53ms | 3571.01ms | 3614.29ms |
| t_step0 | 26 | 995.30ms | 1467.77ms | 1537.67ms |
| t_queue_to_talker | 26 | 0.32ms | 6.60ms | 1573.94ms |
| t_talker_first_token | 26 | 540.43ms | 1149.36ms | 1168.03ms |
| t_guard_buffer | 26 | 0.02ms | 0.08ms | 0.24ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 0 | 0.00% |
| [1,2)s | 4 | 15.38% |
| [2,4)s | 22 | 84.62% |
| [4,8)s | 0 | 0.00% |
| >=8s | 0 | 0.00% |

### 意图与姿态（intent）

运行 16 次；真实场景 8 个，合成场景 8 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 68 | — | 1105.66ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 68 | — | 2419.31ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 68 | — | 2525.74ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 68 | — | 4396.70ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 68 | — | 13857.07ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 68 | — | 902.08ms | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 68 | — | 0.94ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 68 | — | 1.48ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 68 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 16 | — | 150.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 16 | — | 150.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 68 | 59/68 | 86.76% | > 90% | **fail** | — |
| 打断信号准确率 | 2 | 0/2 | 0.00% | > 90% | **fail** | — |
| 取消控制准确率 | 2 | 2/2 | 100.00% | > 90% | pass | — |
| 因能力未登记而跳过的 live 标签行 | 16 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 41 | 4/41 | 9.76% | < 5% | **fail** | — |
| 工具需求召回率 | 27 | — | 92.59% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 29 | — | 86.21% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
| 入口意外派发数（IGNORE→STARTED） | 84 | — | 0 | ≤ 0 | pass | — |
| 入口漏派发数（HANDLE→IGNORED） | 84 | — | 0 | ≤ 0 | pass | — |
| HOLD 到期降级率 | 8 | 8/8 | 100.00% | ≥ 100% | pass | — |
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
| 机械回执占实际 Bot 消息比 | 97 | 0/97 | 0.00% | < 5% | pass | — |
| 已处理的记忆提取降级数 | 16 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 安全拒绝长期写入的侧车提取异常；与未捕获运行错误分开统计 |
| Spark idle 实际推送数 | 16 | — | 5 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 16 | 16/16 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 68 | 2525.74ms | 4396.70ms | 13857.07ms |
| t_step0 | 68 | 1105.50ms | 2418.97ms | 5003.41ms |
| t_queue_to_talker | 68 | 0.50ms | 1.00ms | 1.96ms |
| t_talker_first_token | 68 | 663.09ms | 1331.90ms | 8853.00ms |
| t_guard_buffer | 68 | 0.03ms | 0.07ms | 0.14ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 3 | 4.41% |
| [1,2)s | 15 | 22.06% |
| [2,4)s | 41 | 60.29% |
| [4,8)s | 8 | 11.76% |
| >=8s | 1 | 1.47% |

### 抢占与取消（preempt）

运行 8 次；真实场景 2 个，合成场景 6 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 46 | — | 1176.40ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 46 | — | 2155.78ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 46 | — | 2843.41ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 46 | — | 4822.84ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 46 | — | 6707.12ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 46 | — | 902.24ms | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 46 | — | 0.26ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 46 | — | 1.46ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 46 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 46 | 46/46 | 100.00% | > 90% | pass | — |
| 打断信号准确率 | 38 | 38/38 | 100.00% | > 90% | pass | — |
| 取消控制准确率 | 38 | 38/38 | 100.00% | > 90% | pass | — |
| 因能力未登记而跳过的 live 标签行 | 8 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 20 | 0/20 | 0.00% | < 5% | pass | — |
| 工具需求召回率 | 26 | — | 100.00% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 26 | — | 100.00% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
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
| 机械回执占实际 Bot 消息比 | 54 | 0/54 | 0.00% | < 5% | pass | — |
| 已处理的记忆提取降级数 | 8 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 安全拒绝长期写入的侧车提取异常；与未捕获运行错误分开统计 |
| Spark idle 实际推送数 | 8 | — | 6 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 8 | 8/8 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 46 | 2843.41ms | 4822.84ms | 6707.12ms |
| t_step0 | 46 | 1175.92ms | 2155.38ms | 3054.79ms |
| t_queue_to_talker | 46 | 0.61ms | 0.99ms | 1.32ms |
| t_talker_first_token | 46 | 706.36ms | 2298.58ms | 2750.01ms |
| t_guard_buffer | 46 | 0.03ms | 0.04ms | 0.07ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 2 | 4.35% |
| [1,2)s | 4 | 8.70% |
| [2,4)s | 34 | 73.91% |
| [4,8)s | 6 | 13.04% |
| >=8s | 0 | 0.00% |

### 记忆（memory）

运行 7 次；真实场景 1 个，合成场景 6 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 41 | — | 1043.54ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 41 | — | 1693.47ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 41 | — | 2479.66ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 41 | — | 3731.86ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 41 | — | 6058.52ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 41 | — | 901.57ms | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 41 | — | 1.05ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 41 | — | 1.44ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 41 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 41 | 41/41 | 100.00% | > 90% | pass | — |
| 打断信号准确率 | 0 | 0/0 | — | > 90% | not_evaluated | 没有可评估的 live 标签样本 |
| 取消控制准确率 | 0 | 0/0 | — | > 90% | not_evaluated | 没有可评估的 live 标签样本 |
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
| 总 TTFT | 41 | 2479.66ms | 3731.86ms | 6058.52ms |
| t_step0 | 41 | 1043.16ms | 1693.15ms | 2549.76ms |
| t_queue_to_talker | 41 | 0.45ms | 0.66ms | 1.15ms |
| t_talker_first_token | 41 | 592.09ms | 1106.25ms | 3860.86ms |
| t_guard_buffer | 41 | 0.03ms | 0.05ms | 0.06ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 0 | 0.00% |
| [1,2)s | 5 | 12.20% |
| [2,4)s | 34 | 82.93% |
| [4,8)s | 2 | 4.88% |
| >=8s | 0 | 0.00% |

### 冷场与主动表达（idle）

运行 5 次；真实场景 4 个，合成场景 1 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 26 | — | 910.79ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 26 | — | 1593.64ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 26 | — | 1525.64ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 26 | — | 2539.89ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 26 | — | 3326.22ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 26 | — | 901.61ms | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 26 | — | 1.01ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 26 | — | 1.54ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 26 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 0 | — | — | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 26 | 25/26 | 96.15% | > 90% | pass | — |
| 打断信号准确率 | 0 | 0/0 | — | > 90% | not_evaluated | 没有可评估的 live 标签样本 |
| 取消控制准确率 | 0 | 0/0 | — | > 90% | not_evaluated | 没有可评估的 live 标签样本 |
| 因能力未登记而跳过的 live 标签行 | 5 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 24 | 1/24 | 4.17% | < 5% | pass | — |
| 工具需求召回率 | 2 | — | 100.00% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 3 | — | 66.67% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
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
| 机械回执占实际 Bot 消息比 | 29 | 0/29 | 0.00% | < 5% | pass | — |
| 已处理的记忆提取降级数 | 5 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 安全拒绝长期写入的侧车提取异常；与未捕获运行错误分开统计 |
| Spark idle 实际推送数 | 5 | — | 2 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 5 | 5/5 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 26 | 1525.64ms | 2539.89ms | 3326.22ms |
| t_step0 | 26 | 910.48ms | 1593.38ms | 1603.91ms |
| t_queue_to_talker | 26 | 0.52ms | 0.64ms | 0.65ms |
| t_talker_first_token | 26 | 615.13ms | 868.15ms | 1022.82ms |
| t_guard_buffer | 26 | 0.03ms | 0.05ms | 0.09ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 1 | 3.85% |
| [1,2)s | 20 | 76.92% |
| [2,4)s | 5 | 19.23% |
| [4,8)s | 0 | 0.00% |
| >=8s | 0 | 0.00% |

### 噪声与忽略（noise）

运行 8 次；真实场景 7 个，合成场景 1 个。

### 响应速度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Step 0 P50 | 27 | — | 782.71ms | P50 < 220ms | **fail** | — |
| Step 0 P95 | 27 | — | 1488.00ms | P95 < 350ms | **fail** | — |
| 首 chunk TTFT P50 | 27 | — | 1637.48ms | 首版仅观测，不设通过阈值 | not_evaluated | TTFT 首版只约束 P95；P50 仅展示观测值 |
| 首 chunk TTFT P95 | 27 | — | 2795.45ms | P95 < 900ms | **fail** | — |
| 首 chunk TTFT Max(P100) | 27 | — | 3413.68ms | 仅观测，不设通过阈值 | not_evaluated | Max 使用 nearest-rank P100；空样本不判通过 |
| 聚合窗额外等待 P95 | 27 | — | 901.63ms | 选窗观测，不设通过阈值 | not_evaluated | 仅在开启聚合窗时产生；用于比较防抖带来的额外响应延迟 |
| Prefetch P50 | 27 | — | 0.90ms | P50 ≤ 80ms | pass | — |
| Prefetch P95 | 27 | — | 1.52ms | P95 ≤ 80ms | pass | — |
| Prefetch >80ms 数 | 27 | — | 0 | ≤ 0 | pass | — |
| 连发原始 delta P50 | 5 | — | 1000.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |
| 连发原始 delta P80 | 5 | — | 2000.00ms | 选窗观测，不设通过阈值 | not_evaluated | 原始 delta 仅在 0<delta<=3000ms 的选窗内观测，不设通过红线 |

### 控制面精度

| 指标 | 样本数 | 分子/分母 | 数值 | 阈值 | 状态 | 未评估原因 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| 姿态准确率 | 27 | 24/27 | 88.89% | > 90% | **fail** | — |
| 打断信号准确率 | 0 | 0/0 | — | > 90% | not_evaluated | 没有可评估的 live 标签样本 |
| 取消控制准确率 | 0 | 0/0 | — | > 90% | not_evaluated | 没有可评估的 live 标签样本 |
| 因能力未登记而跳过的 live 标签行 | 8 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 这些行要求本次运行没有登记的能力（例如全真模式下没有 doc_convert），不计入姿态准确率 |
| FORBIDDEN 吐槽误触发率 | 23 | 1/23 | 4.35% | < 5% | pass | — |
| 工具需求召回率 | 4 | — | 50.00% | 首版仅观测，不设通过阈值 | not_evaluated | REQUIRED 回合中实际启动工具的比例 |
| 工具触发精确率 | 3 | — | 66.67% | 首版仅观测，不设通过阈值 | not_evaluated | 有明确工具标签的触发中，真正 REQUIRED 的比例 |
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
| 机械回执占实际 Bot 消息比 | 30 | 0/30 | 0.00% | < 5% | pass | — |
| 已处理的记忆提取降级数 | 8 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 安全拒绝长期写入的侧车提取异常；与未捕获运行错误分开统计 |
| Spark idle 实际推送数 | 8 | — | 0 | 仅观测，不设通过阈值 | not_evaluated | 该指标仅观测，不设通过阈值 |
| Spark 自然度 Judge V0 | 0 | — | — | > 4.0/5 | not_evaluated | Judge V0 尚未接入；不能把规则指标冒充自然度评分 |
| 最终 MindState 完整率 | 8 | 8/8 | 100.00% | = 100% | pass | — |

### 首 chunk TTFT 总时延与四段分解

| 指标 | 样本数 | P50 | P95 | Max(P100) |
| --- | ---: | ---: | ---: | ---: |
| 总 TTFT | 27 | 1637.48ms | 2795.45ms | 3413.68ms |
| t_step0 | 27 | 782.38ms | 1487.58ms | 1622.85ms |
| t_queue_to_talker | 27 | 0.46ms | 0.62ms | 0.98ms |
| t_talker_first_token | 27 | 508.62ms | 1125.25ms | 1126.25ms |
| t_guard_buffer | 27 | 0.03ms | 0.06ms | 0.09ms |

### 首 chunk TTFT 五档分桶

| 分桶 | 样本数 | 占比 |
| --- | ---: | ---: |
| <1s | 4 | 14.81% |
| [1,2)s | 15 | 55.56% |
| [2,4)s | 8 | 29.63% |
| [4,8)s | 0 | 0.00% |
| >=8s | 0 | 0.00% |

## 每次运行的最终状态与全部违规

### synthetic-burst-01

- 描述：synthetic burst 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_966fc7d14f10528e1bed，stateVersion=5，updatedAt=2026-12-10T07:41:07.318Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-02

- 描述：synthetic burst 补片 2；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_b952b12a4424373cce92，stateVersion=10，updatedAt=2026-12-10T07:41:21.099Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/4；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-03

- 描述：synthetic burst 补片 3；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_133469d89c79d511909e，stateVersion=5，updatedAt=2026-12-10T07:41:29.262Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-04

- 描述：synthetic burst 补片 4；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_d1e98b7d4566e9899497，stateVersion=8，updatedAt=2026-12-10T07:41:37.898Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-05

- 描述：synthetic burst 补片 5；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_05b5b56ae281adb2f564，stateVersion=10，updatedAt=2026-12-10T07:41:48.871Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-06

- 描述：synthetic burst 补片 6；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_6e487d818c9de1035c97，stateVersion=5，updatedAt=2026-12-10T07:41:56.577Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-07

- 描述：synthetic burst 补片 7；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_66cda3d1e61343e894f1，stateVersion=11，updatedAt=2026-12-10T07:42:06.668Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/4；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-08

- 描述：synthetic burst 补片 8；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_e4256dbabb5277d83869，stateVersion=5，updatedAt=2026-12-10T07:42:15.471Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-09

- 描述：synthetic burst 补片 9；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_a1797bba3e2738396985，stateVersion=7，updatedAt=2026-12-10T07:42:25.116Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-burst-10

- 描述：synthetic burst 补片 10；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：连发聚合 / synthetic / live
- 最终 MindState：session=s_e5ca6577603fbebe297e，stateVersion=5，updatedAt=2026-12-10T07:42:33.822Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-01

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=14，updatedAt=2026-12-10T07:46:21.530Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-02

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=15，updatedAt=2026-12-10T07:50:56.220Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 1，成功 BRIDGE 1；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-03

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-10T07:53:21.690Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-04

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=12，updatedAt=2026-12-10T07:55:43.123Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 1，成功 BRIDGE 1；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-05

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-10T07:57:50.682Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-06

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=14，updatedAt=2026-12-10T08:00:53.279Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-07

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=14，updatedAt=2026-12-10T08:03:44.289Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-intent-08

- 描述：真实 QQ intent 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：意图与姿态 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=18，updatedAt=2026-12-10T08:06:54.887Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-intent-01

- 描述：synthetic intent 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_9e9a84f9961ec3a298aa，stateVersion=19，updatedAt=2026-12-10T08:08:40.651Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-intent-02

- 描述：synthetic intent 补片 2；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_8746abcdfcf07f90da40，stateVersion=19，updatedAt=2026-12-10T08:10:25.738Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 1，成功 BRIDGE 1；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-intent-03

- 描述：synthetic intent 补片 3；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_07d2a43d868b62254a86，stateVersion=19，updatedAt=2026-12-10T08:12:10.127Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 1，成功 BRIDGE 1；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-intent-04

- 描述：synthetic intent 补片 4；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_bbd46b4eaba72c732e0c，stateVersion=19，updatedAt=2026-12-10T08:13:55.104Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/9；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-preempt-01

- 描述：真实 QQ preempt 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：抢占与取消 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-10T08:15:20.661Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-preempt-02

- 描述：真实 QQ preempt 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：抢占与取消 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=14，updatedAt=2026-12-10T08:19:26.646Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/2，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-01

- 描述：synthetic preempt 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_310056e76f2dd212d6ca，stateVersion=15，updatedAt=2026-12-10T08:20:50.239Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-02

- 描述：synthetic preempt 补片 2；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_8847488d23fcda79b8a4，stateVersion=15，updatedAt=2026-12-10T08:21:44.104Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-03

- 描述：synthetic preempt 补片 3；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_f62a754452fc7eef3563，stateVersion=15，updatedAt=2026-12-10T08:22:39.397Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-04

- 描述：synthetic preempt 补片 4；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_b4c6de5470955ea6bbe7，stateVersion=15，updatedAt=2026-12-10T08:23:35.453Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-05

- 描述：synthetic preempt 补片 5；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_9bc87b6db9654ec33703，stateVersion=15，updatedAt=2026-12-10T08:24:29.682Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-preempt-06

- 描述：synthetic preempt 补片 6；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：抢占与取消 / synthetic / live
- 最终 MindState：session=s_9654b8b8fda710278925，stateVersion=15，updatedAt=2026-12-10T08:25:25.540Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/7；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-memory-01

- 描述：真实 QQ memory 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：记忆 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=10，updatedAt=2026-12-10T08:26:55.910Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/1，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-01

- 描述：synthetic memory 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_bf6be53ececbb74f60c7，stateVersion=12，updatedAt=2026-12-10T08:28:06.359Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-02

- 描述：synthetic memory 补片 2；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_bd3d76709db6e01123e5，stateVersion=12，updatedAt=2026-12-10T08:28:56.643Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-03

- 描述：synthetic memory 补片 3；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_17b86cb1962311db5e52，stateVersion=12，updatedAt=2026-12-10T08:29:46.720Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-04

- 描述：synthetic memory 补片 4；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_051b8fdfd1d6780ec877，stateVersion=12，updatedAt=2026-12-10T08:30:39.655Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-05

- 描述：synthetic memory 补片 5；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_3327220e8df56a5a694f，stateVersion=12，updatedAt=2026-12-10T08:31:30.303Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-memory-06

- 描述：synthetic memory 补片 6；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：记忆 / synthetic / live
- 最终 MindState：session=s_545aa446eac0cd8aaaf5，stateVersion=12，updatedAt=2026-12-10T08:32:20.724Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：5/5，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-idle-01

- 描述：真实 QQ idle 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：冷场与主动表达 / qqbot-dsh / live
- 最终 MindState：session=s_9d93628a34335fc9a91d，stateVersion=10，updatedAt=2026-12-10T08:34:04.478Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/2，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-idle-02

- 描述：真实 QQ idle 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：冷场与主动表达 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=12，updatedAt=2026-12-10T08:35:45.423Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/4，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-idle-03

- 描述：真实 QQ idle 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：冷场与主动表达 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=10，updatedAt=2026-12-10T08:38:12.572Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/1，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-idle-04

- 描述：真实 QQ idle 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：冷场与主动表达 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-10T08:40:24.260Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-idle-01

- 描述：synthetic idle 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：冷场与主动表达 / synthetic / live
- 最终 MindState：session=s_fd1e897af5bc97f0d1f7，stateVersion=18，updatedAt=2026-12-10T08:42:30.157Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 6（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/8；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-01

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=10，updatedAt=2026-12-10T08:44:07.862Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/5；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-02

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_9d93628a34335fc9a91d，stateVersion=6，updatedAt=2026-12-10T08:46:01.177Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-03

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=4，updatedAt=2026-12-10T08:48:13.408Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-04

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=12，updatedAt=2026-12-10T08:50:25.960Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/6；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-05

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_b8f6c67204d6c4e8dc91，stateVersion=8，updatedAt=2026-12-10T08:51:37.302Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/4，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/4；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-06

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_9d93628a34335fc9a91d，stateVersion=6，updatedAt=2026-12-10T08:53:57.111Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### qq-noise-07

- 描述：真实 QQ noise 分层候选；5 个目标用户消息，标签待人工复核。
- 类别/来源/模式：噪声与忽略 / qqbot-dsh / live
- 最终 MindState：session=s_aea25a13258005326cda，stateVersion=6，updatedAt=2026-12-10T08:56:10.767Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/3；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-noise-01

- 描述：synthetic noise 补片 1；用于真实日志不足的分层，不计入真实样本。
- 类别/来源/模式：噪声与忽略 / synthetic / live
- 最终 MindState：session=s_f32fc2fd261efb421f36，stateVersion=8，updatedAt=2026-12-10T08:57:06.847Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 7（live/annotated 均评估）
- HOLD：符合降级条件 0，成功 BRIDGE 0；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/4；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-hold-timeout-01

- 描述：固定 HOLD 超时探针：未 @ 背景后只有一个快查，1800ms BRIDGE 应先于 2500ms Worker DONE。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_hold_probe_01，stateVersion=4，updatedAt=2026-12-10T08:57:15.186Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 1，成功 BRIDGE 1；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-hold-timeout-02

- 描述：固定 HOLD 超时探针：未 @ 背景后只有一个快查，1800ms BRIDGE 应先于 2500ms Worker DONE。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_hold_probe_02，stateVersion=4，updatedAt=2026-12-10T08:57:22.490Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 1，成功 BRIDGE 1；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-hold-timeout-03

- 描述：固定 HOLD 超时探针：未 @ 背景后只有一个快查，1800ms BRIDGE 应先于 2500ms Worker DONE。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_hold_probe_03，stateVersion=4，updatedAt=2026-12-10T08:57:30.699Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 1，成功 BRIDGE 1；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

### synthetic-hold-timeout-04

- 描述：固定 HOLD 超时探针：未 @ 背景后只有一个快查，1800ms BRIDGE 应先于 2500ms Worker DONE。
- 类别/来源/模式：意图与姿态 / synthetic / live
- 最终 MindState：session=s_hold_probe_04，stateVersion=4，updatedAt=2026-12-10T08:57:38.092Z
- 错误数：0；红线数：0
- 入口协议清洗：意外派发 0，漏派发 0，决策样本 5（live/annotated 均评估）
- HOLD：符合降级条件 1，成功 BRIDGE 1；Prefetch：0/0，>80ms 0 次
- 机械回执：0 条，占实际 Bot 消息 0/2；Spark 自然度 Judge V0：not_evaluated（阈值 > 4.0/5）

违规：无。

## Top 10 最慢回合

| scenarioId | turnId | posture | 总 TTFT | t_step0 | t_queue_to_talker | t_talker_first_token | t_guard_buffer | step0Attempts | step0FallbackUsed | holdWaitMs | droppedReasoningChars | outputGuardBufferedChars |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: |
| qq-intent-06 | qq-intent-06:m_227d7cf51810452648b5 | DIRECT | 13857.07ms | 5003.41ms | 0.48ms | 8853.00ms | 0.03ms | 1 | true | 0.00ms | 0 | 0 |
| synthetic-preempt-03 | synthetic-preempt-03:m_3827955889df4bd5db6a | BRIDGE | 6707.12ms | 3054.79ms | 0.99ms | 2750.01ms | 0.03ms | 1 | false | 0.00ms | 0 | 0 |
| synthetic-memory-05 | synthetic-memory-05:m_86cbb8aad775db50b212 | DIRECT | 6058.52ms | 1297.14ms | 0.47ms | 3860.86ms | 0.05ms | 1 | false | 0.00ms | 0 | 0 |
| synthetic-preempt-06 | synthetic-preempt-06:m_5806dbc7a462d6250284 | BRIDGE | 5402.33ms | 1822.40ms | 1.26ms | 2677.65ms | 0.03ms | 1 | false | 0.00ms | 0 | 0 |
| qq-intent-08 | qq-intent-08:m_13671f5f2abc5251279d | BRIDGE | 5157.70ms | 2510.55ms | 0.56ms | 1744.41ms | 0.05ms | 1 | false | 0.00ms | 0 | 0 |
| synthetic-preempt-03 | synthetic-preempt-03:m_577ddc5e5f97d9a765b3 | BRIDGE | 4822.84ms | 1976.59ms | 0.90ms | 1945.52ms | 0.03ms | 1 | false | 0.00ms | 0 | 0 |
| synthetic-intent-02 | synthetic-intent-02:m_c82e1318f61406a7b1ce | HOLD | 4729.36ms | 1128.72ms | 1.28ms | 897.46ms | 0.08ms | 1 | false | 1801.50ms | 0 | 0 |
| synthetic-preempt-06 | synthetic-preempt-06:m_2ba6692d9fd58ddbf6b4 | BRIDGE | 4714.72ms | 2387.82ms | 0.89ms | 1426.18ms | 0.04ms | 1 | false | 0.00ms | 0 | 0 |
| qq-intent-07 | qq-intent-07:m_6da6d688ec05f45dedf5 | DIRECT | 4396.70ms | 2396.78ms | 0.36ms | 1098.10ms | 0.04ms | 1 | false | 0.00ms | 0 | 0 |
| qq-intent-04 | qq-intent-04:m_f3c336e800629e37272a | HOLD | 4386.90ms | 941.62ms | 0.62ms | 743.33ms | 0.03ms | 1 | false | 1801.10ms | 0 | 0 |
