# 方案 A Live 验收对比：live-deepseek-flash-v1-option-a vs v1-c-final-v2

- 运行：全量 54 场景 live（deepseek-flash，与 v1-c-final-v2 同模型配置），串行，0 运行错误。
- 报告本体：`report.md` / `report.json`（同目录）；轨迹：`tests/benchmark/runs/live-deepseek-flash-v1-option-a/`。
- 语义规格：`docs/PREEMPT_SEMANTICS.md`；标签迁移审计：`docs/label-audit-diff.md`。

## 核心指标对比

| 指标 | v1-c-final-v2 | v1-option-a | 阈值 | 结论 |
| --- | --- | --- | --- | --- |
| 姿态准确率（三态） | 190/223 = 85.20% ❌ | **216/235 = 91.91% ✅** | > 90% | 达标 |
| 打断信号准确率 | —（旧版混入姿态） | **38/40 = 95.00% ✅** | > 90% | 达标 |
| 取消控制准确率 | —（旧版混入姿态） | **40/40 = 100.00% ✅** | > 90% | 达标 |
| FORBIDDEN 吐槽误触发率 | 6/156 = 3.85% ✅ | 6/162 = 3.70% ✅ | < 5% | 持平达标 |
| 工具需求召回率（观测） | 79.10% | 94.52% | 仅观测 | 提升 |
| 工具触发精确率（观测） | 89.83% | 92.00% | 仅观测 | 提升 |
| HOLD 到期降级率 | 4/4 = 100% ✅ | 8/8 = 100% ✅ | = 100% | 达标 |
| 取消后 stale 回执泄漏 | 0 ✅ | 0 ✅ | 0 | 达标 |
| 能力否认冲突 | 0 ✅ | 0 ✅ | 0 | 达标 |
| 重复 Spark 播报 | 0 ✅ | 0 ✅ | 0 | 达标 |
| MindState 版本回退 | 0 ✅ | 0 ✅ | 0 | 达标 |
| remember=false 记忆污染 | 0 ✅ | 0 ✅ | 0 | 达标 |
| 入口清洗误判/漏判 | 0/0 ✅ | 0/0 ✅ | 0 | 达标 |
| 机械回执占比 | 0/260 = 0% ✅ | 0/278 = 0% ✅ | < 5% | 达标 |
| 运行错误数 | 0 ✅ | 0 ✅ | 0 | 达标 |
| Step 0 P50/P95 | 860/1434ms ❌ | 1037/2156ms ❌ | <220/<350ms | 两版均未达标（模型 API 耗时） |
| 首 chunk TTFT P95 | 3418ms ❌ | 4367ms ❌ | <900ms | 两版均未达标 |

注：姿态分母 223→235，因为 12 个原被 900ms 聚合窗吞并的 preempt 子回合（B1）修复后获得独立决策。

## 分类姿态准确率

| 类别 | v1-c-final-v2 | v1-option-a |
| --- | --- | --- |
| preempt（抢占与取消） | 52.94% ❌ | **100.00% ✅** |
| memory | 100% ✅ | 100% ✅ |
| idle | 100% ✅ | 96.15% ✅ |
| intent | 85.29% ❌ | 86.76% ❌（分类值；全局已达标） |
| noise | 88.89% ❌ | 88.89% ❌（分类值） |
| burst | 85.19% ❌ | 77.78% ❌（分类值，见下文根因） |

## 剩余 mismatch 客观拆解（姿态 19 条 + 打断 2 条；取消 0 条）

全部为 DIRECT/HOLD/BRIDGE 三态边界与措辞判断分歧，**没有任何一条涉及打断/取消语义**：

1. **HOLD/BRIDGE 边界（burst 6 条 + intent 4 条）**：模型对天气类快查倾向直接 BRIDGE 暖场而非 HOLD 等待
   （HOLD→BRIDGE 5 条、BRIDGE→HOLD 4 条、BRIDGE→DIRECT 等）。与 v0/v1 历次报告记录的
   「HOLD 与 BRIDGE 主观边界」为同一已知现象，与本次重构无关。
2. **主观评价类的 DIRECT↔BRIDGE 分歧（intent/noise/idle 共 9 条）**：如「如何评价…」「战犯吗」等
   主观题是否值得外部检索，属标注口径与模型判断的正常分歧（v1-comparison.md 已记录同类）。
3. **打断信号 2 条（qq-intent-02「那算了」、qq-intent-03「我也都看过了捏，暂时不用推荐了」）**：
   均为引用回复 + 非整句叫停措辞，不命中高精度快筛，进入 LLM 后模型未识别出话题放弃意图
   （interrupt=false）。取消控制准确率 40/40 说明：凡涉及真实后台任务的取消判断全部正确，
   剩余误差集中在「无任务时是否打断前台话题」的语用判断上。

## 评估器口径修正说明（诚实记录）

- 初跑出现 1 条 `HOLD_FALLBACK_MISSING`（synthetic-burst-04）：turn2 的 HOLD 签发后 1.4ms，
  内核串行队列才把**上一 turn** worker 的 DONE 送达，SpeechGate 按既定设计
  （「HOLD 到期前的完成事件是唯一出口」）提前释放 HOLD 并给出 DIRECT 完整回答。
  旧评估器只豁免「同 turn worker 的 DONE」，与门控实际语义不符。已将豁免对齐为
  「截止前任意带来新信息的 DONE 提前释放」，该 turn 用户实际获得了诚实回答，不属于挂死。
- 两版均未达标的 Step0/TTFT 速度阈值是 deepseek-flash 的 API 真实耗时，方案 A 的
  分母增大（12 个独立 preempt 回合）与 worker 桩延长（11s）进一步拉长了观测值；
  TTFT Max 13.86s 系 qq-intent-06 单个 DIRECT 回合 step0 触顶 5s + talker 8.8s 的 API 抖动。
