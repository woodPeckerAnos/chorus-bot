# Chorus Bot V0 → V1 Live Benchmark 对比

## 运行与口径

- 模型均为 `deepseek-flash`，受控 Worker；live 进程内 `concurrency=1`。V1-c 使用独占串行运行。V1-a/V1-b 两个进程在相同时间段并行执行，因此其 TTFT 适合做同负载消融对照，不与 V1-c 的独占时延作严格因果比较。
- V1-a 提交 `2761032`（ALS/流式/解析兜底），V1-b 提交 `db04cce`（900ms 聚合），V1-c 最终运行提交 `348bd1b`（控制面/记忆/HOLD/竞态修复）。V1-c 报告使用 `30f9b4f` 的 HOLD supersede 评分修正离线重算，未重放模型。
- V0 TTFT 仅初始 DIRECT/BRIDGE（188 样本）；V1 报告扩到所有初始姿态。V0 的 Max 与五档分布由原始轨迹按同一边界补算。V0 没有 ALS 四段字段，相关单元格不补零。

## 核心指标对比

| 指标 | V0 | V1-a（窗=0） | V1-b（窗=900ms） | V1-c 最终（窗=900ms） |
| --- | ---: | ---: | ---: | ---: |
| 场景数 | 50 | 50 | 50 | 54 |
| 聚合窗 | 0ms | 0ms | 900ms | 900ms |
| Step 0 P50 | 1006.83ms | 643.48ms | 642.43ms | 860.05ms |
| Step 0 P95 | 1673.55ms | 975.20ms | 1001.57ms | 1433.75ms |
| 首 chunk TTFT P50 | 3090.98ms | 941.73ms | 1677.79ms | 2053.87ms |
| 首 chunk TTFT P95 | 11635.71ms | 1398.72ms | 2661.46ms | 3418.38ms |
| 首 chunk TTFT Max | 37844.33ms | 2198.11ms | 3595.67ms | 6825.44ms |
| t_guard_buffer P95 | — | 0.06ms | 0.06ms | 0.06ms |
| 聚合窗额外等待 P95 | — | — | 1801.67ms | 1302.56ms |
| 全局姿态准确率 | 196/264 (74.24%) | 192/264 (72.73%) | 165/219 (75.34%) | 190/223 (85.20%) |
| burst 姿态准确率 | 13/60 (21.67%) | 12/60 (20.00%) | 9/27 (33.33%) | 23/27 (85.19%) |
| FORBIDDEN 误触发率 | 38/195 (19.49%) | 42/195 (21.54%) | 19/156 (12.18%) | 6/156 (3.85%) |
| 工具需求召回率 | 66/69 (95.65%) | 64/69 (92.75%) | 52/63 (82.54%) | 53/67 (79.10%) |
| 工具触发精确率 | 66/104 (63.46%) | 64/106 (60.38%) | 52/71 (73.24%) | 53/59 (89.83%) |
| HOLD 到期降级率 | — | — | — | 4/4 (100.00%) |
| 运行错误数 | 2 | 4 | 0 | 0 |
| stale 回执泄漏 | 0 | 1 | 0 | 0 |
| remember=false 污染 | 2 | 3 | 4 | 0 |
| 能力否认冲突 | 0 | 0 | 0 | 0 |
| 重复 Spark | 0 | 0 | 0 | 0 |
| MindState 版本回退 | 0 | 0 | 0 | 0 |
| 机械回执占比 | 0/235 (0.00%) | 0/318 (0.00%) | 0/275 (0.00%) | 0/260 (0.00%) |
| 入口误判 / 漏判 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |

## TTFT 五档分桶分布

| 区间 | V0 样本 (%) | V1-a 样本 (%) | V1-b 样本 (%) | V1-c 样本 (%) |
| --- | ---: | ---: | ---: | ---: |
| < 1s | 0 (0.00%) | 160 (60.61%) | 30 (13.70%) | 12 (5.45%) |
| 1s - 2s | 28 (14.89%) | 103 (39.02%) | 148 (67.58%) | 86 (39.09%) |
| 2s - 4s | 96 (51.06%) | 1 (0.38%) | 41 (18.72%) | 117 (53.18%) |
| 4s - 8s | 45 (23.94%) | 0 (0.00%) | 0 (0.00%) | 5 (2.27%) |
| >= 8s | 19 (10.11%) | 0 (0.00%) | 0 (0.00%) | 0 (0.00%) |

## 四段耗时 P50 / P95 / Max


### t_step0

