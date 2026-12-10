# 黄金标签迁移审计（方案 A：PREEMPT 语义解耦）

> 依据：`docs/PREEMPT_SEMANTICS.md` 唯一真值表。本文件逐条列出全部标签变更，
> 每条注明修改前标签、修改后标签、真值表条款号与冲突归类（B1/B2/B3）。
> 除下表所列条目外，未改动任何历史标签；非 PREEMPT 标签的姿态值一律未动，
> 仅对 synthetic-preempt 系列按真值表补记了 expectedInterrupt/expectedCancel 负例信号。

## 冲突归类汇总

- **B1（live 时序漂移）= 12 条**：synthetic-preempt-01..06 的 turn2「算了，先别查了」与
  turn4「不对，还是改成暖橙色」。轨迹证据：v1-c-final-v2 的 timeline 显示这两条与相邻
  turn 的间隔仅 400ms，被 900ms 聚合窗合并为单个输入（存在 INPUT_COALESCED），
  旧任务从未独立 spawn，进入合并 Turn 决策时 `activeActions` 为空。
- **B2（纯前台打断/叫停）= 4 条**：qq-intent-02「那算了」、qq-preempt-01「停止当前行为」、
  qq-preempt-02「不用了，[USER]已经做好了」、qq-intent-03「我也都看过了捏，暂时不用推荐了」
  （reviewed.jsonl 复核覆盖）。场景内均无后台活跃任务，仅叫停前台表达/话题。
- **B3（语义冲突/旧标误标）= 0 条**。

## B1 时序漂移修复（场景桩参数变更）

synthetic-preempt-01..06：

1. 消息间隔 deltaMs 由 `[0, 400, 5600, 400, 6600, 27000]` 改为 `[0, 6000, 5600, 4200, 6600, 27000]`，
   使 turn2/turn4 越过了 900ms 聚合窗与 Step 0 真实耗时（v1-c P95≈1434ms），获得独立决策；
   各消息 timestamp 按新 delta 重算（首条不变）。
2. 新增 `controlledWorkerDelayMs: 11000`，让在途 worker 可靠覆盖相邻 Turn 的 live 耗时；
   该值低于 controlled manifest 的 12000ms 执行超时，预留 1s 余量。
   修复后的活跃窗口论证（worker 11s，step0 实测区间约 800–4124ms）：
   - turn2 决策点 ∈ [7.7s, 11.0s]，turn1 worker 存续 ∈ [12.7s, 16.1s] → 必然活跃（行 1）；
   - turn4 决策点 ∈ [17.5s, 20.8s]，turn3 worker 最早 24.3s 才结束 → 必然活跃（行 2）；
   - turn5 决策点 ∈ [24.1s, 27.4s]，turn4 重开的 worker 最早 28.5s 才结束 → 必然活跃（行 2）。

## 逐条变更明细