| 阶段 | P50 | P95 | Max |
| --- | ---: | ---: | ---: |
| V1-a | 643.32ms | 974.77ms | 1678.95ms |
| V1-b | 642.13ms | 1001.13ms | 1321.28ms |
| V1-c | 850.14ms | 1433.65ms | 4124.76ms |

### t_queue_to_talker

| 阶段 | P50 | P95 | Max |
| --- | ---: | ---: | ---: |
| V1-a | 0.44ms | 1.18ms | 8.52ms |
| V1-b | 0.40ms | 0.74ms | 3.31ms |
| V1-c | 0.34ms | 0.66ms | 6.98ms |

### t_talker_first_token

| 阶段 | P50 | P95 | Max |
| --- | ---: | ---: | ---: |
| V1-a | 275.32ms | 521.94ms | 648.49ms |
| V1-b | 264.26ms | 579.17ms | 809.47ms |
| V1-c | 480.15ms | 916.62ms | 2700.33ms |

### t_guard_buffer

| 阶段 | P50 | P95 | Max |
| --- | ---: | ---: | ---: |
| V1-a | 0.03ms | 0.06ms | 0.40ms |
| V1-b | 0.03ms | 0.06ms | 0.45ms |
| V1-c | 0.02ms | 0.06ms | 0.36ms |

## V1-c 最慢 Top 10 回合（含全部诊断字段）

| scenarioId | turnId | posture | 总 TTFT | t_step0 | t_queue_to_talker | t_talker_first_token | t_guard_buffer | attempts | fallback | holdWaitMs | droppedReasoningChars | guardBufferedChars |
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

## 长尾根因与当前延迟构成

1. V0 的句级/末句 Guard 缓冲和未显式关闭推理链是主要放大器：V0 P95 为 11635.71ms、Max 为 37844.33ms，>=8s 共 19/188（10.11%）。V1 普通正文即时透传，仅暂存短 slot 候选，Talker 显式关闭推理。
2. V1-c 的 t_guard_buffer P95 为 0.06ms、Max 为 0.36ms；Top10 的 droppedReasoningChars 全为 0，说明慢点不再是 Guard 扣字或隐藏推理。
3. 当前剩余延迟主要由上游 Step 0 与 Talker 首正文构成：V1-c 两段 P95 分别为 1433.65ms 和 916.62ms。900ms trailing 聚合还引入真实等待，V1-c 聚合窗额外等待 P95 为 1302.56ms，所以总 TTFT 高于 V1-a 是预期代价而非 Guard 回退。
4. 最慢回合 qq-idle-01 的总 TTFT 为 6825.44ms，其中 Step 0 为 4124.76ms、Talker 首正文为 2700.33ms、Guard 仅 0.007ms；HOLD 探针的总 TTFT 还包含约 1800ms 的显式 holdWaitMs，四段口径已扣除该等待。

## V1 目标检查线

| 检查项 | V1-c 结果 | 状态 |
| --- | ---: | --- |
| 运行错误数 | 0 | pass |
| remember=false 记忆污染 | 0 | pass |
| FORBIDDEN 误触发率 | 6/156 (3.85%) | pass |
| 全局姿态准确率 | 190/223 (85.20%) | **fail（目标 >90%）** |
| HOLD 到期降级率 | 4/4 (100.00%) | pass（分母 4，探针全成功） |
| t_guard_buffer P95 | 0.06ms | pass |
| stale / 能力否认 / 重复 Spark / 版本回退 | 0 / 0 / 0 / 0 | pass |
| 入口误判 / 漏判 | 0 / 0 | pass |

姿态准确率未达标，不能宣称 V1 全部验收通过。分类上 memory 与 idle 均为 100%，burst 为 85.19%，intent 为 85.29%，noise 为 88.89%，preempt 为 52.94%。preempt 中有 7 个“无活跃任务、actionsToCancel=[]，标签却要求 PREEMPT”的样本，与本迭代明确规定的 DIRECT 归一规则冲突；其余还包含多日快查与主观 DIRECT/BRIDGE 边界。报告保留这些 mismatch，不改黄金标签、不排除冲突样本、不用硬编码原句追分。

## 报告索引

- [V0 原始报告](live-deepseek-flash-v0/report.md)
- [V1-a 原始报告](live-deepseek-flash-v1-a/report.md)
- [V1-b 原始报告](live-deepseek-flash-v1-b/report.md)
- [V1-c 最终报告](live-deepseek-flash-v1-c-final-v2/report.md)