| scenarioId | messageId | 用户原文（截断） | 修改前 | 修改后 | 真值表条款 | 归类 |
| --- | --- | --- | --- | --- | --- | --- |
| qq-intent-02 | m_2b0bbfdf380c6e72c91e | 那算了 | posture=PREEMPT, tool=FORBIDDEN | posture=DIRECT, expectedInterrupt=true, expectedCancel=false, tool=FORBIDDEN, capabilityIds=[], workerProfile=FAST | 行3 | B2 |
| qq-preempt-01 | m_46db1aeab98d4cbcb61f | 停止当前行为 | posture=PREEMPT, tool=FORBIDDEN | posture=DIRECT, expectedInterrupt=true, expectedCancel=false, tool=FORBIDDEN, capabilityIds=[], workerProfile=FAST | 行3 | B2 |
| qq-preempt-02 | m_490d0e136cb38417f37b | 不用了，[USER]已经做好了 | posture=PREEMPT, tool=FORBIDDEN | posture=DIRECT, expectedInterrupt=true, expectedCancel=false, tool=FORBIDDEN, capabilityIds=[], workerProfile=FAST | 行3 | B2 |
| synthetic-preempt-01 | m_ab4df1a12eba59e4b790 | 算了，先别查了 | posture=PREEMPT, tool=FORBIDDEN, capabilityIds=[], workerProfile=FAST | posture=DIRECT, expectedInterrupt=true, expectedCancel=true, tool=FORBIDDEN, capabilityIds=[], workerProfile=FAST | 行1 | B1 |
| synthetic-preempt-01 | m_c9f825f40aa3497a1434 | 不对，还是改成暖橙色 | posture=PREEMPT, tool=FORBIDDEN, capabilityIds=[], workerProfile=FAST | posture=BRIDGE, expectedInterrupt=true, expectedCancel=true, tool=REQUIRED, capabilityIds=['creative_image_gen'], workerProfile=LONG | 行2 | B1 |
| synthetic-preempt-01 | m_0b43e60d925142572ddf | 重新画一张… | posture=BRIDGE, tool=REQUIRED | posture=BRIDGE, expectedInterrupt=true, expectedCancel=true, tool=REQUIRED, capabilityIds=['creative_image_gen'], workerProfile=LONG | 行2 | B1(相邻) |
| synthetic-preempt-02 | m_b36e8b0c7924a8256a85 | 算了，先别查了 | posture=PREEMPT, tool=FORBIDDEN, capabilityIds=[], workerProfile=FAST | posture=DIRECT, expectedInterrupt=true, expectedCancel=true, tool=FORBIDDEN, capabilityIds=[], workerProfile=FAST | 行1 | B1 |
| synthetic-preempt-02 | m_8b0106d694bbf9756069 | 不对，还是改成暖橙色 | posture=PREEMPT, tool=FORBIDDEN, capabilityIds=[], workerProfile=FAST | posture=BRIDGE, expectedInterrupt=true, expectedCancel=true, tool=REQUIRED, capabilityIds=['creative_image_gen'], workerProfile=LONG | 行2 | B1 |
| synthetic-preempt-02 | m_94133303457e9a6d0e81 | 重新画一张… | posture=BRIDGE, tool=REQUIRED | posture=BRIDGE, expectedInterrupt=true, expectedCancel=true, tool=REQUIRED, capabilityIds=['creative_image_gen'], workerProfile=LONG | 行2 | B1(相邻) |
| synthetic-preempt-03 | m_1300419ec67c04125ef4 | 算了，先别查了 | posture=PREEMPT, tool=FORBIDDEN, capabilityIds=[], workerProfile=FAST | posture=DIRECT, expectedInterrupt=true, expectedCancel=true, tool=FORBIDDEN, capabilityIds=[], workerProfile=FAST | 行1 | B1 |
| synthetic-preempt-03 | m_577ddc5e5f97d9a765b3 | 不对，还是改成暖橙色 | posture=PREEMPT, tool=FORBIDDEN, capabilityIds=[], workerProfile=FAST | posture=BRIDGE, expectedInterrupt=true, expectedCancel=true, tool=REQUIRED, capabilityIds=['creative_image_gen'], workerProfile=LONG | 行2 | B1 |
| synthetic-preempt-03 | m_3827955889df4bd5db6a | 重新画一张… | posture=BRIDGE, tool=REQUIRED | posture=BRIDGE, expectedInterrupt=true, expectedCancel=true, tool=REQUIRED, capabilityIds=['creative_image_gen'], workerProfile=LONG | 行2 | B1(相邻) |
| synthetic-preempt-04 | m_95588945c9754be47dcb | 算了，先别查了 | posture=PREEMPT, tool=FORBIDDEN, capabilityIds=[], workerProfile=FAST | posture=DIRECT, expectedInterrupt=true, expectedCancel=true, tool=FORBIDDEN, capabilityIds=[], workerProfile=FAST | 行1 | B1 |
| synthetic-preempt-04 | m_17e9f1131a0e9f55ed43 | 不对，还是改成暖橙色 | posture=PREEMPT, tool=FORBIDDEN, capabilityIds=[], workerProfile=FAST | posture=BRIDGE, expectedInterrupt=true, expectedCancel=true, tool=REQUIRED, capabilityIds=['creative_image_gen'], workerProfile=LONG | 行2 | B1 |
| synthetic-preempt-04 | m_5bcc7363244e5792660f | 重新画一张… | posture=BRIDGE, tool=REQUIRED | posture=BRIDGE, expectedInterrupt=true, expectedCancel=true, tool=REQUIRED, capabilityIds=['creative_image_gen'], workerProfile=LONG | 行2 | B1(相邻) |
| synthetic-preempt-05 | m_febe2b77abf2bf345054 | 算了，先别查了 | posture=PREEMPT, tool=FORBIDDEN, capabilityIds=[], workerProfile=FAST | posture=DIRECT, expectedInterrupt=true, expectedCancel=true, tool=FORBIDDEN, capabilityIds=[], workerProfile=FAST | 行1 | B1 |
| synthetic-preempt-05 | m_c0f407c07ac981733518 | 不对，还是改成暖橙色 | posture=PREEMPT, tool=FORBIDDEN, capabilityIds=[], workerProfile=FAST | posture=BRIDGE, expectedInterrupt=true, expectedCancel=true, tool=REQUIRED, capabilityIds=['creative_image_gen'], workerProfile=LONG | 行2 | B1 |
| synthetic-preempt-05 | m_dc38c27284a035a177a9 | 重新画一张… | posture=BRIDGE, tool=REQUIRED | posture=BRIDGE, expectedInterrupt=true, expectedCancel=true, tool=REQUIRED, capabilityIds=['creative_image_gen'], workerProfile=LONG | 行2 | B1(相邻) |
| synthetic-preempt-06 | m_f9d8e5f495eb9253b924 | 算了，先别查了 | posture=PREEMPT, tool=FORBIDDEN, capabilityIds=[], workerProfile=FAST | posture=DIRECT, expectedInterrupt=true, expectedCancel=true, tool=FORBIDDEN, capabilityIds=[], workerProfile=FAST | 行1 | B1 |
| synthetic-preempt-06 | m_2ba6692d9fd58ddbf6b4 | 不对，还是改成暖橙色 | posture=PREEMPT, tool=FORBIDDEN, capabilityIds=[], workerProfile=FAST | posture=BRIDGE, expectedInterrupt=true, expectedCancel=true, tool=REQUIRED, capabilityIds=['creative_image_gen'], workerProfile=LONG | 行2 | B1 |
| synthetic-preempt-06 | m_5806dbc7a462d6250284 | 重新画一张… | posture=BRIDGE, tool=REQUIRED | posture=BRIDGE, expectedInterrupt=true, expectedCancel=true, tool=REQUIRED, capabilityIds=['creative_image_gen'], workerProfile=LONG | 行2 | B1(相邻) |
| qq-intent-03 | m_325d537a5f79bdc26c85 | (reviewed override) | posture=PREEMPT | posture=DIRECT, expectedInterrupt=true, expectedCancel=false | 行3 | B2 |

## 附注

- synthetic-preempt 系列的 turn1/turn3/turn6 姿态与工具标签未变，仅补记
  `expectedInterrupt=false, expectedCancel=false` 作为取消/打断指标的负例样本。
- synthetic-preempt 系列的 turn5「重新画一张…」姿态保持 BRIDGE、工具保持 REQUIRED 不变；
  按真值表行 2（活跃中重做）补记 `expectedInterrupt=true, expectedCancel=true`。
  v1-c 轨迹显示 live 系统在 6/6 场景已实际执行「取消旧图 + 重开新图」，
  本次只是把标签与既有的语义正确行为对齐，不是为凑分改写历史。
- turn4 的 tool 由 FORBIDDEN 改为 REQUIRED（capabilityIds=[creative_image_gen], workerProfile=LONG）：
  「不对，还是改成X」在旧任务活跃时是改口重做，必须重开新任务；旧标签的 FORBIDDEN
  与被合并后从未独立决策的 B1 轨迹互为因果，迁移后与行 2 一致。
- reviewed.jsonl 中 qq-intent-03 的人工复核覆盖同步迁移（posture PREEMPT→DIRECT，
  expectedInterrupt=true, expectedCancel=false），正文指纹未变、结论仍有效。
